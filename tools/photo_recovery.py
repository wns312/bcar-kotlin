"""One-time recovery for the production image queue. Never change detail-source controls."""
from collections import Counter
from datetime import datetime, timezone
import hashlib, os, time
from urllib.parse import urlsplit, urljoin
import boto3
from botocore.exceptions import ClientError
from geo_refresh_preview import attached_photos, photo_list_hash, read_pages

region = 'ap-northeast-2'
mode = os.environ['MODE']
sha = '6786d1664de7f71c788dc1041dc2eede9d38aa3d'
queue = 'bcar-prod-queue'
definition = 'bcar-prod-asset-incremental-job'
db = boto3.resource('dynamodb', region_name=region)
cars = db.Table('bcar-prod-cars')
refs = db.Table('bcar-prod-asset-references')
batch = boto3.client('batch',region_name=region)
base = 'https://thebestcar.kr/car/carView.html'
cdn = 'image.carmodoo.com'
photo_key = dict(listingId='asset-request-gate:carmodoo:images', referenceId='source')
detail_key = dict(listingId='asset-request-gate:thebestcar', referenceId='source')

def utc():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')

def controls():
    return [refs.get_item(Key=k, ConsistentRead=True).get('Item',{}) for k in [detail_key,photo_key]]

def inspect_gates():
    items = controls()
    for name,row in zip(['detail','images'],items):
        print("GATE",name, 'exists',bool(row),'intervalMs',row.get('requestIntervalMs'), 'pause',row.get('pausedStatus'),
              row.get('pausedAt'),'lastPermitUntil',row.get('nextRequestAt'),'workerMs',row.get('workerRequestIntervalMs'))
    return items

def pending():
    return list(read_pages(refs.query,KeyConditionExpression='listingId = :q',
            ExpressionAttributeValues={':q':'asset-photo-queue:thebestcar'},ConsistentRead=True))

def vehicle(row):
    item=cars.get_item(Key={'carNumber':row['referenceId']},ConsistentRead=True,
                ProjectionExpression='carNumber,detailPageNum,isActive,#d.images',ExpressionAttributeNames={'#d':'detail'}).get('Item',{})
    urls=item.get('detail',{}).get('images',[])
    if (item.get('isActive') is True and 'thebestcar:'+item['detailPageNum']==row['sourceListingId']
            and photo_list_hash(urls)==row['photoListHash']):
        return item

def queued_state(rows):
    c=Counter()
    now=int(time.time()*1000)
    later=[]
    for r in rows:
        if r.get("leaseUntil",0)>now:
            c["leased"]+=1
        elif r.get("retryAfter",0)>now:
            c["deferred"]+=1
            later.append(int(r["retryAfter"])/1000)
        else:
            c["ready"]+=1
        if 'retryAfter' in r:
            c['prior_failure']+=1
    times=[datetime.fromtimestamp(s,timezone.utc).isoformat(timespec="seconds") for s in sorted(later)]
    print("QUEUE",utc(),len(rows),dict(c),"retry windows",times[:1],times[-1:])
    return c

def audit(rows):
    counts=Counter()
    for row in rows[:300]:
        car=vehicle(row)
        if not car:
            counts["stale"]+=1
            continue
        counts["active"]+=1
        urls=car['detail']['images']
        counts['listed_slots']+=len(urls)
        counts['cdn_slots']+=sum(urlsplit(urljoin(base,u)).hostname==cdn for u in urls if u.strip())
        existing=len(attached_photos(car,refs))
        counts['attached_before']+=existing
        if existing:
            counts['already_have_photos']+=1
    print("TARGET",dict(counts))

def build():
    jobs=batch.describe_job_definitions(jobDefinitionName=definition,status='ACTIVE')['jobDefinitions']
    rev=max(jobs,key=lambda r:r['revision'])
    cfg=rev['containerProperties']
    args=cfg['command']
    expected=cfg['image'].endswith('/'+os.environ['IMAGE_REPO']+':latest')
    params=(set(args)=={'--job=asset-sync','--next=false','--asset-incremental=true',
             '--bcar.asset.vehicle-source.base-uri='+base,'--bcar.asset.vehicle-source.allowed-image-hosts[0]='+cdn})
    image=boto3.client('ecr',region_name=region).describe_images(repositoryName=os.environ['IMAGE_REPO'],
           imageIds=[{'imageTag':'latest'}])['imageDetails'][0]
    tagged=sha in image.get('imageTags',[])
    print('BUILD','revision',rev['revision'],'uses_latest',expected,'args_match',params,'sha_matches',tagged)
    return rev['jobDefinitionArn'] if expected and params and tagged else None

