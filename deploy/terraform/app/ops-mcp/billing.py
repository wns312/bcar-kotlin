"""Cost Explorer adapter for the isolated billing Lambda. No caller-selected AWS filters."""
import json
import os
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal


def query(ce, today, account, project):
    start = (today.replace(day=1) - timedelta(days=1)).replace(day=1)
    end = today + timedelta(days=1)
    scope = {"Dimensions": {"Key": "LINKED_ACCOUNT", "Values": [account]}}
    if project:
        scope = {"And": [scope, {"Tags": {"Key": "Project", "Values": [project]}}]}
    params = dict(TimePeriod={"Start": start.isoformat(), "End": end.isoformat()},
                  Granularity="DAILY", Metrics=["UnblendedCost"], Filter=scope,
                  GroupBy=[{"Type": "DIMENSION", "Key": "SERVICE"}])
    days = {}
    for _ in range(10):
        page = ce.get_cost_and_usage(**params)
        for row in page["ResultsByTime"]:
            day = row["TimePeriod"]["Start"]
            data = days.setdefault(day, {"estimated": False, "services": defaultdict(Decimal)})
            data["estimated"] |= row["Estimated"]
            for group in row["Groups"]:
                metric = group["Metrics"]["UnblendedCost"]
                value = Decimal(metric["Amount"])
                if metric["Unit"] != "USD" or not value.is_finite():
                    raise ValueError("Unexpected cost metric")
                data["services"][group["Keys"][0]] += value
        if not page.get("NextPageToken"):
            break
        params["NextPageToken"] = page["NextPageToken"]
    else:
        raise ValueError("Incomplete cost pages")

    def totals(first, until):
        services = defaultdict(Decimal)
        estimated = False
        missing = []
        daily = []
        for offset in range((until - first).days):
            date = (first + timedelta(days=offset)).isoformat()
            row = days.get(date)
            if not row:
                missing.append(date)
                continue
            if not row["services"]:
                missing.append(date)
            estimated |= row["estimated"]
            for name, cost in row["services"].items():
                services[name] += cost
            amount = sum(row["services"].values(), Decimal(0))
            daily.append({"date": date, "usd": str(amount) if row["services"] else None,
                          "estimated": row["estimated"]})
        return {"start": first.isoformat(), "end_exclusive": until.isoformat(),
                "estimated": estimated, "missing_dates": missing, "matched": bool(services),
                "reported_usd": str(sum(services.values())) if services else None,
                "total_usd": str(sum(services.values())) if services and not missing else None,
                "by_service_usd": {k: str(v) for k, v in sorted(services.items(), key=lambda t: -t[1])},
                "daily": daily}

    month = today.replace(day=1)
    return {"scope": "linked_account_project_tag" if project else "linked_account",
            "project": project, "metric": "UnblendedCost", "timezone": "UTC",
            "previous_month": totals(start, month), "current_month": totals(month, end)}


def project_tag_status(ce):
    try:
        tags = ce.list_cost_allocation_tags(TagKeys=["Project"])
        if tags.get("NextToken"):
            return "unknown"
        for tag in tags["CostAllocationTags"]:
            if tag["TagKey"] == "Project":
                return tag["Status"]
        return "not_listed"
    except Exception as exc:
        # Only management/standalone accounts can inspect allocation settings.
        print("tag metadata unavailable", type(exc).__name__)
        return "unknown"


def snapshot(db, ce, now, *, account_view=False):
    today = datetime.fromtimestamp(now, timezone.utc).date()
    project = None if account_view else os.environ["COST_PROJECT"]
    if not account_view and not project:
        raise ValueError("Missing project filter")
    account = os.environ["BILLING_ACCOUNT"]
    table = os.environ["CACHE_TABLE"]
    key = {"id": {"S": f"cost#v2#{account}#{'account' if account_view else 'project#' + project}#{today}"}}
    cached = db.get_item(TableName=table, Key=key, ConsistentRead=True).get("Item", {})
    if "payload" in cached:
        return {**json.loads(cached["payload"]["S"]), "cached": True}
    # One reader fills the daily snapshot. A crashed reader's lease expires after 60 seconds.
    try:
        db.put_item(TableName=table, Item={**key, "expires": {"N": str(now + 60)}},
                    ConditionExpression="attribute_not_exists(id) OR #ttl < :now",
                    ExpressionAttributeNames={"#ttl": "expires"},
                    ExpressionAttributeValues={":now": {"N": str(now)}})
    except db.exceptions.ConditionalCheckFailedException:
        return {"error": "cost_snapshot_busy"}
    result = query(ce, today, account, project)
    if project:
        result["project_tag_status"] = project_tag_status(ce)
    result["queried_at"] = datetime.fromtimestamp(now, timezone.utc).isoformat()
    db.put_item(TableName=table, Item={**key, "expires": {"N": str(now + 172800)},
                                      "payload": {"S": json.dumps(result)}})
    return {**result, "cached": False}


def handler(event, context):
    if event not in ({}, {"scope": "account"}):
        return {"error": "invalid_scope"}
    import boto3
    from botocore.config import Config
    config = Config(connect_timeout=2, read_timeout=5, retries={"total_max_attempts": 1})
    try:
        return snapshot(boto3.client("dynamodb", config=config),
                        boto3.client("ce", region_name="us-east-1", config=config), int(time.time()),
                        account_view=event == {"scope": "account"})
    except Exception as exc:
        print("billing unavailable", type(exc).__name__)
        return {"error": "cost_unavailable"}
