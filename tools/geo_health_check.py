"""Return stage markers only for the current scheduled publisher. No stream names or message bodies."""
import boto3,datetime,re
from collections import Counter
def client(name,allowed):
    s=boto3.client(name,region_name='ap-northeast-2')
    def check(model,**kw):
        if model.name not in allowed:raise ValueError("read only")
    s.meta.events.register('before-call.*.*',check)
    return s
b=client("codebuild",["ListBuildsForProject","BatchGetBuilds"])
l=client("logs",["GetLogEvents"])
p='bcar-prod-geo-refresh'
ids=b.list_builds_for_project(projectName=p)["ids"][:2]
for build in b.batch_get_builds(ids=ids)["builds"]:
    assert build["projectName"]==p
    c=build["logs"]
    print("HIST stage",build["buildNumber"],build["buildStatus"],build["currentPhase"])
    if "streamName" not in c:continue
    r=l.get_log_events(logGroupName='/aws/codebuild/'+p,logStreamName=c['streamName'],startFromHead=False,limit=550)
    seen={}
    labels=["GEO source gate","GEO active keys","GEO inventory counts","GEO ZIP views","GEO photo review","Public approval review has","Downloading https://services.gradle","Starting a Gradle","BUILD SUCCESSFUL","BUILD FAILED","> Task :geo-publisher:run","Uploading large GEO","Published ","listing thumbnails.","OutOfMemory","disk space","Exception","Traceback","FAILED","Killed","error while","Additional exclusions","BCAR Motors release","Private GEO is current","active listings with archived photos","Cannot allocate","ReadTimeoutError","Rendering","CRC"]
    for e in r["events"]:
        line=e['message']
        for marker in labels:
            if marker in line:
                at=datetime.datetime.fromtimestamp(e["timestamp"]/1000,datetime.timezone(datetime.timedelta(hours=9))).isoformat(timespec="seconds")
                seen[marker]=at[11:19]
    print("HIST events",seen)
