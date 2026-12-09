"""Enable local request pacing once the running photo workers use the merged image."""

import re
import sys
import time

from ops_asset_backfill_rollout import ACCOUNT, GATES, RESUME_ID, TABLE, aws, key, pending
from ops_asset_throughput_test import log, now_ms, photo_gate, running_photo_jobs, summarize_window


WORKERS = 4
WORKER_INTERVAL_MS = "1600"
SHARED_INTERVAL_MS = "400"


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


if __name__ == "__main__":
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Unexpected AWS account")
    operation = inspect if sys.argv[2:] == ["inspect"] else activate
    operation(sys.argv[1])
