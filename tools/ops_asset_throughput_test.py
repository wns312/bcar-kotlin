"""Compare two request intervals, then run a bounded sample on each listing site."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import sys
import time

from ops_asset_backfill_rollout import (
    ACCOUNT, COMPANION_NAME, GATES, MACHINE, RESUME_ID, RESUME_NAME, STATES, TABLE,
    aws, describe, key, observe_execution, verify_deployment, start, summarize_batch,
)


BASELINE_MS = 500
TRIAL_MS = 400
WINDOW_SECONDS = 360
SITE_LIMIT = 2
SITES = ("suwoncar", "gyeonggicar", "no1-kcar", "jym", "mideum", "pocari", "insaeng", "gojunyong", "eutteum", "hangisa")


def log(event, data):
    print(f"BCAR_{event} {json.dumps(data)}", flush=True)


def now_ms():
    return time.time_ns() // 1_000_000


def photo_gate():
    return aws("dynamodb", "get-item", TableName=TABLE, Key=key(GATES[0], "source"), ConsistentRead=True).get("Item", {})


def set_trial(owner):
    return aws(
        "dynamodb", "update-item", TableName=TABLE, Key=key(GATES[0], "source"),
        ConditionExpression="requestIntervalMs = :baseline AND attribute_not_exists(pausedStatus) AND attribute_not_exists(rateTrialOwner)",
        UpdateExpression="SET requestIntervalMs = :trial, rateTrialOwner = :owner",
        ExpressionAttributeValues={":baseline": {"N": str(BASELINE_MS)}, ":trial": {"N": str(TRIAL_MS)}, ":owner": {"S": owner}},
    )


def restore(owner):
    try:
        aws(
            "dynamodb", "update-item", TableName=TABLE, Key=key(GATES[0], "source"),
            ConditionExpression="rateTrialOwner = :owner AND requestIntervalMs = :trial",
            UpdateExpression="SET requestIntervalMs = :baseline REMOVE rateTrialOwner",
            ExpressionAttributeValues={":baseline": {"N": str(BASELINE_MS)}, ":trial": {"N": str(TRIAL_MS)}, ":owner": {"S": owner}},
        )
    except RuntimeError as error:
        if not str(error).endswith("ConditionalCheckFailedException"):
            raise
    gate = photo_gate()
    log("PHOTO_RESTORE", {"interval_ms": gate.get("requestIntervalMs", {}).get("N"), "paused": gate.get("pausedStatus")})
    return gate


def running_photo_jobs():
    options = {
        "jobQueue": "bcar-prod-queue", "filters": [{"name": "JOB_NAME", "values": [f"{MACHINE}-{RESUME_ID}-photos-*"]}],
        "maxResults": 100,
    }
    jobs = []
    while True:
        listing = aws("batch", "list-jobs", **options)
        jobs.extend(job for job in listing["jobSummaryList"] if job["status"] == "RUNNING")
        if not listing.get("nextToken"):
            return jobs
        options["nextToken"] = listing["nextToken"]


def stable_photo_jobs():
    deadline = time.monotonic() + WINDOW_SECONDS + 45
    while time.monotonic() < deadline:
        jobs = running_photo_jobs()
        if len(jobs) == 4 and max(j["startedAt"] for j in jobs) <= now_ms() - WINDOW_SECONDS * 1000:
            return jobs
        time.sleep(20)
    raise RuntimeError("Four photo workers did not stay active long enough to establish a baseline")


def public_ip_count(jobs):
    private_ips = {
        interface.get("privateIpv4Address")
        for job in jobs for interface in job.get("container", {}).get("networkInterfaces", [])
    } - {None}
    if len(private_ips) != len(jobs):
        return {"observed": 0, "reason": "Batch job network metadata incomplete"}
    try:
        result = aws(
            "ec2", "describe-network-interfaces",
            Filters=[{"Name": "addresses.private-ip-address", "Values": sorted(private_ips)}],
        )
    except RuntimeError as error:
        return {"observed": 0, "reason": str(error)}
    addresses = {
        interface["Association"]["PublicIp"]
        for interface in result["NetworkInterfaces"]
        if interface.get("PrivateIpAddress") in private_ips and interface.get("Association", {}).get("PublicIp")
    }
    return {"observed": len(addresses)}


def summarize_window(jobs, window):
    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(lambda job: summarize_batch(job, window), jobs))
    counts = {k: sum(row.get(k, 0) for row in rows) for k in ("archived", "reused", "completed_vehicles", "rejected", "deferred", "results")}
    counts["timeouts"] = sum(row.get("outcomes", {}).get("timeout", 0) for row in rows)
    counts["http_5xx"] = sum(
        value for row in rows for name, value in row.get("outcomes", {}).items() if name.startswith("http_5")
    )
    counts["seconds"] = (window[1] - window[0]) / 1000
    return counts


def compare_rate(owner):
    executions = [describe(name) for name in (RESUME_NAME, COMPANION_NAME)]
    if not all(execution and execution["status"] == "RUNNING" for execution in executions):
        raise RuntimeError("Both operating queue executions must be running for the photo comparison")
    interval = photo_gate().get("requestIntervalMs", {}).get("N")
    if interval != str(BASELINE_MS):
        raise RuntimeError(f"Photo baseline is {interval}, expected {BASELINE_MS}")

    log("PHOTO_PHASE", {"status": "checking_live_workers", "window_seconds": WINDOW_SECONDS})
    jobs = stable_photo_jobs()
    ids = {j["jobId"] for j in jobs}
    details = aws("batch", "describe-jobs", jobs=sorted(ids))["jobs"]
    public_ips = public_ip_count(details)
    baseline_end = now_ms()
    if baseline_end - max(j["startedAt"] for j in jobs) < WINDOW_SECONDS * 1000:
        raise RuntimeError("Photo baseline did not contain four already-running workers")

    stopped = None
    try:
        set_trial(owner)
        trial_start = now_ms()
        log("PHOTO_PHASE", {"status": "testing", "interval_ms": TRIAL_MS, "jobs": len(jobs), "public_ips": public_ips, "start_ms": trial_start})
        trial_end = trial_start + WINDOW_SECONDS * 1000
        while now_ms() < trial_end:
            time.sleep(min(10, max(0, (trial_end - now_ms()) / 1000)))
            gate = photo_gate()
            if gate.get("pausedStatus"):
                stopped = gate["pausedStatus"]["N"]
                trial_end = now_ms()
                break
            if gate.get("rateTrialOwner", {}).get("S") != owner or gate.get("requestIntervalMs", {}).get("N") != str(TRIAL_MS):
                raise RuntimeError("Photo request interval changed during the trial")
    finally:
        restore(owner)

    stable = ids == {job["jobId"] for job in running_photo_jobs()}
    time.sleep(30)
    baseline = summarize_window(details, (baseline_end - WINDOW_SECONDS * 1000, baseline_end - 1))
    trial = summarize_window(details, (trial_start, trial_end - 1))
    log("PHOTO_COMPARISON", {"stable_workers": stable, "provider_pause": stopped, "baseline": baseline, "trial": trial})


def site_sample(site, batch_name):
    run_id = f"p-{batch_name}-{site}"
    name = f"prod-source-{run_id}"
    settings = {"mode": "vehicle-queue", "runId": run_id, "maxConcurrency": 2, "source": site, "page": 1, "limit": SITE_LIMIT}
    try:
        return site, run_id, name, start(name, settings)
    except RuntimeError as error:
        log("SITE_SUBMIT_ERROR", {"site": site, "error": str(error)})
        return site, run_id, name, None


def site_result(site, run_id, name, submitted):
    if submitted is None:
        return {"site": site, "status": "SUBMIT_FAILED"}
    result = observe_execution(name, run_id)
    seeds = [job["seed"] for job in result["jobs"] if "seed" in job]
    counts = {
        kind: {metric: sum(job[metric] for job in result["jobs"] if job["kind"] == kind)
               for metric in ("archived", "reused", "rejected", "deferred")}
        for kind in ("photos", "records")
    }
    seed_times = [[job["started_at"], job["stopped_at"]] for job in result["jobs"] if job["kind"] == "seed"]
    return {
        "site": site, "status": result["status"], "seed": seeds[0] if seeds else None,
        "seed_times": seed_times, "pending": result["pending"], **counts,
    }


def run_sites(batch_name):
    with ThreadPoolExecutor(max_workers=len(SITES)) as pool:
        runs = list(pool.map(lambda site: site_sample(site, batch_name), SITES))
        log("SITE_PHASE", {"submitted": sum(run[3] is not None for run in runs), "sample_limit_per_site": SITE_LIMIT})
        deadline = time.monotonic() + 540
        while time.monotonic() < deadline:
            live = list(pool.map(lambda run: describe(run[2]) if run[3] else None, runs))
            if all(execution is None or execution["status"] != "RUNNING" for execution in live):
                break
            time.sleep(20)
        for sample in pool.map(lambda run: site_result(*run), runs):
            log("SITE_RESULT", sample)
        for site, _, name, submitted in runs:
            if submitted is None or describe(name)["status"] != "RUNNING":
                continue
            try:
                aws("stepfunctions", "stop-execution", executionArn=f"{STATES}:execution:{MACHINE}:{name}", cause="Bounded site sample elapsed")
                log("SITE_TIMEOUT", {"site": site, "stopped": True})
            except RuntimeError as error:
                log("SITE_TIMEOUT", {"site": site, "stopped": False, "error": str(error)})


def inspect_site(site, batch_name):
    run_id = f"p-{batch_name}-{site}"
    execution = observe_execution(f"prod-source-{run_id}", run_id)
    if execution is None:
        return {"site": site, "status": "NOT_FOUND"}
    reports = [job for job in execution["jobs"] if job["kind"] == "records"]
    outcomes = Counter()
    for job in reports:
        outcomes.update(job.get("outcomes", {}))
    result = {"site": site, "status": execution["status"], "report_outcomes": outcomes}
    if execution["status"] == "SUCCEEDED":
        return result
    listing = aws(
        "batch", "list-jobs", jobQueue="bcar-prod-queue",
        filters=[{"name": "JOB_NAME", "values": [f"{MACHINE}-seed-{run_id}"]}], maxResults=10,
    )
    ids = [job["jobId"] for job in listing["jobSummaryList"] if job["status"] == "FAILED"]
    for job in aws("batch", "describe-jobs", jobs=ids)["jobs"] if ids else []:
        container = job.get("container", {})
        stream = container.get("logStreamName")
        events = aws("logs", "get-log-events", logGroupName="/aws/batch/bcar-prod", logStreamName=stream, limit=120)["events"] if stream else []
        classes = Counter()
        statuses = Counter()
        for event in events:
            for line in event["message"].splitlines():
                match = re.search(r"(?:Caused by:\s*|\b)([A-Za-z][A-Za-z0-9]*(?:Exception|Error))(?=[:\s])", line)
                if match:
                    classes[match[1]] += 1
                match = re.search(r"\bHTTP\s+([45]\d\d)\b", line, flags=re.IGNORECASE)
                if match:
                    statuses[match[1]] += 1
        result["failure"] = {"exit_code": container.get("exitCode"), "exception_classes": classes, "http": statuses}
    return result


def inspect_network():
    ids = [job["jobId"] for job in running_photo_jobs()]
    if not ids:
        return {"running_photo_jobs": 0, "associated_public_ips": 0}
    jobs = aws("batch", "describe-jobs", jobs=ids)["jobs"]
    result = {"running_photo_jobs": len(ids), "network": public_ip_count(jobs)}
    if result["network"]["observed"]:
        return result
    tasks = {job.get("container", {}).get("taskArn") for job in jobs} - {None}
    interfaces = set()
    try:
        for task in tasks:
            resource = task.split(":task/", 1)[-1]
            if "/" not in resource:
                continue
            cluster = resource.split("/", 1)[0]
            response = aws("ecs", "describe-tasks", cluster=cluster, tasks=[task])
            interfaces.update(
                item["value"] for task_details in response["tasks"] for attachment in task_details["attachments"]
                for item in attachment["details"] if item["name"] == "networkInterfaceId"
            )
        if interfaces:
            response = aws("ec2", "describe-network-interfaces", NetworkInterfaceIds=sorted(interfaces))
            addresses = {
                interface["Association"]["PublicIp"] for interface in response["NetworkInterfaces"]
                if interface.get("Association", {}).get("PublicIp")
            }
            result["network"] = {"observed": len(addresses)}
    except RuntimeError as error:
        result["network"]["reason"] = str(error)
    result["task_arns_available"] = len(tasks)
    result["network_interfaces_available"] = len(interfaces)
    return result


def inspect(batch_name):
    if not batch_name.isascii() or not batch_name.isdigit() or len(batch_name) > 18:
        raise RuntimeError("Supply the completed throughput test's workflow run ID")
    with ThreadPoolExecutor(max_workers=len(SITES) + 1) as pool:
        network = pool.submit(inspect_network)
        for report in pool.map(lambda site: inspect_site(site, batch_name), SITES):
            log("SITE_DIAGNOSTIC", report)
        log("NETWORK_DIAGNOSTIC", network.result())
    log("GATE_DIAGNOSTIC", {"photo_interval": photo_gate().get("requestIntervalMs", {}).get("N"), "photo_paused": photo_gate().get("pausedStatus")})


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    run = os.environ["GITHUB_RUN_ID"]
    owner = f"{run}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    if sys.argv[1:] == ["restore"]:
        restore(owner)
    elif len(sys.argv) == 3 and sys.argv[1] == "inspect":
        inspect(sys.argv[2])
    else:
        verify_deployment()
        try:
            compare_rate(owner)
        except RuntimeError as error:
            log("PHOTO_ERROR", {"error": str(error)})
        gate = photo_gate()
        if gate.get("rateTrialOwner") or gate.get("requestIntervalMs", {}).get("N") != str(BASELINE_MS):
            raise RuntimeError("Verify the photo gate before starting the site sample")
        run_sites(run)
