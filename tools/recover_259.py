"""Single-use bounded recovery based on diagnostic run 50454523260."""
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from missing_counts import phase, stamp
from recovery_103 import tb, d, snapshot, valid
import boto3

# (mirror, assignment, upload, has presentation number), after 3 prior holds.
EXPECTED = {
    (True, "-", "-", True): 185,
    (False, "-", "-", True): 47,
    (True, "-", "prior", True): 8,
    (False, "-", "prior", True): 5,
    (True, "-", "-", False): 1,
    (True, "old", "old", True): 12,
    (True, "old", "-", True): 1,
}
EXCLUDED = {(5,"gojunyong"),(46,"no1-kcar"),(56,"hangisa")}

def held(part,site,car):
    window = 'before' if part == 46 else 'none'
    return ((part,site) in EXCLUDED and d.profile(part,site,car)[6]=='legacy'
            and all(d.window(car.get(k))==window for k in ('assignedAt','uploadedAt')))

def select(rows):
    targets=[]
    profiles=Counter()
    holds=Counter()
    for part,site,car in rows:
        if held(part,site,car):
            holds[part,site]+=1
            continue
        if (d.exclusion(car)!='eligible' or d.status(car)!='both_missing'
                or car.get('paid') or any(k in car["detail"] for k in tb.FIELDS)):
            raise RuntimeError("Unexpected profile")
        profiles[d.profile(part,site,car)[6]=='mirror',phase(stamp(car.get('assignedAt'))),
                 phase(stamp(car.get('uploadedAt'))),bool(car['detail'].get('presentationNumber'))]+=1
        targets.append((site,car))
    print('CHECK scope',len(targets),'held',sum(holds.values()),'profiles_match',profiles==EXPECTED)
    if (holds!=Counter(EXCLUDED) or profiles!=EXPECTED or len(targets)!=259
            or len({c['carNumber'] for _,c in targets})!=259):
        raise RuntimeError("Cohort changed, no requests sent")
    return targets

def strict_parse(data,car):
    result=tb.parse(data,car)
    if not isinstance(result,dict) or car['detail'].get('presentationNumber'):
        return result
    # No stored presentation number. Require an unchanged blank in the source,
    # plus the same vehicle details and matching registration or photos.
    try:
        html=data.decode('utf-8')
    except UnicodeDecodeError:
        html=data.decode('cp949',errors='replace')
    doc=tb.BeautifulSoup(html,'lxml')
    top=doc.select_one('#detail_box .carContTop')
    fields=defaultdict(list)
    for label in top.select('li span.tit'):
        value=label.parent.select_one('span.txt')
        if value is not None:
            fields[tb.compact(label.get_text())].append(value.get_text(strip=True))
    detail=car['detail']
    reg=detail.get('registerNumber','')
    registration=len(reg)>=5 and fields['등록번호']==[reg]
    photos={e.get('src','').strip() for e in doc.select('#detail_box a img[src]')}
    matching=len({v for v in detail.get('images',[]) if v and 'nophoto' not in v} & photos)
    year=[v.replace('년','').replace('월','').replace(' ','-') for v in fields['연식']]
    ok=(fields['제시번호']==[''] and year==[detail.get('modelYear')] and
        (registration or matching>=2))
    print("CHECK blank presentation", "matched" if ok else "held",
          "same_blank",fields['제시번호']==[''],"same_year",year==[detail.get('modelYear')],
          "registration",registration,"photos",matching>=2)
    return result if ok else "identity_unconfirmed"

def followup(rows):
    from trade_check_source import classify
    targets=[]
    holds=Counter()
    for part,site,car in rows:
        if held(part,site,car):
            holds[part,site]+=1
            continue
        key=(d.profile(part,site,car)[6]=='mirror',phase(stamp(car.get('assignedAt'))),
             phase(stamp(car.get('uploadedAt'))),bool(car['detail'].get('presentationNumber')))
        if (d.exclusion(car)!='eligible' or d.status(car)!='both_missing'
                or key not in EXPECTED or car.get('paid') or not key[-1]
                or any(k in car["detail"] for k in tb.FIELDS)):
            raise RuntimeError("Unexpected profile")
        origin=car['detail'].get('sourceKey','')
        print("CHECK candidate",part,site,"origin",origin if origin in {'carmodoo:'+s for s in tb.SITES} else 'legacy')
        targets.append((site,car))
    if holds!=Counter(EXCLUDED) or {(part,site) for part,site,car in rows if not held(part,site,car)}!={(19,'eutteum'), (35,'pocari'), (48,'jym')} or len(targets)!=3:
        raise RuntimeError("Unexpected residuals")
    return targets

def retry_parse(data,car):
    from trade_check_source import classify
    result=strict_parse(data,car)
    if result in ('no_detail','no_detail_small'):
        label=classify(data,car)
        import html, re
        from urllib.parse import unquote
        try: page=data.decode('utf-8')
        except UnicodeDecodeError: page=data.decode('cp949',errors='replace')
        page=unquote(html.unescape(page))
        text=tb.compact(page).lower()
        tags=['carlist','carview','index.html','history.back','location.replace','location.href','alert','로그인','관리자','권한','해당','광고','종료','등록','이전','이동','대기','준비','마감','마친','매물','차량','계약','출고','완료','보류','판매','삭제','중지','중단','확인','문의','정상','이미','아닙니다','찾을수','유효','이용','차단','제한','오류','수정','진행','없','비공개','만료','내려','일시','사용','매매','매각','사이트','접속','재고','취소','거래','제외','보실수','보관']
        print('CHECK response',label,'size',len(data),'signals',[tag for tag in tags if tag in text])
        return label
    return result

def main():
    if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
        raise RuntimeError("Account")
    targets=followup(snapshot())
    db=boto3.resource('dynamodb',region_name=tb.REGION)
    cars=db.Table(tb.CARS)
    if tb.stopped(cars): raise RuntimeError("Stopped")
    groups=defaultdict(list)
    for site,prior in targets:
        current=cars.get_item(Key={"carNumber":prior["carNumber"]},ConsistentRead=True).get("Item",{})
        if not valid(current,prior): raise RuntimeError("Vehicle changed")
        groups[site].append(current)
    print('CHECK bounded batch',tb.check_size(groups),{s:len(v) for s,v in groups.items()})
    dbs={s:boto3.Session(region_name=tb.REGION).resource('dynamodb') for s in groups}
    pace=tb.SharedPacing()
    def worker(site):
        try:
            return tb.run(site,groups[site],dbs[site],'pilot',pace,parser=retry_parse)
        except Exception:
            pace.halt.set()
            raise
    with ThreadPoolExecutor(max_workers=7) as pool:
        outcomes=dict(zip(groups,pool.map(worker,groups)))
    totals=sum((c for c,_,_ in outcomes.values()),Counter())
    saved=totals['saved_broker']+totals['saved_direct']
    print("CHECK saved and read back",saved,dict(totals))
    for site,(_,retry,hold) in outcomes.items():
        if retry: print('CHECK followup',site,hold)
    remaining=snapshot()
    print('CHECK remaining',len(remaining),'previous holds',sum(held(*r) for r in remaining))
    if any(retry for _,retry,_ in outcomes.values()) or saved+totals["redirect_only"]!=3 or sum(held(*r) for r in remaining)!=3:
        raise RuntimeError("Review residuals")

if __name__=='__main__': main()
