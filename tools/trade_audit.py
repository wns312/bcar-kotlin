"""Read-only. Aggregate counters only. Never print identifying car or seller data."""

from collections import Counter
import boto3
import re
import unicodedata
from collections import defaultdict


def simple(text):
    return "".join(unicodedata.normalize("NFKC", text).split()).casefold()


def normalize(text):
    return re.sub(r"주식회사|\(주\)|[^가-힣a-z0-9]", "", simple(text))


matches = defaultdict(set)
methods = defaultdict(set)
pending = Counter()
check = Counter()


region = "ap-northeast-2"
if (
    boto3.client("sts", region_name=region).get_caller_identity()["Account"]
    != "313736530215"
):
    raise RuntimeError("Wrong account")
db = boto3.resource("dynamodb", region_name=region)
cars = db.Table("bcar-prod-cars")
refs = db.Table("bcar-prod-asset-references")
print(
    "TRADE stop",
    cars.get_item(
        Key={"carNumber": "_control"},
        ProjectionExpression="stopDetail",
        ConsistentRead=True,
    ).get("Item"),
)
for site in ["no1-kcar", "jym", "pocari", "insaeng", "gojunyong", "eutteum", "hangisa"]:
    gate = refs.get_item(
        Key={
            "listingId": "asset-request-gate:carmodoo:" + site,
            "referenceId": "source",
        },
        ProjectionExpression="requestIntervalMs, pausedStatus",
        ConsistentRead=True,
    ).get("Item")
    print("TRADE gate", site, gate)
totals = Counter()
comparison = Counter()
unique = set()
origins = Counter()
page = {}
while True:
    page = cars.scan(
        ProjectionExpression="agency,detailPageNum,#d.tradeType,#d.sellingDealer,#d.sourceKey,#d.modelYear",
        FilterExpression="isActive=:active",
        ExpressionAttributeValues={":active": True},
        ExpressionAttributeNames={"#d": "detail"},
        **(
            {"ExclusiveStartKey": page["LastEvaluatedKey"]}
            if "LastEvaluatedKey" in page
            else {}
        ),
    )
    for row in page["Items"]:
        totals["active"] += 1
        detail = row.get("detail") or {}
        if not detail:
            totals["no_detail"] += 1
            continue
        agency = (row.get("agency") or "").strip()
        if agency:
            unique.add(agency)
            comparison["agency_present"] += 1
            if "".join(agency.split()) == "더베스트자동차":
                comparison["operator"] += 1
        else:
            comparison["no_agency"] += 1
        source = detail.get("sourceKey", "legacy")
        origins[
            source
            if source
            in {
                "carmodoo:" + k
                for k in (
                    "no1-kcar",
                    "jym",
                    "pocari",
                    "insaeng",
                    "gojunyong",
                    "eutteum",
                    "hangisa",
                )
            }
            else "legacy_or_other"
        ] += 1
        if not str(row.get("detailPageNum", "")).isdigit():
            totals["invalid_id"] += 1
        elif detail.get("tradeType") in {"매매알선", "직접매도"} and detail.get(
            "sellingDealer"
        ):
            totals["complete"] += 1
            observed = detail["sellingDealer"]
            matches[agency].add(observed)
            methods[agency].add(detail["tradeType"])
            if simple(agency) == simple(observed):
                check["consistent"] += 1
            elif normalize(agency) == normalize(observed):
                check["legal_form_or_spacing"] += 1
            elif normalize(agency) in normalize(observed) or normalize(
                observed
            ) in normalize(agency):
                check["substring_only"] += 1
            else:
                check["distinct"] += 1
            if (
                detail["tradeType"] == "직접매도"
                and simple(observed) != "더베스트자동차"
            ):
                check["direct_other"] += 1
            if (
                detail["tradeType"] == "매매알선"
                and simple(observed) == "더베스트자동차"
            ):
                check["broker_self"] += 1
            method = "direct" if detail["tradeType"] == "직접매도" else "broker"
            if agency == detail["sellingDealer"]:
                comparison[method + "_exact"] += 1
            elif "".join(agency.split()) == "".join(detail["sellingDealer"].split()):
                comparison[method + "_space"] += 1
            else:
                comparison[method + "_different"] += 1
            if detail.get("tradeType") == "직접매도":
                totals["direct"] += 1
        elif detail.get("tradeType") or detail.get("sellingDealer"):
            totals["partial"] += 1
        else:
            totals["both_missing"] += 1
            pending[agency] += 1
    if not page.get("LastEvaluatedKey"):
        break
print("TRADE totals", dict(totals), "sources", dict(origins))

print("TRADE comparison", dict(comparison), "distinct_agencies", len(unique))

print("TRADE check", dict(check))
print(
    "TRADE mapping", dict(Counter((len(matches[a]), len(methods[a])) for a in unique))
)
print(
    "TRADE varying parties",
    sum(pending[a] for a in pending if len(matches[a]) > 1),
    "varying types",
    sum(pending[a] for a in pending if len(methods[a]) > 1),
)
