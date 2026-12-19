"""One-time recovery for the production image queue. Never change detail-source controls."""
from collections import Counter
from datetime import datetime, timezone
import hashlib, os, time
from urllib.parse import urlsplit, urljoin
import boto3
from botocore.exceptions import ClientError
from concurrent.futures import ThreadPoolExecutor
from geo_refresh_preview import matching_photos
from geo_attach_inspection_archives import connect_storage
import re, io
from PIL import Image
from geo_refresh_preview import photo_list_hash, read_pages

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
    if any('ApiCallTimeoutException' in line for line in lines):
        print('HEALTH API timeout entries',sum('ApiCallTimeoutException' in line for line in lines),
              'thumbnail deferrals',sum('Vehicle thumbnail deferred to publication' in line for line in lines),
              'HTTP 403/429',sum('HTTP 403' in line or 'HTTP 429' in line for line in lines))
    text='\n'.join(lines)
    metrics=re.findall(r'incremental photo collection: (\d+) processed, (\d+) superseded, (\d+) deferred',text)
    totals=[sum(map(int,re.findall(p,text))) for p in [r'archived (\d+) images',r'(\d+) missing at source',r'(\d+) empty at source',r'(\d+) URLs outside the allowlist',r'(\d+) non-photo responses']]
    errors=sorted(set(re.findall(r'HTTP (\d{3})|\b([A-Za-z]{2,50}(?:Error|Exception))\b',text)))
    print("JOB",label,datetime.fromtimestamp(job['createdAt']/1000,timezone.utc).isoformat(timespec='seconds'),status,metrics[-1:] or None,'photos/missing/empty/excluded/nonphoto',totals,errors[:4])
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


since=int(datetime.fromisoformat('2026-12-19T16:28:43+00:00').timestamp()*1000)

def progress():
    batchjobs=[j for j in jobs() if j['createdAt']>=since]
    live=[j for j in batchjobs if j['status']=='RUNNING']
    regular=[j for j in batchjobs if j['status'] in ('SUCCEEDED','FAILED') and j['jobName']=='asset-incremental']
    recovery=[j for j in batchjobs if j['status'] in ('SUCCEEDED','FAILED') and j['jobName']!='asset-incremental']
    print("SUMMARY last 3h since deployment",dict(Counter(('scheduled' if j['jobName']=='asset-incremental' else 'recovery',j['status']) for j in batchjobs)))
    timing=[j for j in recovery if j["jobId"]=="f1cdbd85-a0f5-43ad-9c7a-61b5a302dc63"]
    for j in regular[:2]+recovery[:2]+live+timing:
        summary(j)

def verify_recovered():
    def scan(i):
        table=boto3.Session(region_name=region).resource('dynamodb').Table(refs.name)
        return list(read_pages(table.scan,Segment=i,TotalSegments=5,ConsistentRead=True,
            FilterExpression="begins_with(listingId, :prefix) AND observedAtMs >= :start",
            ProjectionExpression="listingId,referenceId,carNumber,photoListHash,versionsByOrder,observedAtMs",
            ExpressionAttributeValues={":prefix":"asset-current:thebestcar:", ":start":since}))
    with ThreadPoolExecutor(5) as pool:
        changed=[r for part in pool.map(scan,range(5)) for r in part]
    if mode=='card':
        job=batch.describe_jobs(jobs=['f1cdbd85-a0f5-43ad-9c7a-61b5a302dc63'])['jobs'][0]
        if not job['jobName'].startswith('asset-incremental-recovery-50511275928-') or job['status']!='SUCCEEDED':
            raise RuntimeError('Unexpected batch')
        summary(job)
        changed=[p for p in changed if job['startedAt']-5000 <= p['observedAtMs'] <= job['stoppedAt']+5000]
    print("OBSERVED in selected interval",len(changed),"cars",len({p["carNumber"] for p in changed}),
          "photos",sum(len(r['versionsByOrder']) for r in changed),
          "with images",sum(bool(r['versionsByOrder']) for r in changed))
    if not changed:
        raise RuntimeError('No image observations')
    vehicles=get_batch(cars,[{"carNumber":plate} for plate in sorted({p["carNumber"] for p in changed})],
                    "carNumber,detailPageNum,isActive,#d.images",{"#d":"detail"})
    active={v['carNumber']:v for v in vehicles if v.get("isActive")}
    current={}
    stale=Counter()
    for p in changed:
        plate=p["carNumber"]
        vehicle=active.get(plate)
        if not vehicle or "asset-current:thebestcar:"+vehicle["detailPageNum"]!=p["listingId"]:
            stale["inactive_or_replaced"]+=1
        elif p["photoListHash"]!=photo_list_hash(vehicle.get('detail',{}).get('images',[])):
            stale["replaced_photos"]+=1
        elif p['referenceId']!=hashlib.sha256(plate.encode()).hexdigest():
            raise RuntimeError("Pointer key mismatch")
        else:
            current[plate]=p
    print("OBSERVED active current",len(current),"outdated",dict(stale))
    verify_links(current,active)
    queued_state(pending())
    inspect_gates()
    progress()

