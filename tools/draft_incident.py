import boto3, datetime, time
region="ap-northeast-2"
assert boto3.client("sts",region_name=region).get_caller_identity()['Account']=="313736530215"
name="bcar-prod-cars"
backup="bcar-cars-before-draft-repair-20261221"
db=boto3.client("dynamodb",region_name=region)
def find():
    rows=db.list_backups(TableName=name,TimeRangeLowerBound=datetime.datetime(2026,12,20,tzinfo=datetime.timezone.utc))["BackupSummaries"]
    return next((b for b in rows if b["BackupName"]==backup),None)
def protect():
    row=find()
    if not row:
        row=db.create_backup(TableName=name,BackupName=backup)['BackupDetails']
    for i in range(36):
        d=db.describe_backup(BackupArn=row['BackupArn'])['BackupDescription']
        assert d["SourceTableDetails"]["TableName"]==name
        if d["BackupDetails"]["BackupStatus"]=="AVAILABLE":
            print("HIST backup",backup,"AVAILABLE",d['BackupDetails']['BackupCreationDateTime'],d['SourceTableDetails'].get("ItemCount"),d['BackupDetails'].get("BackupSizeBytes"))
            return
        time.sleep(15)
    raise RuntimeError("no backup ready")
protect()
