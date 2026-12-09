"""Resume the approved production vehicle queue and report aggregate progress."""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import re
import subprocess
import sys

REGION = "ap-northeast-2"
ACCOUNT = "313736530215"
IMAGE = "27a5c72c1d312182d5fc5f8d9fbafdaa290829a8"
MACHINE = "bcar-prod-asset-backfill"
STATES = f"arn:aws:states:{REGION}:{ACCOUNT}"
TABLE = "bcar-prod-asset-references"
GATES = ("asset-request-gate:thebestcar", "asset-request-gate:inspection:carmodoo")
RESUME_NAME = "prod-active-vehicle-queue-20261208-tuned"
COMPANION_NAME = "prod-active-vehicle-queue-20261208-companion"
RESUME_ID = "prod-active-queue-20261208"
RESUME_SETTINGS = {"mode": "vehicle-queue", "runId": RESUME_ID, "maxConcurrency": 4}
PILOT_NAME = "prod-carmodoo-gyeonggicar-20261208-p1"
PILOT_ID = "gyeonggicar-20261208-p1"


def aws(service, operation, **params):
    command = ["aws", service, operation, "--region", REGION, "--output", "json", "--no-cli-pager", "--no-paginate"]
    if params:
        command.extend(("--cli-input-json", json.dumps(params)))
    response = subprocess.run(command, capture_output=True, check=False, text=True)
    if response.returncode:
        match = re.search(r"\(([A-Za-z0-9]+)\) when calling", response.stderr)
        raise RuntimeError(f"{service} {operation}: {match[1] if match else 'AWS CLI failed'}")
    return json.loads(response.stdout) if response.stdout.strip() else {}


def key(partition, entry):
    return {"listingId": {"S": partition}, "referenceId": {"S": entry}}


def describe(name):
    try:
        return aws("stepfunctions", "describe-execution", executionArn=f"{STATES}:execution:{MACHINE}:{name}")
    except RuntimeError as error:
        if str(error).endswith("ExecutionDoesNotExist"):
            return None
        raise


def gate_status():
    return {
        key_name.rsplit(":", 1)[-1]: aws(
            "dynamodb", "get-item",
            TableName=TABLE, Key=key(key_name, "source"),
            ProjectionExpression="requestIntervalMs, pausedStatus", ConsistentRead=True,
        ).get("Item", {})
        for key_name in GATES
    }


def apply_photo_400():
    result = aws(
        "dynamodb", "update-item", TableName=TABLE, Key=key(GATES[0], "source"),
        ConditionExpression="requestIntervalMs IN (:baseline, :tested) AND attribute_not_exists(pausedStatus) AND attribute_not_exists(rateTrialOwner)",
        UpdateExpression="SET requestIntervalMs = :tested",
        ExpressionAttributeValues={":baseline": {"N": "500"}, ":tested": {"N": "400"}},
        ReturnValues="ALL_NEW",
    )
    return {"photo_interval_ms": result["Attributes"]["requestIntervalMs"]["N"], "gates": gate_status()}


def verify_deployment():
    definition = aws("stepfunctions", "describe-state-machine", stateMachineArn=f"{STATES}:stateMachine:{MACHINE}")
    states = json.loads(definition["definition"])["States"]
    if "RecheckDeferredVehicles" not in states or "PrepareVehicleQueue" not in states:
        raise RuntimeError("New vehicle queue state machine is not deployed")
    image = aws("ecr", "describe-images", repositoryName="bcar-prod", imageIds=[{"imageTag": "latest"}])
    if IMAGE not in image["imageDetails"][0]["imageTags"]:
        raise RuntimeError("Merged worker image is not latest")


def start(name, settings):
    existing = describe(name)
    if existing:
        if json.loads(existing["input"]) != settings:
            raise RuntimeError("Execution name already exists with different settings")
        return {"name": name, "status": existing["status"], "start": existing["startDate"]}
    result = aws(
        "stepfunctions", "start-execution", stateMachineArn=f"{STATES}:stateMachine:{MACHINE}",
        name=name, input=json.dumps(settings, separators=(",", ":")),
    )
    return {"name": name, "status": "STARTED", "start": result["startDate"]}