def verify_links(linked,active):
    matches={}
    expected={}
    c=Counter()
    for plate,p in linked.items():
        v=active[plate]
        source='thebestcar:'+v['detailPageNum']
        urls=v['detail']['images']
        c['image_slots']+=len(urls)
        for order,digest in p.get('versionsByOrder',{}).items():
            legacy=f"VEHICLE_IMAGE|{order}|{digest}|{urls[int(order)]}"
            ident=f"vehicle|{len(plate.encode('utf-16-le'))//2}:{plate}|{legacy}"
            ref=hashlib.sha256(ident.encode()).hexdigest()
            expected[(source,ref)]=plate
        matches[plate]=[]
    keys=[dict(listingId=a,referenceId=b) for a,b in expected]
    data=get_batch(refs,keys,'listingId,referenceId,carNumber,sourceUrl,#t,#o,sha256,objectKey,contentType,sizeBytes',{'#t':'type','#o':'order'})
    for r in data:
        if r['type']=='VEHICLE_IMAGE' and r['carNumber']==expected[(r['listingId'],r['referenceId'])]:
            matches[r['carNumber']].append(r)
    objects={}
    for plate,results in matches.items():
        v=active[plate]
        final=matching_photos(v,linked[plate],results)
        c['cars']+=1
        c['photos']+=len(final)
        c['cars_with_photos']+=bool(final)
        c['cars_all_slots']+=len(final)==len(v['detail']['images'])
        for order,r in final:
            objects[r['sha256']]=r
    print("RESULT expected",len(keys),"references",len(data),"distinct",len(objects),dict(c))
    if c['photos']!=len(keys):
        raise RuntimeError("Not all observations linked to valid images")

    if mode=='card' and not 1<=len(objects)<=2500:
        raise RuntimeError("Only allow a small set in the affected batch interval")
    verify_storage(objects)

def fill_one_card(client,bucket,objects,source):
    from geo_thumbnails import collected_card, MAX_CARD_BYTES
    from photo_thumbnail import encode_thumbnail, MAX_BYTES
    import base64
    if not re.fullmatch('[0-9a-f]{64}',source):
        raise RuntimeError("Invalid source checksum")
    path=f'assets/thumbnails/cards-v1/{source[:2]}/{source}.webp'
    original=objects[source]
    if original['objectKey']!=f'assets/sha256/{source[:2]}/{source}':
        raise RuntimeError("Unexpected original key")
    resp=client.get_object(Bucket=bucket,Key=original['objectKey'])
    body=resp['Body'].read(MAX_BYTES+1)
    if (len(body)!=original['sizeBytes'] or resp['Metadata'].get('sha256')!=source
        or hashlib.sha256(body).hexdigest()!=source or resp['ContentType']!=original['contentType']):
        raise RuntimeError("Original did not match vehicle reference")
    thumb=encode_thumbnail(body)
    if not 0<len(thumb)<=MAX_CARD_BYTES:
        raise RuntimeError("Invalid card size")
    with Image.open(io.BytesIO(thumb),formats=['WEBP']) as im:
        if max(im.size)>480 or im.is_animated: raise RuntimeError("Invalid card")
        im.load()
    _,_,writer,target=connect_storage(region,cars.name,refs.name,'bcar-prod-asset-r2',for_writes=True)
    if target!=bucket: raise RuntimeError("Unexpected storage")
    def restrict(model,params,**kwargs):
        if (model.name!='PutObject' or params.get('Bucket')!=bucket or params.get('Key')!=path
            or params.get('IfNoneMatch')!='*' or params.get('ContentType')!='image/webp'):
            raise RuntimeError("Only conditional creation of one missing private card permitted")
    writer.meta.events.register_first('before-parameter-build.s3',restrict)
    try:
        writer.put_object(Bucket=target,Key=path,Body=thumb,IfNoneMatch='*',ContentType='image/webp',
            ContentMD5=base64.b64encode(hashlib.md5(thumb).digest()).decode(),
            Metadata={'source-sha256':source,'sha256':hashlib.sha256(thumb).hexdigest()})
    except ClientError as err:
        if err.response['ResponseMetadata']['HTTPStatusCode']!=412: raise
    if collected_card(client,bucket,source)!=thumb:
        raise RuntimeError("Private card readback failed")
    print("RESULT one missing card restored and decoded with exact checksum")


