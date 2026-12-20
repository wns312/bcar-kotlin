"""Inspect the active protected release and its underlying records, with aggregate results only."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from html import unescape
import json, re, boto3
import geo_publish_public as g
from geo_disclosures import report_registration, checked_liens, vehicle_options
from geo_refresh_preview import read_pages
from geo_preview_release import retry_connection

region='ap-northeast-2'
cars='bcar-prod-cars'
_,_,client,bucket=g.connect_storage(region,cars,'bcar-prod-asset-references','bcar-prod-asset-r2',for_writes=False)
def read_only(model,**kwargs):
    if model.name not in ('GetObject','HeadObject'): raise RuntimeError('Only reads allowed')
client.meta.events.register('before-call.s3',read_only)
before=g.current_release(client,bucket,prefix=g.PREFIX)
ids=sorted(g.released_json(client,bucket,before,'_geo-listings.json',prefix=g.PREFIX))
assert ids and len(ids)==len(set(ids))
salt=g.id_key(client,bucket,read_only=True)
single,groups,revision,business,sellers=g.read_approvals(client,bucket)
profile=json.loads(g.BUSINESS_DEFAULTS.read_text())|business
missing=sum(not (profile.get(k) or '').strip() for k in ('name','address','phone','association','associationAddress','associationPhone','agent','card'))
print('AUDIT release',len(ids),'missing common fields',missing,'source groups',len(groups),'explicit withdrawals',len(single))
print('AUDIT routes',sum('cars/'+pid+'/index.html' in before.routes for pid in ids),sum('reports/'+pid+'/index.html' in before.routes for pid in ids))
assert before.pointer['approvalRevision']==revision and before.pointer['listingCount']==len(ids)
assert not missing and not set(single).intersection(ids)
assert all('cars/'+pid+'/index.html' in before.routes and 'reports/'+pid+'/index.html' in before.routes for pid in ids)
read=g.object_reader(client,bucket)
def body(path):
    prefix="geo-preview/inventory" if path.startswith("reports/") else g.PREFIX
    address=prefix+'/objects/'+before.routes[path]
    return retry_connection(lambda:read(address)).decode()
assert 'withdraw-listing' in body('admin/index.html') and '선택 매물 내리기' in body('admin.js')
print('AUDIT withdrawal UI, manifest, and routes OK')
def inspect(pid):
    detail=body('cars/'+pid+'/index.html')
    c=Counter(sampled=1)
    values={k:unescape(v).strip() for k,v in re.findall(r'<dt>([^<>]+)</dt><dd>([^<>]*)</dd>',detail)}
    c['empty_options_notice']+='등록된 옵션 정보가 없습니다' in detail
    c['broker']+=values.get('매매유형')=='매매알선'
    c['direct']+=values.get('매매유형')=='직접매도'
    required=['매매유형','자동차등록번호','제시신고번호','압류','저당','매매종사원','사원증번호','소속 상사','상사 주소','상사 전화','매매사업조합','조합 주소','조합 전화']
    if values.get('매매유형')=='매매알선': required.append('판매상사')
    c['missing_other_labels']+=any(not values.get(k) for k in required)
    year=re.search(r'연식</dt><dd>([0-9]{4})년',detail)
    viewer=body('reports/'+pid+'/index.html')
    inner=re.search(r'srcdoc="([^"]+)"',viewer)
    if year and inner and values.get('자동차등록번호'):
        doc=unescape(inner[1]).encode('utf-8')
        match=report_registration(doc,values['자동차등록번호'])
        if match:
            c['compared']+=1
            c['year_mismatch']+=int(year[1])!=match['modelYear']
    return c
sample=[ids[i*len(ids)//36] for i in range(36)]
with ThreadPoolExecutor(8) as pool:
    result=sum(pool.map(inspect,sample),Counter())
    print('AUDIT sample',dict(result))
    assert result['compared']==36 and not any(result[k] for k in ('year_mismatch','missing_other_labels','empty_options_notice'))
lookup=set(ids)
now=datetime.now(timezone.utc)
def scan(n):
    db=boto3.Session(region_name=region).resource('dynamodb')
    counts=Counter()
    for car in read_pages(db.Table(cars).scan,Segment=n,TotalSegments=5,ConsistentRead=True,
        FilterExpression='isActive = :yes AND attribute_exists(#d)', ExpressionAttributeValues={':yes':True},
        ProjectionExpression='carNumber,detailPageNum,#d',ExpressionAttributeNames={'#d':'detail'}):
        if not car.get('detailPageNum'): continue
        pid=g.public_listing_id(car,salt)
        if pid not in lookup: continue
        d=car['detail']
        counts['active']+=1
        trade=g.trade_details(d,profile['name']).get('trade')
        counts['broker']+=trade=='매매알선'
        counts['direct']+=trade=='직접매도'
        counts['no_presentation']+=not (d.get('presentationNumber') or '').strip()
        counts['unchecked_liens']+=not checked_liens(d,now)
        seller=sellers.get(pid,{})
        override=seller.get('fields',{}).get('options') if seller.get('source')==g.listing_source(car) else None
        counts['seller_options']+=bool(override)
        counts['source_options_or_seller']+=bool(vehicle_options(d,override))
        counts['potential_consent_fields']+=any(re.search('consent|mandate|delegat|advertis|authority|ownerAgreement',k,re.I) for k in d)
    return counts
with ThreadPoolExecutor(5) as pool:
    result=sum(pool.map(scan,range(5)),Counter())
    print('AUDIT stored',dict(result))
    assert result['source_options_or_seller']==result['active'] and not result['no_presentation'] and not result['unchecked_liens']
after=g.current_release(client,bucket,prefix=g.PREFIX)
print('AUDIT stable',before.etag==after.etag,revision==g.read_approvals(client,bucket)[2],datetime.now(timezone.utc).isoformat())
assert revision==g.read_approvals(client,bucket)[2] and before.etag==after.etag