def verify_queue_seed():
    checkpoint = aws(
        "dynamodb", "get-item", TableName=TABLE, Key=key(f"asset-backfill:queued:{RESUME_ID}", "progress"),
        ProjectionExpression="scanComplete", ConsistentRead=True,
    )
    if checkpoint.get("Item", {}).get("scanComplete", {}).get("BOOL") is not True:
        raise RuntimeError("Existing vehicle queue has no completed seed")


def running_executions():
    running = aws("stepfunctions", "list-executions", stateMachineArn=f"{STATES}:stateMachine:{MACHINE}", statusFilter="RUNNING", maxResults=100)
    if running.get("nextToken"):
        raise RuntimeError("Could not check all running executions")
    return running["executions"]


def resume():
    verify_deployment()
    verify_queue_seed()
    for e in running_executions():
        if e["name"] == RESUME_NAME:
            return start(RESUME_NAME, RESUME_SETTINGS)
        info = describe(e["name"])
        if info and json.loads(info["input"]).get("runId") == RESUME_ID:
            raise RuntimeError("Another execution is already draining this vehicle queue")
    if describe(RESUME_NAME):
        return start(RESUME_NAME, RESUME_SETTINGS)
    aws("dynamodb", "transact-write-items", TransactItems=[
        {"Update": {
            "TableName": TABLE,
            "Key": key(gate, "source"),
            "ConditionExpression": "attribute_not_exists(pausedStatus) AND (attribute_not_exists(requestIntervalMs) OR requestIntervalMs = :ms)",
            "UpdateExpression": "SET requestIntervalMs = :ms",
            "ExpressionAttributeValues": {":ms": {"N": "500"}},
        }}
        for gate in GATES
    ])
    return start(RESUME_NAME, RESUME_SETTINGS)


def scale():
    verify_deployment()
    verify_queue_seed()
    if describe(COMPANION_NAME):
        return start(COMPANION_NAME, RESUME_SETTINGS)

    primary = describe(RESUME_NAME)
    if not primary or primary["status"] != "RUNNING" or json.loads(primary["input"]) != RESUME_SETTINGS:
        raise RuntimeError("The four-worker production queue is not running with its expected settings")
    for execution in running_executions():
        name = execution["name"]
        if name == RESUME_NAME:
            continue
        other = describe(name)
        if other and json.loads(other["input"]).get("runId") == RESUME_ID:
            raise RuntimeError("Another execution is already draining this vehicle queue")
    if any("pausedStatus" in gate for gate in gate_status().values()):
        raise RuntimeError("An asset source is paused")

    # Both executions share the existing seed and atomically claim work from the same queue.
    return start(COMPANION_NAME, RESUME_SETTINGS)


def pilot():
    verify_deployment()
    return start(PILOT_NAME, {
        "mode": "vehicle-queue", "runId": PILOT_ID, "maxConcurrency": 2,
        "source": "gyeonggicar", "page": 1, "limit": 3,
    })


def pending(run_id, kind):
    params = {
        "TableName": TABLE, "KeyConditionExpression": "listingId = :queue",
        "ExpressionAttributeValues": {":queue": {"S": f"asset-vehicle-queue:{kind}:{run_id}"}},
        "Select": "COUNT", "ConsistentRead": True,
    }
    count = 0
    while True:
        result = aws("dynamodb", "query", **params)
        count += result["Count"]
        if not result.get("LastEvaluatedKey"):
            return count
        params["ExclusiveStartKey"] = result["LastEvaluatedKey"]


