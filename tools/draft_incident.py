import boto3, datetime, time
region="ap-northeast-2"
assert boto3.client("sts",region_name=region).get_caller_identity()['Account']=="313736530215"
name="bcar-prod-cars"
backup="bcar-cars-before-draft-repair-20261221"
db=boto3.client("dynamodb",region_name=region)
def find():
    rows=db.list_backups(TableName=name,TimeRangeLowerBound=datetime.datetime(2026,12,20,tzinfo=datetime.timezone.utc))["BackupSummaries"]
    return next((b for b in rows if b["BackupName"]==backup),None)
from botocore.config import Config
row=find()
assert row and row['BackupStatus']=='AVAILABLE'
assert db.describe_backup(BackupArn=row['BackupArn'])['BackupDescription']['SourceTableDetails']['TableName']==name
expected="1dfc4d2f0a5dc179a2aca22c42fb4c1f1d930183"
now=int(time.time())
assert datetime.datetime(2026,12,21,12,15,tzinfo=datetime.timezone.utc).timestamp()<=now<datetime.datetime(2026,12,21,13,10,tzinfo=datetime.timezone.utc).timestamp()
batch=boto3.client("batch",region_name=region,config=Config(retries={'total_max_attempts':1}))
ecr=boto3.client("ecr",region_name=region)
latest=ecr.describe_images(repositoryName='bcar-prod',imageIds=[{"imageTag":"latest"}])['imageDetails'][0]
assert expected in latest["imageTags"]
print("HIST release",expected[:7],latest["imageDigest"][7:19])
def idle():
    for q in ['bcar-prod-queue','bcar-prod-detail-queue','bcar-prod-sync-and-upload-queue']:
        for status in ('SUBMITTED','PENDING','RUNNABLE','STARTING','RUNNING'):
            jobs=batch.list_jobs(jobQueue=q,jobStatus=status,maxResults=100)
            if jobs.get('nextToken') or any(j["jobName"].startswith(("collect-draft","collect-detail","assign-cars","sync-upload")) for j in jobs["jobSummaryList"]):
                return False
    return True
for attempt in range(26):
    if idle():break
    time.sleep(30)
else:raise RuntimeError('Waiting for other jobs')
now=int(time.time())
assert now<datetime.datetime(2026,12,21,13,10,tzinfo=datetime.timezone.utc).timestamp()
assert expected in ecr.describe_images(repositoryName='bcar-prod',imageIds=[{"imageTag":"latest"}])['imageDetails'][0]["imageTags"]
recent=batch.list_jobs(jobQueue='bcar-prod-queue',filters=[dict(name="JOB_NAME",values=["collect-draft"])],maxResults=100)["jobSummaryList"]
assert max(recent,key=lambda x:x['createdAt'])['jobId']=="f096104b-ae54-4dc8-8309-bcab36dd901e","Snapshot changed"
definition="bcar-prod-job:2"
job=batch.describe_job_definitions(jobDefinitions=[definition])["jobDefinitions"][0]
assert job["status"]=="ACTIVE" and job["containerProperties"]["image"].endswith("/bcar-prod:latest")
locks="bcar-prod-ops-mcp-requests"
key={"id":{"S":"request#draft-charset-repair-20261221"}}
def claim(k,expiry):
    return {"Put":dict(TableName=locks,Item={**k,"expires":{"N":str(now+expiry)}},ConditionExpression="attribute_not_exists(id) OR expires < :now",ExpressionAttributeValues={":now":{"N":str(now)}})}
db.transact_write_items(TransactItems=[claim(key,86400),claim({"id":{"S":"draft-lock"}},1800)])
result=batch.submit_job(jobName="collect-draft",jobQueue="bcar-prod-queue",jobDefinition=definition,containerOverrides={
    "command":["--job=collect-draft","--next=false"],
    "environment":[{"name":"BCAR_REPAIR_DRAFT_ENCODING","value":"true"}]})
print("HIST submit",result["jobId"],"draft only")
db.update_item(TableName=locks,Key=key,UpdateExpression="SET jobId = :j",ExpressionAttributeValues={":j":{"S":result["jobId"]}})
