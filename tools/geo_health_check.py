"""Operations-only read check. Return aggregate counts, never records or logs."""
from collections import Counter
from datetime import datetime, timezone
import boto3, re
from geo_refresh_preview import read_pages, scan_live_inventory, matching_photos, listing_for, SOURCE_ID
region='ap-northeast-2'
cars='bcar-prod-cars'
refs='bcar-prod-asset-references'
db=boto3.resource('dynamodb',region_name=region)
def only_read(model,**kwargs):
    if model.name not in ('Scan','GetItem'): raise RuntimeError("Read only")
db.meta.client.meta.events.register('before-call.dynamodb',only_read)
counts=Counter()
for row in read_pages(db.Table(cars).scan,ConsistentRead=True,ProjectionExpression='carNumber,detailPageNum,isActive,#d.images,detailError',ExpressionAttributeNames={'#d':'detail'}):
    if row.get('carNumber','_').startswith('_'):continue
    state='active' if row.get('isActive') is True else 'inactive'
    counts[state]+=1
    counts[state+'_with_images']+=bool((row.get('detail') or {}).get('images'))
    counts[state+'_valid_id']+=bool(SOURCE_ID.fullmatch(row.get('detailPageNum') or ''))
    counts[state+'_detail_error']+=bool(row.get('detailError'))
print('VERIFY vehicles',dict(counts))
control=db.Table(cars).get_item(Key={'carNumber':'_control'},ProjectionExpression='stopDetail',ConsistentRead=True).get('Item',{})
print('VERIFY stop_detail',control.get('stopDetail') is True)
sources=['thebestcar']+['carmodoo:'+v for v in ['no1-kcar','jym','pocari','insaeng','gojunyong','eutteum','hangisa']]
for source in sources:
    item=db.Table(refs).get_item(Key={'listingId':'asset-request-gate:'+source,'referenceId':'source'},ProjectionExpression='pausedStatus,pausedAt',ConsistentRead=True).get('Item',{})
    ts=str(item.get('pausedAt',''))
    print('VERIFY gate',source,int(item.get('pausedStatus',0)),ts if re.fullmatch(r'[0-9:TZ.+-]{10,34}',ts) else '-')
batch=boto3.client('batch',region_name=region)
logs=boto3.client('logs',region_name=region)
since=int(datetime(2026,12,20,14,tzinfo=timezone.utc).timestamp()*1000)
for kind,q in [('collect-draft','bcar-prod-queue'),('collect-detail','bcar-prod-detail-queue')]:
    jobs=[j for p in batch.get_paginator('list_jobs').paginate(jobQueue=q,filters=[{'name':'AFTER_CREATED_AT','values':[str(since)]}]) for j in p['jobSummaryList'] if j['jobName'].startswith(kind)]
    print('VERIFY history',kind,len(jobs))
    stats=Counter()
    for i in range(0,len(jobs),100):
        for j in batch.describe_jobs(jobs=[j['jobId'] for j in jobs[i:i+100]])['jobs']:
            stream=j.get('container',{}).get('logStreamName')
            if not stream: continue
            token=None
            values={}
            reason=None
            while True:
                page=logs.get_log_events(logGroupName='/aws/batch/bcar-prod',logStreamName=stream,startFromHead=True,**({'nextToken':token} if token else {}))
                for ev in page['events']:
                    msg=ev['message']
                    if any(t in msg for t in ["Job 'collect-detail' completed:",'Draft scan completed:', 'Drafts reconciled:']):
                        values.update({k:int(n) for k,n in re.findall(r'\b(done|remaining|shard|hop|scanned|unique|updated|deactivated|new|changed)=(\d{1,9})\b',msg)})
                    if 'Blocked after ' in msg:
                        reason=next((s for s in ('HTTP 403','HTTP 429','HTTP 503','AssetSourceHttpException','SocketTimeoutException','timed out','empty','SSLHandshakeException','ConnectException','TimeoutException','UnknownHostException','IllegalStateException') if s in msg),'other')
                if page.get('nextForwardToken') in (token,None):break
                token=page['nextForwardToken']
            when=datetime.fromtimestamp(j['createdAt']/1000,timezone.utc).isoformat()[:13]
            if kind=='collect-draft':print('VERIFY draft UTC',when,j['status'],values)
            else:stats[(when,reason,values.get('hop'),values.get('done')==0)]+=1
    if stats:print('VERIFY detail UTC blocked/hop/zero jobs',dict(stats))
v,m,p,r=scan_live_inventory(cars,refs,region)
d=Counter()
for key,vehicle in v.items():
    matches=matching_photos(vehicle,m.get(key),p.get(key,()))
    d['matched_photo']+=bool(matches)
    d['valid_listing']+=bool(listing_for(vehicle,matches,b'local-audit-only'))
print('VERIFY GEO',len(v),len(m),len(p),len(r),dict(d))