def summarize_batch(job, window=None):
    name = job["jobName"]
    kind = "seed" if "-seed-" in name else "photos" if "-photos-" in name else "records"
    result = {"kind": kind, "status": job["status"], "archived": 0, "reused": 0, "rejected": 0, "deferred": 0, "results": 0}
    result["started_at"] = job.get("startedAt")
    result["stopped_at"] = job.get("stoppedAt")
    stream = job.get("container", {}).get("logStreamName")
    if not stream or job["status"] not in ("RUNNING", "SUCCEEDED", "FAILED"):
        return result
    outcomes = Counter()
    result["outcomes"] = outcomes
    pattern = '"seeded"' if kind == "seed" else '"collection"'
    options = {
        "logGroupName": "/aws/batch/bcar-prod", "logStreamNames": [stream],
        "filterPattern": pattern, "limit": 400,
    }
    if window is not None:
        options.update(startTime=window[0], endTime=window[1])
    while True:
        try:
            data = aws("logs", "filter-log-events", **options)
        except RuntimeError as error:
            if str(error).endswith("ResourceNotFoundException"):
                return result
            raise
        for e in data.get("events", []):
            line = e["message"]
            if kind == "seed":
                m = re.search(r"(\d+) of (\d+) matched, (\d+) new photo tasks, (\d+) new inspection tasks", line)
                if m:
                    result["seed"] = dict(zip(("matched", "observed", "photos", "records"), map(int, m.groups())))
                continue
            if "Vehicle " not in line or " collection. " not in line:
                continue
            result["results"] += 1
            if kind == "photos":
                result["archived"] += sum(int(x) for x in re.findall(r"archived (\d+) images", line))
                result["reused"] += sum(int(x) for x in re.findall(r"(\d+) reused photos", line))
                if window is not None and line.rstrip().endswith("scan complete"):
                    result["completed_vehicles"] = result.get("completed_vehicles", 0) + 1
            else:
                original_only = "snapshot incomplete" in line
                if original_only:
                    outcomes["inspection_snapshot_incomplete"] += 1
                    snapshot_error = re.search(r"snapshot incomplete \(([A-Za-z]+(?:Exception|Error))\)", line)
                    if snapshot_error:
                        outcomes[f"snapshot_{snapshot_error[1]}"] += 1
                result["archived"] += int("archived inspection report" in line and not original_only)
                result["reused"] += int("reused inspection report from R2" in line)
            status = re.search(r"source HTTP (\d{3})\b", line)
            if status:
                result["rejected"] += int(status[1] in ("403", "429"))
                outcomes[f"http_{status[1]}"] += 1
            exception = re.search(r"paused on ([A-Za-z]+(?:Exception|Error))\b", line)
            if exception:
                outcomes[exception[1]] += 1
            if "collection timed out" in line:
                outcomes["timeout"] += 1
            result["deferred"] += int(bool(re.search(r"paused on|collection timed out", line)))
        token = data.get("nextToken")
        if not token or token == options.get("nextToken"):
            return result
        options["nextToken"] = token


def observe_execution(name, run_id):
    execution = describe(name)
    if not execution:
        return None
    start_ms = int(datetime.fromisoformat(execution["startDate"]).timestamp() * 1000)
    names = (f"{MACHINE}-seed-{run_id}", f"{MACHINE}-{run_id}-*")
    jobs = []
    for match in names:
        listing = aws("batch", "list-jobs", jobQueue="bcar-prod-queue", filters=[{"name": "JOB_NAME", "values": [match]}], maxResults=100)
        jobs.extend(j["jobId"] for j in listing["jobSummaryList"] if j["createdAt"] >= start_ms)
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(summarize_batch, aws("batch", "describe-jobs", jobs=jobs)["jobs"])) if jobs else []
        remaining = list(pool.map(lambda k: pending(run_id, k), ("photos", "inspection_report")))
    return {
        "name": name, "status": execution["status"], "start": execution["startDate"],
        "pending": dict(zip(("photos", "records"), remaining)), "jobs": results,
        "input_concurrency": json.loads(execution["input"])["maxConcurrency"],
    }


def observe():
    with ThreadPoolExecutor(max_workers=4) as pool:
        executions = (
            pool.submit(observe_execution, RESUME_NAME, RESUME_ID),
            pool.submit(observe_execution, PILOT_NAME, PILOT_ID),
        )
        gates = pool.submit(gate_status)
        companion = pool.submit(describe, COMPANION_NAME).result()
        # Batch jobs are collected once by queue ID, including jobs from the companion.
        return {
            "checked": datetime.now(timezone.utc).isoformat(),
            "executions": [e.result() for e in executions],
            "gates": gates.result(),
            "companion": {"status": companion["status"], "start": companion["startDate"]} if companion else None,
        }


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    operation = {
        "resume": resume, "scale": scale, "pilot": pilot, "observe": observe, "apply-photo-400": apply_photo_400,
    }[sys.argv[1]]
    print("BCAR_ASSET_ROLLOUT " + json.dumps(operation()))
