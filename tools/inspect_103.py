import boto3
from recovery_103 import CHECK, tb
from botocore.exceptions import ClientError
import os
if boto3.client("sts").get_caller_identity()["Account"]!="313736530215":
    raise RuntimeError("Wrong account")
db = boto3.client("dynamodb")
for name in (tb.CARS, tb.REFS):
    try:
        info = db.describe_table(TableName=name)["Table"]
        pitr = db.describe_continuous_backups(TableName=name)["ContinuousBackupsDescription"]["PointInTimeRecoveryDescription"]
        print("RECOVERY history",name,"bytes",info.get('TableSizeBytes'),"status",pitr.get('PointInTimeRecoveryStatus'),"in_range",bool(pitr.get("EarliestRestorableDateTime") and pitr['EarliestRestorableDateTime'] < CHECK < pitr['LatestRestorableDateTime']),"stream",bool(info.get("LatestStreamArn")),"managed",not info.get('SSEDescription',{}).get("KMSMasterKeyArn"))
    except ClientError as err:
        print("RECOVERY history",name,err.response["Error"]["Code"])
try:
    image=boto3.client('ecr').describe_images(repositoryName='bcar-prod',imageIds=[{'imageTag':'latest'}])['imageDetails'][0]
    print('RECOVERY deployed',os.environ['EXPECTED_SHA'] in image.get('imageTags',[]))
except ClientError as err:
    print("RECOVERY image",err.response["Error"]["Code"])
