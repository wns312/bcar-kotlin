"""Compare the existing approval set to the latest review snapshot without publishing or granting approvals."""
from collections import Counter

from datetime import datetime, timezone
import json
import hashlib
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import geo_publish_public as geo
from geo_preview_release import retry_connection

region = "ap-northeast-2"
cars = "bcar-prod-cars"
refs = "bcar-prod-asset-references"
table, _, client, bucket = geo.connect_storage(region, cars, refs, "bcar-prod-asset-r2", for_writes=False)
# Keep all object requests read-only, including in helpers.
def guard(model, **kwargs):
    if model.name not in ("GetObject", "HeadObject"):
        raise RuntimeError("Inventory check permits reads only")
client.meta.events.register("before-call.s3", guard)
reader = geo.object_reader(client,bucket)
def read(k):
    return retry_connection(lambda: reader(k))

current = geo.current_release(client,bucket,prefix=geo.PREFIX)
live = set(geo.released_json(client,bucket,current,"_geo-listings.json",prefix=geo.PREFIX))
single, groups, revision, business, sellers = geo.read_approvals(client,bucket)
approved = geo.approved_group_members(groups,read)
preview = geo.current_release(client,bucket)
candidates = geo.approved_group_members({k:v["revision"] for k,v in preview.pointer["approvalReview"].items()},read)
cache = geo.released_json(client,bucket,preview,geo.REPORT_CACHE)
salt = geo.id_key(client,bucket,read_only=True)
active = sum(p["Count"] for p in table.meta.client.get_paginator("scan").paginate(
    TableName=cars, Select="COUNT", ConsistentRead=True, FilterExpression="isActive = :on",
    ExpressionAttributeValues={":on": True}))
inventory = geo.scan_live_inventory(cars,refs,region)
vehicles,pointers,photos,reports = inventory
print("TOTALS",datetime.now(timezone.utc).isoformat(), active,len(vehicles),len(live))
print("SNAPSHOTS",sum(map(len,approved.values())),sum(map(len,candidates.values())))
# For each car keep the current approved photos if possible, otherwise
# model a review of the authentic currently available photo set in memory.
recovery_start=int(datetime.fromisoformat("2026-12-19T16:28:43+00:00").timestamp()*1000)
recovery_end=int(datetime.fromisoformat("2026-12-19T19:53:19+00:00").timestamp()*1000)
recovered=set()
recovered_slots=0
selected = {}
permitted, reviewable, matched_ids = set(),set(),set()
stage = {}
for key, car in vehicles.items():
    source = geo.listing_source(car)
    pid = geo.public_listing_id(car,salt)
    matched_ids.add(pid)
    prior = single.get(pid, approved.get(source,{}).get(pid))
    fresh = candidates.get(source,{}).get(pid)
    matched = geo.matching_photos(car,pointers.get(key),photos.get(key,()))
    if matched and recovery_start <= pointers.get(key,{}).get('observedAtMs',0) <= recovery_end:
        recovered.add(pid)
        recovered_slots+=len(matched)
    def can_use(row):
        if not row or row.get("source",source)!=source:
            return False
        hashes = set(row["photos"])
        return geo.listing_for(car,[(n,x) for n,x in matched if x["sha256"] in hashes],salt) is not None
    if can_use(fresh):
        reviewable.add(pid)
        selected[pid]=fresh
    if can_use(prior):
        permitted.add(pid)
        selected[pid]=prior
    elif pid not in reviewable:
        stage[pid]="not_in_review_or_no_current_photos"
    else:
        stage[pid]="changed_photos_or_source" if prior else "no_approval"
print("CURRENT PHOTO MATCH",len(permitted),len(reviewable),len(reviewable-permitted),len(selected))
print("LIVE OUTSIDE ACTIVE",len(live-matched_ids))
print("FIRST STEP",dict(Counter(stage.values())))
proof = set(Path(os.environ["AUDIT_EVIDENCE"]).read_text().splitlines())
verified={geo.public_listing_id(car,salt) for car in vehicles.values() if car.get('detail',{}).get("sourceOptionsEmpty") is True and car["detail"].get("options")==[]}
print("PHOTO_RECHECK recovered",len(recovered),"photo slots",recovered_slots,"approved",len(recovered & permitted),"reviewable",len(recovered & reviewable),"verified in storage",len(verified))
for key,car in vehicles.items():
    d=car["detail"]
    if d.get("options")!=[] or not d.get("presentationNumber") or not d.get("disclosureCheckedAt"):
        continue
    identity="\0".join([car["detailPageNum"],car["carNumber"],d["presentationNumber"],d["disclosureCheckedAt"]])
    if hashlib.sha256(identity.encode()).hexdigest() in proof:
        d["sourceOptionsEmpty"]=True
        verified.add(geo.public_listing_id(car,salt))
