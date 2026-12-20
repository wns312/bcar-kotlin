"""One-time, conditional mode switch. Preserve all individual and seller decisions."""
from datetime import datetime, timezone
import hashlib, json, os
from geo_publish_public import APPROVALS, POINTER, read_approvals
from geo_attach_inspection_archives import connect_storage
from geo_preview_release import read_body, json_bytes
_,_,s3,bucket=connect_storage('ap-northeast-2','bcar-prod-cars','bcar-prod-asset-references','bcar-prod-asset-r2',for_writes=True)
def read(key):
    r=s3.get_object(Bucket=bucket,Key=key)
    return json.loads(read_body(r)),r['ETag']
def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()
applied=False
def guard(model,params,**kwargs):
    global applied
    if model.name=='GetObject' and params.get('Key') in (APPROVALS,POINTER): return
    if model.name!='PutObject' or applied or params.get('Key')!=APPROVALS or params.get('Bucket')!=bucket or params.get('IfMatch')!=prior_tag:
        raise RuntimeError('Unexpected storage operation')
    applied=True
s3.meta.events.register_first('before-parameter-build.s3',guard)
prior,prior_tag=read(APPROVALS)
assert prior.get('version')==1 and prior.get('publicationMode','snapshot')=='snapshot'
assert sha(prior_tag.strip('"'))==os.environ['PREVIOUS']
preview,_=read(POINTER)
groups={k:v['revision'] for k,v in preview['approvalReview'].items()}
assert groups and sha(json.dumps(groups,sort_keys=True))==os.environ['REVIEW']
assert datetime.now(timezone.utc)<datetime.fromisoformat('2026-12-20T08:30:00+00:00')
next_manifest=dict(prior,publicationMode='eligible',updatedAt=int(datetime.now(timezone.utc).timestamp()*1000),
                   updatedBy='workflow:'+os.environ['GITHUB_ACTOR']+':'+os.environ['GITHUB_RUN_ID'])
print('AUDIT candidate snapshot unchanged, mode only, keeping',len(prior['listings']),'individual decisions')
s3.put_object(Bucket=bucket,Key=APPROVALS,Body=json_bytes(next_manifest),ContentType='application/json',CacheControl='no-store',IfMatch=prior_tag)
saved,tag=read(APPROVALS)
assert saved==next_manifest
exclusions,eligible,version,_,_=read_approvals(s3,bucket)
assert version==tag.strip('"') and eligible==groups
assert set(exclusions)=={k for k,v in prior['listings'].items() if not v['photos']}
print('AUDIT active',saved['publicationMode'],'sources',len(groups),'direct exclusions',len(exclusions))
