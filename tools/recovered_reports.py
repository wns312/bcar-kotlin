"""Count matching report types among recovered active listings. Read only, aggregate output."""
import boto3
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import time
from geo_refresh_preview import read_pages, photo_list_hash
from geo_attach_inspection_archives import REPORT, SNAPSHOT
region='ap-northeast-2'
cars,refs='bcar-prod-cars','bcar-prod-asset-references'
db=boto3.resource('dynamodb',region_name=region)
begin=int(datetime.fromisoformat("2026-12-19T16:28:43+00:00").timestamp()*1000)
end=int(datetime.fromisoformat("2026-12-19T19:53:19+00:00").timestamp()*1000)
check=datetime.fromisoformat("2026-12-19T23:28:24.153027+00:00")
def scan(segment):
    source=boto3.Session(region_name=region).resource("dynamodb").Table(refs)
    return list(read_pages(source.scan,Segment=segment,TotalSegments=6,ConsistentRead=True,
        FilterExpression="(begins_with(listingId,:p) AND observedAtMs BETWEEN :a AND :b) OR (begins_with(listingId,:q) AND #t IN (:r,:s))",
        ProjectionExpression="listingId,carNumber,photoListHash,observedAtMs,sourceUrl,#t,contentType,collectedAt",
        ExpressionAttributeNames={"#t":"type"},
        ExpressionAttributeValues={":p":"asset-current:thebestcar:",":a":begin,":b":end,":q":"thebestcar:",":r":REPORT,":s":SNAPSHOT}))
photos={}
reports=defaultdict(list)
with ThreadPoolExecutor(6) as pool:
    for page in pool.map(scan,range(6)):
        for r in page:
            if 'photoListHash' in r: photos[r["carNumber"]]=r
            elif r.get('carNumber'): reports[r["listingId"],r['carNumber'],r.get("sourceUrl")].append(r)
targets=[dict(carNumber=n) for n in photos]
active={}
for start in range(0,len(targets),75):
    request={cars:dict(Keys=targets[start:start+75],ConsistentRead=True,
        ProjectionExpression="carNumber,detailPageNum,isActive,#d.images,#d.carCheckSrc",
        ExpressionAttributeNames={"#d":"detail"})}
    for _ in range(5):
        resp=db.batch_get_item(RequestItems=request)
        for v in resp["Responses"][cars]:
            plate=v["carNumber"]
            p=photos[plate]
            if (v.get('isActive') and p['listingId']=="asset-current:thebestcar:"+v["detailPageNum"]
                and p["photoListHash"]==photo_list_hash(v["detail"]["images"])):
                active[plate]=v
        request=resp.get("UnprocessedKeys",{})
        if not request: break
        time.sleep(1)
    assert not request
pending=list(read_pages(db.Table(refs).query,KeyConditionExpression='listingId=:q',ExpressionAttributeValues={':q':'asset-report-queue:thebestcar'},ConsistentRead=True))
queue={(row.get('sourceListingId'),row['referenceId']) for row in pending}
print("RESULT observed",len(photos),"active",len(active),"queue total",len(queue),"at",datetime.now(timezone.utc).isoformat())
for asof in (check,None):
    grouped=Counter()
    for n,v in active.items():
        listing='thebestcar:'+v["detailPageNum"]
        src=v["detail"].get('carCheckSrc')
        docs=[r for r in reports[listing,n,src] if not asof or datetime.fromisoformat(r['collectedAt'].replace('Z','+00:00'))<=asof]
        original=any(r["type"]==REPORT and r["contentType"] in ["text/html","application/xhtml+xml"] for r in docs)
        archive=any(r["type"]==SNAPSHOT and r["contentType"]=="application/zip" for r in docs)
        status='no URL' if not (src or '').strip() else 'pair' if original and archive else 'no zip' if original else 'only zip' if archive else 'no matched archive'
        grouped[status,(listing,n) in queue]+=1
    print("RESULT",("at eligibility check" if asof else "latest"),dict(grouped))