def verify_storage(objects):
    if not objects: return
    _,_,s3,bucket=connect_storage(region,cars.name,refs.name,'bcar-prod-asset-r2',for_writes=False)
    def read_only(model,**kwargs):
        if model.name not in ('HeadObject','GetObject'):
            raise RuntimeError("Only image reads allowed")
    s3.meta.events.register('before-call.s3',read_only)
    def check(key):
        digest,thumb,sample=key
        r=objects[digest]
        path=f'assets/thumbnails/cards-v1/{digest[:2]}/{digest}.webp' if thumb else r['objectKey']
        label='card' if thumb else 'original'
        for attempt in range(3):
            try:
                resp=(s3.get_object if sample else s3.head_object)(Bucket=bucket,Key=path)
                meta=resp['Metadata']
                length=resp['ContentLength']
                if sample:
                    raw=resp['Body'].read()
                    if len(raw)!=length or hashlib.sha256(raw).hexdigest()!=meta.get('sha256'):
                        return label+'_content_mismatch'
                    with Image.open(io.BytesIO(raw)) as im: im.load()
                if thumb:
                    ok=length>0 and resp.get('ContentType')=='image/webp' and meta.get('source-sha256')==digest
                else:
                    ok=length==r['sizeBytes'] and resp.get('ContentType')==r['contentType'] and meta.get('sha256')==digest
                return label+('_ok' if ok else '_metadata_mismatch')
            except Exception as e:
                if attempt==2 or isinstance(e,ClientError) and e.response.get('Error',{}).get('Code') in ('403','404','AccessDenied','NoSuchKey'):
                    return label+'_'+(str(e.response['Error']['Code']) if isinstance(e,ClientError) else type(e).__name__)
                time.sleep(attempt+1)
    keys=[(d,thumb,i<48) for i,d in enumerate(sorted(objects)) for thumb in (False,True)]
    with ThreadPoolExecutor(18) as pool:
        results=list(pool.map(check,keys))
        totals=Counter(results)
    print("STORAGE",dict(totals),"sample GET each kind",min(len(objects),48))
    if mode=='card' and totals==Counter({'original_ok':len(objects),'card_ok':len(objects)-1,'card_404':1}):
        i=results.index('card_404')
        digest,thumb,_=keys[i]
        if not thumb or check(keys[i])!='card_404': raise RuntimeError('Recheck storage before proceeding')
        fill_one_card(s3,bucket,objects,digest)
        results[i]=check((digest,True,True))
        totals=Counter(results)
        print("STORAGE after repair",dict(totals))
    if totals["original_ok"]!=len(objects) or totals["card_ok"]!=len(objects):
        raise RuntimeError("Inspect storage differences")

if __name__=='__main__':
    assert mode in ('audit','quick','status','verify','card')
    inspect_gates()
    rows=pending()
    queued_state(rows)
    if mode=='audit':
        pointers(snapshot(rows))
    build()
    recent()
    if mode=='status': progress()
    if mode=='card' and (rows or not build()): raise RuntimeError('Review status before card repair')
    if mode in ('verify','card'): verify_recovered()
