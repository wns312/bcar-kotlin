"""Compare active and prior listing keys, disclosing only aggregate diagnostics."""
import base64, re, subprocess, unicodedata, boto3
from collections import defaultdict,Counter
from geo_refresh_preview import read_pages, SOURCE_ID
region='ap-northeast-2'
db=boto3.resource('dynamodb',region_name=region)
def only_read(model,**kwargs):
    if model.name!='Scan': raise RuntimeError("Read only")
db.meta.client.meta.events.register('before-call.dynamodb',only_read)
active=[]
prior=defaultdict(list)
counts=Counter()
lengths=defaultdict(Counter)
shapes=defaultdict(Counter)
def shape(value):
    out=''
    for ch in value:
        if ch.isdecimal():out+='D'
        elif '가'<=ch<='힣':out+='K'
        elif ch.isspace():out+='S'
        elif ch in '*#●○◎•Xx':out+='M'
        elif ch in '-_':out+='H'
        elif ch=='\ufffd':out+='R'
        elif ch.isascii() and ch.isalpha():out+='A'
        else:out+='P'
    return out[:22]
for row in read_pages(db.Table('bcar-prod-cars').scan,ConsistentRead=True,
        ProjectionExpression='carNumber,detailPageNum,isActive,title,seller,agency,price,uploadStatus,#d.modelYear',
        ExpressionAttributeNames={'#d':'detail'}):
    key=row.get('carNumber','_')
    if key.startswith('_'):continue
    state='active' if row.get('isActive') is True else 'inactive'
    counts[state]+=1
    counts[state+'_with_detail']+='detail' in row
    sid=row.get('detailPageNum') or ''
    lengths[state][len(sid)]+=1
    shapes[state][shape(key)]+=1
    if state=='active':active.append(row)
    else:prior[sid].append(row)
def plain(s):return re.sub('[^0-9가-힣]','',unicodedata.normalize("NFKC",s))
# Reproduce the deployed JVM decoder in a local pipe. Only counts leave the runner.
values = {old.get(k) for row in active for old in prior.get(row.get("detailPageNum"),[])
          for k in ("carNumber","title","seller","agency") if old.get(k)}
encoded = b"".join(base64.b64encode(s.encode()) + b"\n" for s in values)
decoded = subprocess.run(["java","tools/CheckEncoding.java"], input=encoded, stdout=subprocess.PIPE,
                         check=True).stdout.splitlines()
converted = dict(zip(values,(base64.b64decode(v).decode() for v in decoded),strict=True))
for row in active:
    counts["replacement"]+="\ufffd" in row["carNumber"]
    sid=row.get('detailPageNum') or ''
    matches=prior.get(sid,[])
    if not matches:continue
    counts['same_listing_id']+=1
    counts['same_listing_id_unique']+=len(matches)==1
    counts['same_title']+=any(old.get('title')==row.get('title') and row.get('title') for old in matches)
    counts['same_seller']+=any(old.get('seller')==row.get('seller') and row.get('seller') for old in matches)
    counts['same_price']+=any(old.get('price')==row.get('price') for old in matches)
    counts['old_has_detail']+=any('detail' in old for old in matches)
    key=row['carNumber']
    simulated=[old for old in matches if converted[old["carNumber"]]==key and "\ufffd" not in old["carNumber"]]
    counts["utf8_as_euckr_matches"]+=bool(simulated)
    counts["utf8_as_euckr_unique"]+=len(simulated)==1
    counts["utf8_as_euckr_has_detail"]+=any("detail" in old for old in simulated)
    counts["utf8_as_euckr_title_too"]+=any(converted.get(old.get("title"))==row.get("title") and bool(row.get("title")) for old in simulated)
    safe=[o for o in simulated if all(converted.get(o.get(k))==row.get(k) for k in ("title","agency","seller"))]
    counts['identity_with_seller_and_agency']+=len(safe)==1
    if len(safe)==1:
        counts['identity_detail']+="detail" in safe[0]
        counts['identity_needs_removal']+=safe[0].get('uploadStatus')=='NEEDS_REMOVAL'
    old_keys=[old['carNumber'] for old in matches]
    counts['equal_no_space']+=any(''.join(key.split())==''.join(v.split()) for v in old_keys)
    counts['equal_plain']+=any(plain(key)==plain(v) for v in old_keys)
    counts['old_key_in_new']+=any(v in key for v in old_keys)
    counts['new_key_in_old']+=any(key in v for v in old_keys)
    counts['same_digits']+=any(re.sub(r'\D','',key)==re.sub(r'\D','',v) for v in old_keys)
    counts['same_last_four']+=any(key[-4:]==v[-4:] for v in old_keys)
print("HIST snapshot",dict(counts))
for state in ['active','inactive']:
    print('SHAPES',state,shapes[state].most_common(10))
    print('ID_LENGTHS',state,lengths[state].most_common(6))
