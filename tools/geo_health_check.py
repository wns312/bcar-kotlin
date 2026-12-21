import boto3,collections
from geo_refresh_preview import read_pages
region="ap-northeast-2"
db=boto3.resource("dynamodb",region_name=region)
def readonly(model, **kw):
    if model.name not in ("Scan","GetItem"):raise ValueError("Read only")
db.meta.client.meta.events.register('before-call.dynamodb',readonly)
cars=db.Table("bcar-prod-cars")
ref=db.Table('bcar-prod-asset-references')
for s in ['thebestcar','carmodoo:images']+['carmodoo:'+v for v in ['no1-kcar','jym','pocari','insaeng','gojunyong','eutteum','hangisa']]:
    i=ref.get_item(Key={'listingId':'asset-request-gate:'+s,'referenceId':'source'},ProjectionExpression='pausedStatus,pausedAt,requestIntervalMs').get('Item',{})
    print('HIST gate',s,i)
print('HIST stop',cars.get_item(Key={'carNumber':'_control'},ProjectionExpression='stopDetail').get('Item',{}))
stats=collections.Counter()
for row in read_pages(cars.scan,ProjectionExpression="carNumber,isActive,assignedUserId,uploadStatus,paid"):
    if row.get("carNumber","_").startswith("_"): continue
    key=('active' if row.get('isActive') else 'inactive','assigned' if row.get('assignedUserId') else 'unassigned','paid' if row.get('paid') else 'unpaid',row.get('uploadStatus','unknown'))
    stats[key]+=1
for k,v in stats.items():print("HIST counts",*k,v)
b=boto3.client("batch",region_name=region)
job=b.describe_jobs(jobs=['9d05fe8b-1e9c-4a3a-817d-255a7abbecdd'])['jobs'][0]
print("HIST job",job['jobName'],job['jobDefinition'].split('/')[-1],job['container'].get('resourceRequirements'))