def jobs():
    pages=batch.get_paginator('list_jobs').paginate(jobQueue=queue,filters=[{'name':'JOB_NAME','values':['asset-incremental*']}])
    return sorted([j for p in pages for j in p['jobSummaryList'] if j['createdAt']/1000>time.time()-10800],key=lambda j:j['createdAt'], reverse=True)

def recent():
    for j in jobs()[:5]:
        print("BATCH",datetime.fromtimestamp(j['createdAt']/1000, timezone.utc).isoformat(timespec="seconds"),
              j['status'], "scheduled" if j['jobName']=='asset-incremental' else "manual")


def guard():
    detail,image=controls()
    if detail.get('pausedStatus')!=403 or detail.get('pausedAt')!='2026-12-19T15:57:50.326229298Z':
        raise RuntimeError("Shared source changed, inspect before proceeding")
    if 'pausedStatus' in image:
        raise RuntimeError("Photo-host pause is active")
    return detail,image

def activate():
    target=build()
    if not target:
        raise RuntimeError("Photo job definition or image not validated")
    detail,image=guard()
    if not image:
        ms=int(detail.get('requestIntervalMs',1000))
        if not 400<=ms<=10000:
            raise RuntimeError('Unexpected prior pacing')
        refs.put_item(Item={**photo_key, 'requestIntervalMs':ms},
                      ConditionExpression='attribute_not_exists(listingId) AND attribute_not_exists(referenceId)')
        print("CONFIG photo control added at",ms,"ms")
    post,after=guard()
    if not 400<=int(after.get('requestIntervalMs',0))<=10000 or post.get('pausedAt')!=detail.get('pausedAt'):
        raise RuntimeError("Control verification failed")
    print("CONFIG confirmed, detail remains paused")
    inspect_gates()

import re

def gate_check():
    detail, image=guard()
    if int(image.get("requestIntervalMs",-1))!=400 or "workerRequestIntervalMs" in image:
        raise RuntimeError("Unexpected image throttle")

def summary(job):
    detail=batch.describe_jobs(jobs=[job["jobId"]])['jobs'][0]
    stream=detail.get('container',{}).get('logStreamName')
    status=job['status']
    label="regular" if job['jobName']=='asset-incremental' else "recovery"
    if not stream:
        print("JOB",label,status,"no log stream")
        return None
    result=boto3.client('logs',region_name=region).get_log_events(logGroupName='/aws/batch/bcar-prod',
             logStreamName=stream,limit=1200,startFromHead=False)
    lines=[e['message'] for e in result['events']]
    text='\n'.join(lines)
    metrics=re.findall(r'incremental photo collection: (\d+) processed, (\d+) superseded, (\d+) deferred',text)
    totals=[sum(map(int,re.findall(p,text))) for p in [r'archived (\d+) images',r'(\d+) missing at source',r'(\d+) empty at source',r'(\d+) URLs outside the allowlist',r'(\d+) non-photo responses']]
    errors=sorted(set(re.findall(r'HTTP (\d{3})|\b([A-Za-z]{2,50}(?:Error|Exception))\b',text)))
    print("JOB",label,job['jobId'],status,metrics[-1:] or None,'photos/missing/empty/excluded/nonphoto',totals,errors[:4])
    if any(k in text for k in ('HTTP 403','HTTP 429','AccessDenied','not authorized to perform')):
        raise RuntimeError('Request restriction or IAM failure')
    return tuple(map(int,metrics[-1])) if metrics else None

def get_batch(table,keypairs,projection,aliases=None):
    found=[]
    for i in range(0,len(keypairs),85):
        req={table.name:dict(Keys=keypairs[i:i+85],ConsistentRead=True,ProjectionExpression=projection)}
        if aliases:
            req[table.name]["ExpressionAttributeNames"]=aliases
        for k in range(5):
            reply=db.batch_get_item(RequestItems=req)
            found.extend(reply["Responses"].get(table.name,[]))
            req=reply.get("UnprocessedKeys",{})
            if not req: break
            time.sleep(1+k)
        if req: raise RuntimeError("Unfinished inventory read")
    return found

