"""Correlate known scheduled draft jobs with AWS image history. Aggregate facts only."""
from datetime import datetime,timedelta,timezone
import boto3, hashlib, json, re, time
from collections import Counter
zone=timezone(timedelta(hours=9))
def when(d):
    if isinstance(d,int): d=datetime.fromtimestamp(d/1000,timezone.utc)
    return d.astimezone(zone).isoformat(timespec="seconds")
def fail(kind,x):
    print("HIST",kind,"unavailable",type(x).__name__)
def client(name, allowed):
    item=boto3.client(name,region_name='ap-northeast-2')
    def read(model,**kw):
        if model.name not in allowed: raise ValueError('read-only')
    item.meta.events.register('before-call.*.*',read)
    return item
ids=["51877762-3988-49d1-8082-0c03a3ae7d05","02e3592d-b419-4645-aade-a99f4d9cef8c","123bbef4-7ff1-455d-9af5-15a7d350eb9f"]
batch=client("batch",["DescribeJobs"])
logs=client("logs",["GetLogEvents"])
jobs=sorted(batch.describe_jobs(jobs=ids)['jobs'],key=lambda j:j['createdAt'])
first=None
for j in jobs:
    c=j['container']
    assert j['jobName']=='collect-draft' and j['jobQueue'].endswith('/bcar-prod-queue')
    conf=(c.get("image"), c.get("command"), c.get("environment"),c.get("secrets"),c.get("resourceRequirements"))
    if first is None:first=conf
    print("HIST JOB",when(j["startedAt"]),when(j["stoppedAt"]),j["status"],"revision",j["jobDefinition"].split(":")[-1],"latest",c["image"].endswith(":latest"),"same config",conf==first)
    try:
        task=c.get("taskArn","")
        if task.count('/')>=2:
            r=client("ecs",["DescribeTasks"]).describe_tasks(cluster=task.split('/')[-2],tasks=[task])
            digests=[ct.get('imageDigest','')[7:19] for t in r["tasks"] for ct in t["containers"]]
            print("HIST ECS",when(j["startedAt"]),digests)
    except Exception as ex:fail('ecs',ex)
    token=None
    stats=Counter()
    for _ in range(12):
        page=logs.get_log_events(logGroupName='/aws/batch/bcar-prod',logStreamName=c['logStreamName'],startFromHead=True,**({'nextToken':token} if token else {}))
        for ev in page['events']:
            m=ev['message']
            stats['lines']+=1
            if "Draft scan completed:" in m:
                stats.update({k:int(n) for k,n in re.findall(r'\b(unique|updated|deactivated|new)=(\d{1,8})\b',m)})
            for term in ('content-type','charset','utf-8','euc-kr','\ufffd','_inc_carList','WARN','ERROR'):
                stats[term]+=int(term.lower() in m.lower())
            for version in re.findall(r'using Java (\d+(?:\.\d+){1,4})',m):stats["JRE "+version]+=1
        if page.get("nextForwardToken") in (None,token):break
        token=page["nextForwardToken"]
    print("HIST LOG",when(j["startedAt"]),dict(stats))
repo='bcar-prod'
try:
    ecr=client("ecr",["DescribeImages","BatchGetImage"])
    images=ecr.describe_images(repositoryName=repo)["imageDetails"]
    for im in sorted(images,key=lambda i:i['imagePushedAt']):
        tags=im.get('imageTags',[])
        if im['imagePushedAt'].timestamp()<datetime(2026,12,19,tzinfo=timezone.utc).timestamp(): continue
        print("HIST ECR",when(im['imagePushedAt']),im["imageDigest"][7:19], [v[:7] for v in tags if re.fullmatch("latest|[a-f0-9]{40}",v)])
except Exception as ex:fail("ECR",ex)
trail=client('cloudtrail',['LookupEvents'])
for kind in ['BatchGetImage','PutImage']:
    try:
        spans=[(datetime.fromtimestamp(j["createdAt"]/1000,timezone.utc)-timedelta(seconds=5),datetime.fromtimestamp(j["startedAt"]/1000,timezone.utc)+timedelta(seconds=60)) for j in jobs[:2]]
        if kind=="PutImage":spans=[(spans[0][0]-timedelta(hours=8),spans[1][1])]
        for a,b in spans:
            seen=Counter()
            for page in trail.get_paginator('lookup_events').paginate(LookupAttributes=[{'AttributeKey':'EventName','AttributeValue':kind}],StartTime=a,EndTime=b,PaginationConfig={'MaxItems':250}):
                for event in page["Events"]:
                    raw=json.loads(event['CloudTrailEvent'])
                    req=raw.get('requestParameters') or {}
                    if req.get('repositoryName')!=repo:continue
                    if kind=='PutImage' and req.get("imageTag")!="latest":continue
                    res=raw.get('responseElements') or {}
                    result=res.get("images") or [res.get("image") or {}]
                    digests={x["imageId"]["imageDigest"][7:19] for x in result + [{"imageId":id} for id in req.get("imageIds",[])] if (x.get('imageId') or {}).get("imageDigest")}
                    tags={id.get('imageTag') for id in req.get("imageIds",[])}
                    seen[(when(event["EventTime"]),tuple(sorted(digests)),"latest" in tags)]+=1
                time.sleep(.55)
            print("HIST CLOUDTRAIL",kind,when(a),dict(seen))
    except Exception as ex:fail("trail",ex)
