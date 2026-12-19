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
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(stats, range(7)))
    print("INVENTORY", dict(sum(rows, Counter())), "due by shard", [r["due"] for r in rows])
    return rows


def diagnosis():
    import re
    cw = boto3.client("logs",region_name=region)
    cb = boto3.client("codebuild",region_name=region)
    builds = cb.list_builds_for_project(projectName="bcar-prod-geo-refresh")["ids"][:3]
    for b in cb.batch_get_builds(ids=builds)["builds"]:
        if b["buildStatus"]!="FAILED":
            continue
        meta=b["logs"]
        messages = cw.get_log_events(logGroupName=meta["groupName"], logStreamName=meta["streamName"],
                                      limit=240, startFromHead=False)["events"]
        words = ("AccessDenied","OperationAborted","Timeout","Connection","OutOfMemory","No space left",
                 "Error","Exception","Invalid","denied","failed","exit status","geo_refresh_preview.py",
                 "geo_publish_public.py","502","503","NoSuchKey","oom","Throttl","killed","Certificate")
        print("GEO build failure signals", b["buildNumber"], [s for s in words if any(s in e["message"] for e in messages)])
        print("GEO failure classes",sorted(set(m for e in messages for m in re.findall(r'\b[A-Za-z]{2,35}(?:Error|Exception)\b',e["message"]))))
        break
    pilot = batch.describe_jobs(jobs=["405b8fa4-f8bd-4d1d-a9c0-cfbb4a891ac8"])["jobs"][0]
    if pilot["jobName"].startswith("bcar-disclosures-"):
        events = cw.get_log_events(logGroupName="/aws/batch/bcar-prod",logStreamName=pilot["container"]["logStreamName"],
                      limit=120,startFromHead=False)["events"]
        print("PILOT 4 events",len(events), "seconds", (pilot["stoppedAt"]-pilot["startedAt"])//1000,
              "signals",[s for s in ("Unparseable", "failed", "stopped","refreshed=0","Timeout","Exception","403","429")
                         if any(s in e["message"] for e in events)])

def release_status():
    import geo_publish_public as geo
    _, _, client, bucket = geo.connect_storage(region,cars,refs,"bcar-prod-asset-r2",for_writes=False)
    approvals, groups, revision, business, sellers = geo.read_approvals(client,bucket)
    previous = geo.current_release(client,bucket,prefix=geo.PREFIX)
    print("GEO release", (previous.pointer or {}).get("listingCount"), "approval groups",len(groups), "individual approvals",len(approvals))

def latest_outcomes():
    import re
    cw = boto3.client("logs",region_name=region)
    pages = batch.get_paginator("list_jobs").paginate(jobQueue=queue,filters=[{"name":"JOB_NAME","values":["bcar-disclosures-*"]}])
    latest = {}
    for page in pages:
        for j in page["jobSummaryList"]:
            m=re.fullmatch(r"bcar-disclosures-\d+-([0-6])-\d+", j["jobName"])
            if not m:
                continue
            i=int(m[1])
            if i not in latest or latest[i]["createdAt"]<j["createdAt"]:
                latest[i]=j
    for i,j in sorted(latest.items()):
        if j["status"]!="SUCCEEDED":
            print("LATEST",i,j["status"])
            continue
        last=batch.describe_jobs(jobs=[j["jobId"]])["jobs"][0]
        args=last["container"]["command"]
        limit=int(next(x.split("=")[1] for x in args if x.startswith("--disclosure-limit=")))
        messages=cw.get_log_events(logGroupName="/aws/batch/bcar-prod", logStreamName=last["container"]["logStreamName"],
                          limit=550,startFromHead=False)["events"]
        results=[int(x) for e in messages for x in re.findall(r"refreshed=(\d+)",e["message"])]
        indicators={s:sum(s in e["message"] for e in messages) for s in ("Unparseable detail", "월납입금 가격 제외","승계 매물 제외")}
        print("LATEST",i,limit,results[-1] if results else "unknown",indicators)