def snapshot(rows):
    vehicles=get_batch(cars,[{"carNumber":r["referenceId"]} for r in rows],
                    "carNumber,detailPageNum,isActive,#d.images",{"#d":"detail"})
    indexed={v['carNumber']:v for v in vehicles}
    active={}
    c=Counter()
    for r in rows:
        v=indexed.get(r['referenceId'])
        if not v or not v.get("isActive") or "thebestcar:"+v.get('detailPageNum',"")!=r["sourceListingId"]:
            c["inactive_or_replaced"]+=1
            continue
        urls=v.get("detail",{}).get("images",[])
        if photo_list_hash(urls)!=r["photoListHash"]:
            c["superseded"]+=1
            continue
        c["active"]+=1
        c["slots"]+=len(urls)
        c["cdn"]+=sum(urlsplit(urljoin(base,u)).hostname==cdn for u in urls if u.strip())
        active[v["carNumber"]]=v
    print("TARGET backlog",dict(c))
    return active

def pointers(active):
    keys=[{"listingId":"asset-current:thebestcar:"+v['detailPageNum'],"referenceId":hashlib.sha256(v["carNumber"].encode()).hexdigest()} for v in active.values()]
    data=get_batch(refs,keys,'listingId,referenceId,carNumber,photoListHash,versionsByOrder,observedAtMs')
    current={r['carNumber']:r for r in data if r.get('carNumber') in active and r.get("photoListHash")==photo_list_hash(active[r["carNumber"]]["detail"]["images"])}
    print("OBSERVED active car mappings",len(current),"with images",sum(bool(p.get('versionsByOrder')) for p in current.values()),"photos",sum(len(p.get('versionsByOrder',{})) for p in current.values()))
    return current

def drain(initial):
    revision=build()
    if not revision: raise RuntimeError("Version mismatch")
    gate_check()
    if len(initial)>1200: raise RuntimeError("Unexpected queue size")
    active=snapshot(initial)
    start=int(time.time()*1000)
    pointers(active)
    seen=set()
    launched=0
    failed=0
    first=True
    idle=0
    lowest=len(initial)
    while time.time() < min(start/1000+310*60,datetime(2026,12,19,22,0,tzinfo=timezone.utc).timestamp()):
        gate_check()
        rows=pending()
        c=queued_state(rows)
        batchjobs=jobs()
        live=[j for j in batchjobs if j['status'] not in ('FAILED','SUCCEEDED')]
        for j in batchjobs:
            if j['createdAt']<start or j in live or j['jobId'] in seen: continue
            seen.add(j['jobId'])
            stats=summary(j)
            if stats and sum(stats[:2])>0:
                failed=0
            elif j['status']=='FAILED':
                failed+=1
        if failed>=2:
            raise RuntimeError('Two consecutive failures without progress')
        if len(rows)<lowest:
            lowest=len(rows)
            idle=0
        elif live or c['ready']:
            idle+=1
        if idle>26:
            raise RuntimeError("No change for 15 minutes")
        if not live and not rows: break
        if not live and not c['ready']:
            first=False
        cap = 1 if first else min(3,1+c['ready']//25)
        if c['ready'] and len(live)<cap:
            if launched>=185 or not build(): raise RuntimeError('Check job budget or deployed collector')
            gate_check()
            result=batch.submit_job(jobName=f"asset-incremental-recovery-{os.environ['GITHUB_RUN_ID']}-{launched+1}",
                     jobQueue=queue,jobDefinition=revision,retryStrategy={'attempts':1})
            launched+=1
            print("RUN",launched,result['jobId'])
        if first and len(rows)<len(initial): first=False
        time.sleep(35)
    print("SUMMARY submissions",launched)
    final=pending()
    queued_state(final)
    inspect_gates()
    current=pointers(active)
    print("RESULT changed since recovery",sum(int(p.get("observedAtMs",0))>=start for p in current.values()))
    if final: raise RuntimeError("Queue still has work")


if __name__=='__main__':
    assert mode in ('audit','quick','drain')
    inspect_gates()
    rows=pending()
    queued_state(rows)
    if mode=='audit':
        pointers(snapshot(rows))
    if mode=='drain':
        drain(rows)
    else:
        build()
    recent()
