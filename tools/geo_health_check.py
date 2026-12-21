"""Compare active and prior listing keys, disclosing only aggregate diagnostics."""
import re, unicodedata, boto3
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
        ProjectionExpression='carNumber,detailPageNum,isActive,title,seller,price,#d.modelYear',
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
for row in active:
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
    old_keys=[old['carNumber'] for old in matches]
    counts['equal_no_space']+=any(''.join(key.split())==''.join(v.split()) for v in old_keys)
    counts['equal_plain']+=any(plain(key)==plain(v) for v in old_keys)
    counts['old_key_in_new']+=any(v in key for v in old_keys)
    counts['new_key_in_old']+=any(key in v for v in old_keys)
    counts['same_digits']+=any(re.sub(r'\D','',key)==re.sub(r'\D','',v) for v in old_keys)
    counts['same_last_four']+=any(key[-4:]==v[-4:] for v in old_keys)
print("COUNTS",dict(counts))
for state in ['active','inactive']:
    print('SHAPES',state,shapes[state].most_common(10))
    print('ID_LENGTHS',state,lengths[state].most_common(6))
