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

if __name__=='__main__':
    assert mode in ('audit','quick','activate')
    inspect_gates()
    rows=pending()
    queued_state(rows)
    if mode=='audit':
        audit(rows[:15])
    if mode=='activate':
        activate()
    else:
        build()
    recent()
