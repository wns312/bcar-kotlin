import re, datetime, boto3, time, collections
region="ap-northeast-2"
target='efcc8dd1-e8fd-44ac-96f8-59a23fc3385d'
def awsc(name,allowed):
    client=boto3.client(name,region_name=region)
    def check(model,**kw):
        if model.name not in allowed:raise ValueError("read only")
    client.meta.events.register('before-call.*.*',check)
    return client
batch=awsc('batch',['DescribeJobs','ListJobs'])
logs=awsc('logs',['GetLogEvents'])
kst=datetime.timezone(datetime.timedelta(hours=9))
def stamp(t):return datetime.datetime.fromtimestamp(t/1000,kst).isoformat(timespec='minutes')
recent=batch.list_jobs(jobQueue='bcar-prod-queue',filters=[dict(name="JOB_NAME",values=["assign-cars"])],maxResults=100)['jobSummaryList']
for j in sorted(recent,key=lambda j:j["createdAt"],reverse=True)[:10]:
    print('HIST assign',stamp(j["createdAt"]),j["status"])
j=batch.describe_jobs(jobs=[target])['jobs'][0]
assert j['jobName']=='collect-draft'
c=j['container']
print('HIST state',j['status'],len(j.get('attempts',[])),c['command']==['--job=collect-draft','--next=false'])
for a in j.get("attempts",[]) + ([dict(container=c)] if j["status"]=="RUNNING" else []):
    stream=a['container'].get('logStreamName')
    if not stream:continue
    counts=collections.Counter()
    token=None
    for _ in range(20):
        p=logs.get_log_events(logGroupName='/aws/batch/bcar-prod',logStreamName=stream,startFromHead=True,**({'nextToken':token} if token else {}))
        for e in p['events']:
            msg=e['message']
            for marker in ['invalid vehicle number','replacement characters','Unsupported or malformed source','lacks enough verified listing matches','Unsafe draft turnover','DraftExtractor: missing','Java heap space','Crc32MismatchException','Next job submission disabled','SourceAdminLogin','RuntimeException','access denied','ConditionalCheckFailedException']:
                if marker in msg:counts[marker]+=1
            match=re.search(r'Draft HTML encoding: (UTF-8|EUC-KR|MS949)',msg)
            if match:counts[match[1]]+=1
            if any(t in msg for t in ['Draft identity check:', 'Draft scan completed:', 'Draft writes completed:', 'Drafts reconciled:']):
                counts.update({k:int(n) for k,n in re.findall(r'\b(active|retained|damaged|recovered|scanned|unique|new|updated|deactivated|conflicts|changed|collected)=(\d{1,9})\b',msg)})
        if token==p.get('nextForwardToken'):break
        token=p['nextForwardToken']
    print('HIST signals',dict(counts))
