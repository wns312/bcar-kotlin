"""One-off disclosure backfill. Log only aggregate inventory statistics."""
from collections import Counter
from datetime import datetime, timezone, timedelta
import os
import time
import boto3
from botocore.exceptions import ClientError

mode = os.environ["MODE"]
region = "ap-northeast-2"
prod_sha = "99a8101d6cb194421e4846b08888ec2d43c4c1be"
queue = "bcar-prod-detail-queue"
definition = "bcar-prod-detail-job"
refs = "bcar-prod-asset-references"
sites = "no1-kcar jym pocari insaeng gojunyong eutteum hangisa".split()
batch = boto3.client("batch", region_name=region)
db = boto3.client("dynamodb", region_name=region)
cars = "bcar-prod-cars"

def stopped():
    res = db.get_item(TableName=cars, Key={"carNumber": {"S":"_control"}},
                      ProjectionExpression="stopDetail",ConsistentRead=True)
    return res.get("Item",{}).get("stopDetail",{}).get("BOOL",False)

def gates():
    out = []
    for site in sites + ["thebestcar"]:
        src = site if site == "thebestcar" else "carmodoo:" + site
        row = db.get_item(TableName=refs,Key={"listingId":{"S":"asset-request-gate:"+src},
              "referenceId":{"S":"source"}},ProjectionExpression="requestIntervalMs,pausedStatus",
              ConsistentRead=True).get("Item",{})
        out.append((site, row.get("requestIntervalMs",{}).get("N","1000"), row.get("pausedStatus",{}).get("N")))
    return out

def check_image():
    ecr = boto3.client("ecr", region_name=region)
    imgs = ecr.describe_images(repositoryName=os.environ["IMAGE_REPO"],
         imageIds=[{"imageTag":"latest"},{"imageTag":prod_sha}])["imageDetails"]
    ok = any({prod_sha, "latest"}.issubset(r.get("imageTags", [])) for r in imgs)
    print("Collector image matches latest",ok)
    if not ok:
        raise RuntimeError("Collector build differs from expected version")

def check_job():
    job = max(batch.describe_job_definitions(jobDefinitionName=definition,status="ACTIVE")["jobDefinitions"],key=lambda x:x["revision"])
    cfg = job["containerProperties"]
    ok = any(e["name"]=="BATCH_DETAILSOURCEGATETABLE" and e["value"]==refs for e in cfg["environment"])
    image_ok = cfg["image"].endswith("/"+os.environ["IMAGE_REPO"]+":latest")
    print("Batch revision",job["revision"],"gated",ok,"latest",image_ok)
    if not ok or not image_ok:
        raise RuntimeError("Unexpected detail job definition")
    return job["jobDefinitionArn"]

def stats(i):
    totals = Counter()
    now = datetime.now(timezone.utc)
    cutoff = (now - timedelta(days=5)).isoformat()
    pages = db.get_paginator("scan").paginate(
        TableName=cars, Segment=i,TotalSegments=7,ConsistentRead=True,
        ProjectionExpression="#d.presentationNumber,#d.disclosureCheckedAt,#d.#opts,#d.hasSeizure,#d.hasMortgage,#d.tradeType,#d.sellingDealer",
        ExpressionAttributeNames={"#d":"detail","#opts":"options"},
        FilterExpression="isActive = :t", ExpressionAttributeValues={":t":{"BOOL":True}})
    for page in pages:
        for item in page["Items"]:
            d = item.get("detail",{}).get("M",{})
            totals["active"]+=1
            if not d:
                totals["missing_detail"]+=1
                continue
            if not d.get("presentationNumber",{}).get("S","").strip():
                totals["missing_presentation"]+=1
                continue
            if d.get("tradeType",{}).get("S") and d.get("sellingDealer",{}).get("S"):
                totals["trade_fields"]+=1
            date = d.get("disclosureCheckedAt",{}).get("S","")
            if not date or date <= cutoff:
                totals["due"]+=1
                continue
            totals["checked"]+=1
            opts = bool(d.get("options",{}).get("L"))
            s,m = (d.get(k,{}).get("BOOL") for k in ("hasSeizure","hasMortgage"))
            totals["options"]+=int(opts)
            totals["both_known"]+=int(s is not None and m is not None)
            totals["seizure_yes"]+=int(s is True)
            totals["mortgage_yes"]+=int(m is True)
            totals["all_fields"]+=int(opts and s is not None and m is not None)
    return totals

def inventory():
    rows = [stats(i) for i in range(7)]
    print("INVENTORY", dict(sum(rows, Counter())), "due by shard", [r["due"] for r in rows])
    return rows

if __name__=="__main__":
    assert mode in ("audit","count","sample","refresh")
    if mode != "count":
        print("Stop detail",stopped())
        for check in (check_image, check_job, gates):
            try:
                value = check()
                if check is gates:
                    print("Gate interval ms and pause status",value)
            except ClientError as e:
                print(check.__name__, e.response["Error"]["Code"])
    inventory()
    if mode not in ("count","audit"):
        raise RuntimeError("Refresh not enabled until deployment validation")