print("AUDIT_SNAPSHOT", len(proof),len(verified),len(verified & permitted),len(verified & live))
reasons = {}
with TemporaryDirectory(prefix="bcar-capacity-") as work:
    root=Path(work)
    assets=root/"assets"
    assets.mkdir(mode=0o700)
    catalog=geo.prepare_catalog(inventory,selected,read,assets,salt,preview=preview,cached=cache,
                                sellers=sellers,business=business,reasons=reasons)
    src=root/"catalog.json"
    src.write_bytes(geo.json_bytes(catalog))
    out=root/"site"
    args=f'--public-r2 "{src}" "{assets}" "{out}"'
    subprocess.run(["./gradlew","--no-daemon",":geo-publisher:run",f"--args={args}"],check=True)
    eligible=set(json.loads((out/"_geo-listings.json").read_bytes()))
    reused=set(catalog["reusedInspectionViews"])
    viewers=reused|{p.parent.name for p in (out/"reports").glob("*/index.html")}
    assert eligible==viewers and eligible<=set(selected)
    assert all("reports/"+pid+"/index.html" in preview.routes for pid in reused)
    if geo.read_approvals(client,bucket)[2]!=revision:
        raise RuntimeError("Approval set changed")
    now=geo.current_release(client,bucket,prefix=geo.PREFIX)
    final=set(geo.released_json(client,bucket,now,"_geo-listings.json",prefix=geo.PREFIX))
    allowed={row["publicId"] for row in catalog["listings"] if row.get("sourceOptionsEmpty") is True} & eligible
    assert allowed<=verified and all("원본 매물에 선택 표시된 옵션이 없습니다." in (out/"cars"/pid/"index.html").read_text() for pid in allowed)
    print("AUDIT_ADDITIONAL",len(allowed),"already approved",len(allowed&permitted),"already live",len(allowed&live),"review only",len(allowed-permitted))
    print("AUDIT_PRIOR",len(eligible-allowed),len((eligible-allowed)&permitted))
    print("AUDIT_REMAINDER",dict(Counter(reasons.get(p,stage.get(p)) if p in selected else stage[p] for p in verified-allowed)))
    newer=geo.current_release(client,bucket)
    print("CAPACITY snapshot stable",preview.pointer["approvalReview"]==newer.pointer["approvalReview"],"as of",datetime.now(timezone.utc).isoformat())
    print("CAPACITY qualified",len(eligible),"approved",len(eligible & permitted),"review",len(eligible-permitted),"public",len(final),"retained",len(final & eligible),"held",len(final-eligible),"new",len(eligible-final),"delta",len(eligible)-len(final))
    print("CAPACITY current approvals newly eligible",len((eligible & permitted)-final),"current public requiring review",len((eligible & final)-permitted))
    print("CAPACITY public held",dict(Counter((reasons.get(p) if p in selected else stage.get(p,"inactive")) for p in final-eligible)))
    print("CAPACITY all held",dict(Counter((reasons.get(p) if p in selected else stage.get(p,"inactive")) for p in matched_ids-eligible)))
    def count(group,title):
        print("CAPACITY",title,len(group),"approved",len(group & permitted),"review",len(group-permitted),"public",len(group & final),"not live",len(group-final))
    count(eligible-recovered-allowed,"other")
    count((eligible & recovered)-allowed,"only recovered")
    count(allowed-recovered,"only empty")
    count(allowed & recovered,"both")
    count(eligible & recovered,"recovered eligible")
    count(allowed,"confirmed empty eligible")
    print("PHOTO_HOLD",dict(Counter((reasons.get(p) if p in selected else stage.get(p,"inactive")) for p in recovered-eligible)))
    print("CAPACITY empty checked but held",len(verified-allowed),"outside review",len(verified-set(selected)))
    assert len(eligible)==len(eligible-recovered-allowed)+len((eligible & recovered)-allowed)+len(allowed-recovered)+len(allowed & recovered)
    assert len(matched_ids)==len(vehicles)
    print("FINAL LIVE",len(final),"ID drift",len(final^live))
    print("ELIGIBLE",len(eligible),"existing approvals",len(eligible&permitted),"additional review",len(eligible-permitted),
          "currently public",len(live&eligible),"not public",len(eligible-live),"current review only",len(eligible&reviewable))
    print("REVIEWABLE OUTSIDE CURRENT",dict(Counter(stage[p] for p in eligible-permitted)))
    print("CHECK",dict(Counter(reasons[p] for p in selected.keys()-eligible)))
    print("NOT LIVE",dict(Counter(reasons[p] if p in selected else stage[p] for p in matched_ids-live)))
    print("LIVE",dict(Counter(reasons[p] if p in selected else stage[p] for p in matched_ids&live)))
    print("NO PRESENTATION",sum(not (l.get("presentationNumber") or "").strip() for l in catalog["listings"] if l["publicId"] in eligible))
