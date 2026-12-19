"""Read-only. No vehicle identifiers, source requests or data changes."""
from collections import Counter, defaultdict
from datetime import datetime
import re
import boto3
from recovery_103 import CHECK, snapshot, tb, d

deploy=datetime.fromisoformat("2026-12-19T05:36:15+00:00")
recovered=datetime.fromisoformat("2026-12-19T05:49:55+00:00")

def phase(ts):
    if not ts: return '-'
    if ts < CHECK: return 'prior'
    if ts < deploy: return 'old'
    if ts < recovered: return 'release'
    return 'later'

def stamp(v):
    return datetime.fromisoformat(v.replace("Z","+00:00")) if v else None

def main():
    if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
        raise RuntimeError("Account")
    rows=snapshot()
    if len(rows)>500: return
    logs=boto3.client("logs",region_name=tb.REGION)
    uploads=defaultdict(list)
    results=Counter()
    for page in logs.get_paginator("filter_log_events").paginate(
        logGroupName="/aws/batch/bcar-prod",
        startTime=int(CHECK.timestamp()*1000),
        filterPattern='?"올림" ?"업로드 실패" ?"분류 불가" ?"Draft scan completed" ?"assigned=" ?"Details progress:" ?"Unparseable detail" ?"승계 매물 제외" ?"월납입금 가격 제외"'):
        for event in page["events"]:
            msg=event["message"]
            ts=datetime.fromtimestamp(event["timestamp"]/1000,tz=CHECK.tzinfo)
            hour=ts.strftime("%d-%H")
            found=re.search(r"(올림 \d+/\d+|업로드 실패|분류 불가):\s*(\S+)",msg)
            if found:
                uploads[found[2]].append(ts)
                results[hour,'upload' if found[1].startswith("올림") else 'fail']+=1
            for name, regex in [('draft',r"new=(\d+), updated=(\d+), deactivated=(\d+)"),('assign',r"assigned=(\d+) released=(\d+)")]:
                hit=re.search(regex,msg)
                if hit: print("COUNT",ts.strftime("%d-%H%M"),name,*hit.groups())
            hit=re.search(r"Details progress: (\d+)/(\d+)",msg)
            if hit and hit[1]==hit[2]: results[hour,'details']+=int(hit[1])
            if any(x in msg for x in ("Unparseable detail","승계 매물 제외","월납입금 가격 제외")): results[hour,'exclude']+=1
    print("COUNT logs",dict(results))
    refs=boto3.resource("dynamodb",region_name=tb.REGION).Table(tb.REFS)
    counts=Counter()
    profiles=Counter()
    for part,site,car in rows:
        plate=car['carNumber']
        up=stamp(car.get('uploadedAt'))
        assigned=stamp(car.get('assignedAt'))
        mirror=d.profile(part,site,car)[6]=='mirror'
        held=(part,site) in {(5,'gojunyong'),(46,'no1-kcar'),(56,'hangisa')} and not mirror and d.window(car.get("assignedAt"))==('before' if part==46 else 'none') and d.window(car.get('uploadedAt'))==('before' if part==46 else 'none')
        matching=any(up and abs((up-t).total_seconds())<60 for t in uploads[plate])
        listing='thebestcar:'+car['detailPageNum']
        dates=[]
        q=dict(KeyConditionExpression='listingId=:id',ExpressionAttributeValues={':id':listing},ProjectionExpression='carNumber,collectedAt',ConsistentRead=True)
        while True:
            resp=refs.query(**q)
            dates.extend(stamp(i['collectedAt']) for i in resp['Items'] if i.get('collectedAt') and i.get('carNumber')==plate)
            if not resp.get('LastEvaluatedKey'): break
            q['ExclusiveStartKey']=resp['LastEvaluatedKey']
        first=min(dates,default=None)
        queued=False
        if mirror and not dates:
            item=refs.get_item(Key={'listingId':'asset-photo-queue:thebestcar','referenceId':plate},ConsistentRead=True,ProjectionExpression='sourceListingId').get('Item',{})
            queued=item.get('sourceListingId')==listing
        typ='prior_hold' if held else 'uploaded' if matching else 'event' if uploads[plate] else 'assigned' if phase(assigned)=='old' else 'other'
        counts[typ]+=1
        profiles[typ,'mirror' if mirror else 'legacy',phase(assigned),phase(up),phase(first) if not queued else 'queue',bool(car.get('paid')),bool(car['detail'].get('presentationNumber'))]+=1
    print('COUNT groups',dict(counts))
    for k,n in profiles.most_common(): print('COUNT profile',n,*k)

if __name__=='__main__': main()
