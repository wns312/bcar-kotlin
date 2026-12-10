"""Enable local request pacing once the running photo workers use the merged image."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
import json
import os
import re
import sys
import time

from ops_asset_backfill_rollout import ACCOUNT, COMPANION_NAME, GATES, MACHINE, RESUME_ID, RESUME_NAME, TABLE, aws, describe, key, pending
from ops_asset_throughput_test import log, now_ms, photo_gate, running_photo_jobs, stable_photo_jobs, summarize_window, WINDOW_SECONDS


WORKERS = 4
WORKER_INTERVAL_MS = "1600"
SHARED_INTERVAL_MS = "400"
FASTER_WORKER_INTERVAL_MS = "400"


def image_digest(commit):
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise RuntimeError("Supply the merged production commit")
    response = aws("ecr", "describe-images", repositoryName="bcar-prod", imageIds=[{"imageTag": commit}])
    image = response["imageDetails"][0]
    if "latest" not in image["imageTags"]:
        raise RuntimeError("The deployed latest image does not match the requested production commit")
    return image["imageDigest"]


def live_workers(digest):
    ids = [job["jobId"] for job in running_photo_jobs()]
    jobs = aws("batch", "describe-jobs", jobs=ids)["jobs"] if ids else []
    workers = []
    for job in jobs:
        task = job.get("container", {}).get("taskArn")
        if not task or job["status"] != "RUNNING":
            continue
        resource = task.split(":task/", 1)[-1]
        if "/" not in resource:
            continue
        cluster = resource.split("/", 1)[0]
        tasks = aws("ecs", "describe-tasks", cluster=cluster, tasks=[task])["tasks"]
        if any(container.get("imageDigest") == digest for item in tasks for container in item["containers"]):
            workers.append(job)
    return jobs, workers


def await_workers(digest):
    last = None
    deadline = time.monotonic() + 85 * 60
    while time.monotonic() < deadline:
        jobs, workers = live_workers(digest)
        state = (len(jobs), len(workers))
        if state != last:
            log("PHOTO_ROLLOVER", {"running": state[0], "deployed_image": state[1], "started_ms": [job.get("startedAt") for job in jobs]})
            last = state
        if state == (WORKERS, WORKERS):
            return workers
        if not jobs and pending(RESUME_ID, "photos") == 0:
            return []
        time.sleep(25)
    raise RuntimeError("Photo workers did not finish rolling over within 85 minutes")


def change_worker_interval(enable):
    expression = {
        "TableName": TABLE, "Key": key(GATES[0], "source"),
        "ExpressionAttributeValues": {":worker": {"N": WORKER_INTERVAL_MS}},
        "ConditionExpression": "workerRequestIntervalMs = :worker",
        "UpdateExpression": "REMOVE workerRequestIntervalMs",
    }
    if enable:
        expression["ExpressionAttributeValues"][":shared"] = {"N": SHARED_INTERVAL_MS}
        expression["ConditionExpression"] = (
            "requestIntervalMs = :shared AND attribute_not_exists(rateTrialOwner) AND attribute_not_exists(pausedStatus) "
            "AND (attribute_not_exists(workerRequestIntervalMs) OR workerRequestIntervalMs = :worker)"
        )
        expression["UpdateExpression"] = "SET workerRequestIntervalMs = :worker"
    aws("dynamodb", "update-item", **expression)


def verify_activity(workers, since):
    for worker in workers:
        stream = worker.get("container", {}).get("logStreamName")
        if not stream:
            raise RuntimeError("A running photo worker has no CloudWatch log stream")
        events = aws(
            "logs", "filter-log-events", logGroupName="/aws/batch/bcar-prod", logStreamNames=[stream],
            filterPattern='"Cannot read asset worker pacing controls"', limit=1,
        )["events"]
        if events:
            raise RuntimeError("A deployed photo worker is using shared pacing because it could not read the gate")
    stats = summarize_window(workers, (since, now_ms()))
    if not stats["completed_vehicles"]:
        raise RuntimeError("No photo vehicle completed during the worker-pacing verification")
    return stats


def activate(commit):
    workers = await_workers(image_digest(commit))
    if not workers:
        log("PHOTO_WORKER_PACING", {"status": "queue_completed_before_rollover", "pending": 0})
        return
    change_worker_interval(True)
    try:
        since = now_ms()
        log("PHOTO_WORKER_PACING", {"status": "verifying", "workers": len(workers), "worker_interval_ms": WORKER_INTERVAL_MS})
        for _ in range(8):
            time.sleep(15)
            if photo_gate().get("pausedStatus"):
                raise RuntimeError("Photo origin paused during rollout verification")
        stats = verify_activity(workers, since)
        gate = photo_gate()
        if gate.get("workerRequestIntervalMs", {}).get("N") != WORKER_INTERVAL_MS or gate.get("pausedStatus"):
            raise RuntimeError("Photo worker pacing was not active at the end of verification")
    except Exception:
        change_worker_interval(False)
        log("PHOTO_WORKER_PACING", {"status": "restored_shared_interval", "shared_interval_ms": SHARED_INTERVAL_MS})
        raise
    log("PHOTO_WORKER_PACING", {
        "status": "active", "worker_interval_ms": WORKER_INTERVAL_MS,
        "workers": len(workers), "verification": stats, "pending": pending(RESUME_ID, "photos"),
    })


def inspect(commit):
    jobs, workers = live_workers(image_digest(commit))
    gate = photo_gate()
    log("PHOTO_WORKER_STATUS", {
        "running": len(jobs), "deployed_image": len(workers), "started_ms": [job.get("startedAt") for job in jobs],
        "shared_interval_ms": gate.get("requestIntervalMs", {}).get("N"), "worker_interval_ms": gate.get("workerRequestIntervalMs", {}).get("N"),
        "paused": gate.get("pausedStatus"),
    })


def test_owner():
    return f"{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"


def begin_400_test(owner):
    aws(
        "dynamodb", "update-item", TableName=TABLE, Key=key(GATES[0], "source"),
        ConditionExpression=(
            "workerRequestIntervalMs = :current AND attribute_not_exists(workerTrialOwner) "
            "AND attribute_not_exists(rateTrialOwner) AND attribute_not_exists(pausedStatus)"
        ),
        UpdateExpression="SET workerRequestIntervalMs = :test, workerTrialOwner = :owner",
        ExpressionAttributeValues={
            ":current": {"N": WORKER_INTERVAL_MS}, ":test": {"N": FASTER_WORKER_INTERVAL_MS}, ":owner": {"S": owner},
        },
    )


def finish_400_test(owner, keep_faster=False):
    values = {":owner": {"S": owner}, ":test": {"N": FASTER_WORKER_INTERVAL_MS}}
    condition = "workerTrialOwner = :owner AND workerRequestIntervalMs = :test"
    if keep_faster:
        condition += " AND attribute_not_exists(pausedStatus)"
    else:
        values[":original"] = {"N": WORKER_INTERVAL_MS}
    try:
        aws(
            "dynamodb", "update-item", TableName=TABLE, Key=key(GATES[0], "source"),
            ConditionExpression=condition,
            UpdateExpression="REMOVE workerTrialOwner" if keep_faster else "SET workerRequestIntervalMs = :original REMOVE workerTrialOwner",
            ExpressionAttributeValues=values,
        )
    except RuntimeError as error:
        if (
            not keep_faster and str(error).endswith("ConditionalCheckFailedException")
            and photo_gate().get("workerTrialOwner", {}).get("S") != owner
        ):
            return
        raise


def test_400(commit):
    digest = image_digest(commit)
    gate = photo_gate()
    if gate.get("workerRequestIntervalMs", {}).get("N") != WORKER_INTERVAL_MS or gate.get("pausedStatus"):
        raise RuntimeError("The photo source needs a running 1600ms baseline for this comparison")
    jobs = stable_photo_jobs()
    ids = {job["jobId"] for job in jobs}
    _, workers = live_workers(digest)
    if ids != {worker["jobId"] for worker in workers}:
        raise RuntimeError("The photo worker fleet changed while checking the baseline")

    baseline_end = now_ms()
    window_ms = WINDOW_SECONDS * 1000
    owner = test_owner()
    keep_faster = False
    try:
        begin_400_test(owner)
        started = now_ms()
        until = started + window_ms
        log("WORKER_400_PHASE", {"worker_interval_ms": FASTER_WORKER_INTERVAL_MS, "workers": len(workers), "seconds": WINDOW_SECONDS})
        while now_ms() < until:
            time.sleep(min(10, max(0, (until - now_ms()) / 1000)))
            gate = photo_gate()
            if gate.get("pausedStatus"):
                log("WORKER_400_PAUSE", {"status": gate["pausedStatus"], "elapsed_seconds": (now_ms() - started) / 1000})
                return
            if gate.get("workerTrialOwner", {}).get("S") != owner or gate.get("workerRequestIntervalMs", {}).get("N") != FASTER_WORKER_INTERVAL_MS:
                raise RuntimeError("The trial settings changed while collecting the photo sample")
        stable = ids == {job["jobId"] for job in running_photo_jobs()}
        time.sleep(25)
        baseline = summarize_window(workers, (baseline_end - window_ms, baseline_end - 1))
        candidate = summarize_window(workers, (started, until - 1))
        faster = candidate["archived"] > baseline["archived"] and candidate["completed_vehicles"] > baseline["completed_vehicles"]
        healthy = candidate["rejected"] == 0 and all(
            candidate[metric] <= baseline[metric] for metric in ("http_5xx", "timeouts")
        )
        log("WORKER_400_RESULT", {"stable_workers": stable, "baseline": baseline, "candidate": candidate, "faster": faster, "healthy": healthy})
        if stable and faster and healthy:
            finish_400_test(owner, keep_faster=True)
            keep_faster = True
    finally:
        if not keep_faster:
            finish_400_test(owner)
        gate = photo_gate()
        log("WORKER_400_ACTIVE", {"worker_interval_ms": gate.get("workerRequestIntervalMs", {}).get("N"), "paused": gate.get("pausedStatus")})


def photo_job_history():
    options = {
        "jobQueue": "bcar-prod-queue", "filters": [{"name": "JOB_NAME", "values": [f"{MACHINE}-{RESUME_ID}-photos-*"]}],
        "maxResults": 100,
    }
    jobs = {}
    while True:
        listing = aws("batch", "list-jobs", **options)
        for job in listing["jobSummaryList"]:
            if job.get("startedAt"):
                jobs[job["jobId"]] = job
        if not listing.get("nextToken"):
            return jobs.values()
        options["nextToken"] = listing["nextToken"]


def overlap_ms(job, start, end):
    return max(0, min(job.get("stoppedAt") or end, end) - max(job["startedAt"], start))


def measure_window(interval, start, end, jobs):
    selected = [job for job in jobs if overlap_ms(job, start, end)]
    details = aws("batch", "describe-jobs", jobs=[job["jobId"] for job in selected])["jobs"] if selected else []
    stats = summarize_window(details, (start, end - 1))
    worker_minutes = sum(overlap_ms(job, start, end) for job in selected) / 60_000
    return {
        "interval_ms": interval, "start_ms": start, "end_ms": end,
        "batch_count": len(selected), "worker_minutes": worker_minutes, **stats,
    }


def batch_capacity():
    limits = aws("batch", "describe-compute-environments", computeEnvironments=["bcar-prod-ce"])["computeEnvironments"][0]
    resources = limits["computeResources"]
    result = {"type": resources["type"], "max_vcpus": resources["maxvCpus"], "status": limits["status"]}
    try:
        quota = aws("service-quotas", "get-service-quota", ServiceCode="fargate", QuotaCode="L-3032A538")["Quota"]
        result["account_on_demand_vcpus"] = quota["Value"]
    except RuntimeError as error:
        result["quota_check"] = str(error)
    return result


def concurrency_windows(jobs, start, end):
    changes = Counter()
    for job in jobs:
        if overlap_ms(job, start, end):
            changes[max(job["startedAt"], start)] += 1
            changes[min(job.get("stoppedAt") or end, end)] -= 1
    windows = []
    active = 0
    previous = start
    for timestamp, delta in sorted(changes.items()):
        if not delta:
            continue
        if timestamp > previous:
            windows.append((active, previous, timestamp))
        active += delta
        previous = timestamp
    if previous < end:
        windows.append((active, previous, end))
    return windows


def measure_concurrency(jobs, end):
    windows = concurrency_windows(jobs, end - 75 * 60_000, end)
    log("PHOTO_BATCH_WINDOWS", {
        "peak": max((count for count, _, _ in windows), default=0),
        "longest_seconds": {
            str(count): max(((hi - lo) / 1000 for n, lo, hi in windows if n == count), default=0)
            for count in (6, 7, 8)
        },
    })
    for count in (6, 8):
        matching = [(start, stop) for n, start, stop in windows if n == count and stop - start >= WINDOW_SECONDS * 1000]
        if matching:
            _, stop = matching[-1]
            log("PHOTO_BATCH_SAMPLE", {"concurrency": count, **measure_window(400, stop - WINDOW_SECONDS * 1000, stop, jobs)})
    for name in (RESUME_NAME, COMPANION_NAME):
        execution = describe(name)
        if execution:
            settings = json.loads(execution["input"])
            log("PHOTO_BATCH_EXECUTION", {"name": name, "status": execution["status"], "slots": settings["maxConcurrency"]})


def measure():
    baseline_end = int(datetime.fromisoformat("2026-12-10T00:26:00+00:00").timestamp() * 1000)
    current_end = now_ms() - 30_000
    period_ms = 30 * 60_000
    jobs = photo_job_history()
    for interval, end in ((1600, baseline_end), (400, current_end)):
        log("PHOTO_THROUGHPUT", measure_window(interval, end - period_ms, end, jobs))
    measure_concurrency(jobs, current_end)
    gate = photo_gate()
    with ThreadPoolExecutor(max_workers=4) as pool:
        capacity = pool.submit(batch_capacity)
        photos = pool.submit(pending, RESUME_ID, "photos")
        records = pool.submit(pending, RESUME_ID, "inspection_report")
        workers = pool.submit(running_photo_jobs)
        log("PHOTO_MEASURE_STATUS", {
            "checked_ms": now_ms(), "running": len(workers.result()), "pending": photos.result(), "records_pending": records.result(),
            "worker_interval_ms": gate.get("workerRequestIntervalMs", {}).get("N"), "paused": gate.get("pausedStatus"),
        })
        log("PHOTO_BATCH_CAPACITY", capacity.result())


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    if sys.argv[2:] == ["restore-test"]:
        finish_400_test(test_owner())
    elif sys.argv[2:] == ["measure"]:
        measure()
    else:
        operation = {"inspect": inspect, "test-400": test_400}.get(sys.argv[2] if len(sys.argv) > 2 else "", activate)
        operation(sys.argv[1])
