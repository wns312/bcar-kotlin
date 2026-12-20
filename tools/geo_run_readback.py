"""Only report recognized publishing stages and aggregate matches, never raw logs."""
import boto3
from botocore.exceptions import ClientError
import re
region='ap-northeast-2'
build=boto3.client("codebuild", region_name=region)
logs=boto3.client("logs", region_name=region)
project='bcar-prod-geo-refresh'
tokens=['Public approvals changed during this build','GEO photo review','Public approval review has','Prepared ','BCAR Motors release has','Private GEO is current','BCAR Motors release is current','BUILD SUCCESSFUL','Traceback','An error occurred','No space left','out of memory']
try:
    ids=build.list_builds_for_project(projectName=project)['ids'][:3]
    for run in build.batch_get_builds(ids=ids)['builds']:
        if run['buildNumber']<1647:continue
        print('AUDIT run',run['buildNumber'],run['buildStatus'],run.get('currentPhase'))
        detail=run['logs']
        assert detail['groupName']=='/aws/codebuild/'+project
        frames=logs.get_log_events(logGroupName=detail['groupName'],logStreamName=detail['streamName'],startFromHead=False,limit=800)
        messages='\n'.join(e['message'] for e in frames['events'])
        print('AUDIT stages',run['buildNumber'],[word.strip() for word in tokens if word in messages])
        print('AUDIT exclusions',re.findall(r'Additional exclusions: presentation=[0-9]+, options=[0-9]+, liens=[0-9]+, report year=[0-9]+',messages))
except ClientError as e:
    print('AUDIT unable to read status',e.response['Error']['Code'])
