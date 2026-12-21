"""Check restore coverage, incident scope and any in-flight collectors. No record values are logged."""
import boto3,re,datetime
from collections import Counter
from geo_refresh_preview import read_pages
region="ap-northeast-2"
table="bcar-prod-cars"
db=boto3.resource("dynamodb",region_name=region)
def read_only(model,**kwargs):
    if model.name not in {"Scan","DescribeContinuousBackups","DescribeTable","ListBackups"}:raise RuntimeError("read-only")
db.meta.client.meta.events.register("before-call.dynamodb",read_only)
d=db.meta.client
try:
    v=d.describe_continuous_backups(TableName=table)["ContinuousBackupsDescription"]["PointInTimeRecoveryDescription"]
    print("HIST PITR",v["PointInTimeRecoveryStatus"],v.get("EarliestRestorableDateTime"),v.get("LatestRestorableDateTime"))
    print("HIST table bytes",d.describe_table(TableName=table)["Table"]["TableSizeBytes"])
    now=datetime.datetime.now(datetime.timezone.utc)
    print("HIST backups",[(str(i['BackupCreationDateTime']),i['BackupStatus']) for i in d.list_backups(TableName=table,TimeRangeLowerBound=now-datetime.timedelta(days=4))['BackupSummaries']][:8])
except Exception as e:print("HIST coverage",type(e).__name__)
current={}
prior=[]
stats=Counter()
for i in read_pages(db.Table(table).scan,ConsistentRead=True,ProjectionExpression="carNumber,detailPageNum,isActive,title,agency,seller,#d.modelYear,uploadStatus,detailError",ExpressionAttributeNames={"#d":"detail"}):
    key=i['carNumber']
    if key.startswith('_'):continue
    if i['isActive']:
        stats["active"]+=1
        stats["damaged"]+="\ufffd" in key
        stats["damaged_with_detail"]+="\ufffd" in key and "detail" in i
        stats["active_with_detail"]+="detail" in i
        stats['duplicate_source_id']+=i["detailPageNum"] in current
        current[i['detailPageNum']]=i
    else:prior.append(i)
for i in prior:
    sid=i['detailPageNum']
    if sid not in current or "\ufffd" in i["carNumber"]:continue
    stats["past"]+=1
    stats["invalid_format"]+=not bool(re.fullmatch(r"(?:[가-힣]{2})?[0-9]{2,3}[가-힣][0-9]{4}",i["carNumber"]))
    stats["detail"]+="detail" in i
    stats["detail_error"]+=bool(i.get("detailError"))
    stats["with_upload_status"]+=i.get('uploadStatus','NONE')!='NONE'
print("HIST coverage",dict(stats))