def shards():
    import re
    import concurrent.futures
    cw = boto3.client("logs",region_name=region)
    pages = batch.get_paginator("list_jobs").paginate(jobQueue=queue,filters=[{"name":"JOB_NAME","values":["bcar-disclosures-*"]}])
    jobs = [j for p in pages for j in p["jobSummaryList"] if re.fullmatch(r"bcar-disclosures-\d+-\d-\d+",j["jobName"])]
    def one(j):
        stream = j["container"].get("logStreamName")
        if j["status"] != "SUCCEEDED" or not stream:
            return j["status"]
        lines = cw.get_log_events(logGroupName="/aws/batch/bcar-prod", logStreamName=stream, limit=10,startFromHead=False)["events"]
        values = [int(x) for line in lines for x in re.findall(r"refreshed=(\d+)",line["message"])]
        return values[-1] if values else "unknown"
    all_jobs = []
    for start in range(0,len(jobs),80):
        selected = jobs[start:start+80]
        all_jobs.extend(batch.describe_jobs(jobs=[j["jobId"] for j in selected])["jobs"])
    latest = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        for j,result in zip(all_jobs,pool.map(one,all_jobs)):
            _,run,seg,wave = j["jobName"].rsplit("-",3)
            if run=="50465014128":
                continue
            latest.setdefault(int(seg),[]).append((j["createdAt"],result))
    print("BATCH_HISTORY",{seg:[r for _,r in sorted(rows)] for seg,rows in sorted(latest.items())})
    return latest

def progress():
    for state in ("SUBMITTED","RUNNABLE","STARTING","RUNNING","FAILED","SUCCEEDED"):
        jobs = batch.list_jobs(jobQueue=queue,jobStatus=state,maxResults=100)["jobSummaryList"]
        matched = [j for j in jobs if j["jobName"].startswith("bcar-disclosures-")]
        if matched:
            print("COLLECTOR",state,len(matched),sorted(j["jobName"].split("-")[-2:] for j in matched) if state!="SUCCEEDED" else "")
    cb = boto3.client("codebuild",region_name=region)
    recent = cb.list_builds_for_project(projectName="bcar-prod-geo-refresh")["ids"][:3]
    if recent:
        for b in cb.batch_get_builds(ids=recent)["builds"]:
            print("GEO",b["buildNumber"],b["buildStatus"],[p["phaseType"] for p in b["phases"] if p.get("phaseStatus")=="FAILED"])

def ensure_no_overlap():
    for state in ("SUBMITTED", "PENDING", "RUNNABLE", "STARTING", "RUNNING"):
        pages = batch.get_paginator("list_jobs").paginate(jobQueue=queue,jobStatus=state)
        if any(page["jobSummaryList"] for page in pages):
            raise RuntimeError("Detail queue already in use")

def run_shard(i, initial, revision):
    sample = mode == "sample"
    before = initial
    prev_delta = 0
    for wave in range(1, 2 if sample else 19):
        if time.time() >= datetime(2026,12,19,11,32,tzinfo=timezone.utc).timestamp():
            break
        due = before["due"]
        if not due or stopped():
            break
        status = gates()
        if status[i][2] or status[-1][2]:
            print("SHARD",i,"paused")
            break
        check_image()
        limit = min(due, 12 if sample else 500)
        job = batch.submit_job(
            jobQueue=queue, jobDefinition=revision,
            jobName=f"bcar-disclosures-{os.environ['GITHUB_RUN_ID']}-{i}-{wave}",
            containerOverrides={"command":["--job=collect-detail", "--next=false", "--disclosures-only=true",
                              "--shards=7", f"--shard={i}", f"--disclosure-limit={limit}"]},
            retryStrategy={"attempts":1})["jobId"]
        print(f"SHARD {i} WAVE {wave} target={limit} batch={job}")
        while True:
            time.sleep(12 if sample else 30)
            info = batch.describe_jobs(jobs=[job])["jobs"][0]
            if info["status"] in ("SUCCEEDED","FAILED"):
                break
        if info["status"] != "SUCCEEDED":
            print("SHARD",i,"failed",info.get("container",{}).get("exitCode"))
            raise RuntimeError(f"Detail job failed on shard {i}")
        after = stats(i)
        delta = after["checked"] - before["checked"]
        print(f"SHARD {i} WAVE {wave} added={delta} remaining={after['due']} all_fields={after['all_fields']}")
        if mode=="finish" and due>50 and delta==0 and wave<10:
            time.sleep(180)
            if not stopped() and (wave==1 or prev_delta>0):
                prev_delta=0
                continue
        prev_delta=delta
        if delta < 1 or (due<=limit and delta<limit//2 and due<50):
            break
        before = after

def resume():
    """Continue only terminated segments after the original worker has closed."""
    import concurrent.futures
    import re
    check_image()
    revision=check_job()
    if stopped():
        raise RuntimeError("Collector stopped")
    retired=set()
    # Leave the detail queue free before the next scheduled cycle.
    cutoff=datetime(2026,12,19,11,32,tzinfo=timezone.utc).timestamp()

    def assist(i):
        row=stats(i)
        if not row["due"]:
            return
        if row["due"]<50:
            print("SMALL",i,"remaining",row["due"])
        run_shard(i,row,revision)

    with concurrent.futures.ThreadPoolExecutor(max_workers=7) as pool:
        futures=[]
        while len(retired)<7 and time.time()<cutoff:
            if stopped():
                break
            pages=batch.get_paginator("list_jobs").paginate(jobQueue=queue,filters=[{"name":"JOB_NAME","values":["bcar-disclosures-*"]}])
            initial={}
            ongoing=set()
            for page in pages:
                for j in page["jobSummaryList"]:
                    m=re.fullmatch(r"bcar-disclosures-(\d+)-([0-6])-(\d+)",j["jobName"])
                    if not m:
                        continue
                    op,i,wave=map(int,m.groups())
                    if j["status"] not in ("SUCCEEDED","FAILED"):
                        ongoing.add(i)
                    if op==(50467729778 if mode=="finish" else 50465309171) and wave>initial.get(i,(0,None))[0]:
                        initial[i]=(wave,j)
            for i,(wave,j) in initial.items():
                if i in retired or i in ongoing:
                    continue
                if j["status"]!="SUCCEEDED" or j["stoppedAt"]/1000>time.time()-180:
                    continue
                # The initial controller only returns early on zero progress
                # or a final small tranche with fewer than half successful.
                last=batch.describe_jobs(jobs=[j["jobId"]])["jobs"][0]
                args=last["container"]["command"]
                if "--disclosures-only=true" not in args or "--next=false" not in args:
                    raise RuntimeError("Mismatch in initial collector")
                limit=int(next(x.split("=")[1] for x in args if x.startswith("--disclosure-limit=")))
                tail=boto3.client("logs",region_name=region).get_log_events(
                   logGroupName="/aws/batch/bcar-prod", logStreamName=last["container"]["logStreamName"],
                   limit=15,startFromHead=False)["events"]
                saved=[int(n) for e in tail for n in re.findall(r"refreshed=(\d+)",e["message"])]
                last_wave=18 if mode=="finish" else 13
                small=50 if mode=="finish" else 500
                if not saved or (wave<last_wave and saved[-1]>0 and not (limit<small and saved[-1]<limit//2)):
                    if limit<500 and saved and saved[-1]==limit:
                        retired.add(i)
                    continue
                retired.add(i)
                if saved[-1]==0 and limit<50:
                    continue
                print("RESUME",i,"after",wave,"saved",saved[-1])
                futures.append(pool.submit(assist,i))
            if mode=="finish" and len(retired)<7:
                for i in set(range(7))-retired-ongoing-set(initial):
                    if stats(i)["due"]<50:
                        retired.add(i)
            if len(retired)<7:
                time.sleep(150)
        for f in futures:
            f.result()
    inventory()

def run():
    import concurrent.futures
    assert mode in ("audit","count","sample","refresh","resume","finish")
    if mode in ("resume","finish"):
        return resume()
    if mode in ("sample","refresh"):
        check_image()
        revision = check_job()
        ensure_no_overlap()
        if stopped():
            raise RuntimeError("Detail collection is stopped")
        gates()
        rows = inventory()
        if mode=="refresh" and sum(rows,Counter())["all_fields"]<10:
            raise RuntimeError("Pilot not validated")
        with concurrent.futures.ThreadPoolExecutor(max_workers=7) as pool:
            futures = [pool.submit(run_shard,i,row,revision) for i,row in enumerate(rows)]
            for f in futures:
                f.result()
        inventory()
    else:
        if mode=="audit":
            print("Stop detail",stopped())
            for check in (check_image, check_job, gates, progress, latest_outcomes, release_status):
                try:
                    value = check()
                    if check is gates:
                        print("Gate interval ms and pause status",value)
                except ClientError as e:
                    print(check.__name__, e.response["Error"]["Code"])
        inventory()

if __name__=="__main__":
    run()
