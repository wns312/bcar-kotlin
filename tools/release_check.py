import boto3
from pathlib import Path
import tempfile
from collections import Counter
import geo_publish_public as pub
from geo_preview_release import ID_KEY
from geo_refresh_preview import active_vehicles

region = "ap-northeast-2"
ct, rt = "bcar-prod-cars", "bcar-prod-asset-references"
if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
    raise RuntimeError("Wrong account")
cars, _, client, bucket = pub.connect_storage(region, ct, rt, "bcar-prod-asset-r2")
approvals, groups, revision, business, sellers = pub.read_approvals(client, bucket)
read = pub.object_reader(client, bucket)
members = pub.approved_group_members(groups, read)
previous = pub.current_release(client, bucket, prefix=pub.PREFIX)
ids = pub.released_json(client, bucket, previous, "_geo-listings.json", prefix=pub.PREFIX)
print("PRECHECK previous",len(ids),"groups",len(groups),"individual",len(approvals))
stats=Counter()
for car in active_vehicles(cars, []):
    stats['active_with_detail']+=1
    d=car['detail']
    if not d.get('tradeType') or not d.get('sellingDealer'):
        stats['missing']+=1
print('PRECHECK active',dict(stats))
inventory = pub.scan_live_inventory(ct,rt,region)
preview = pub.current_release(client,bucket)
cache = pub.released_json(client,bucket,preview,pub.REPORT_CACHE)
salt = pub.read_body(client.get_object(Bucket=bucket, Key=ID_KEY))
assert len(salt)==32
with tempfile.TemporaryDirectory() as directory:
    catalog=pub.prepare_catalog(inventory,approvals,read,Path(directory),salt,members,preview=preview,cached=cache,sellers=sellers,business=business)
    eligible=catalog['listings']
    assert all(r['seller']['trade'] and r['inspectionArchive']['snapshot'] for r in eligible)
    print("PRECHECK eligible",len(eligible),"zip_cached",len(catalog['reusedInspectionViews']))
    if not eligible:
        raise RuntimeError("No verified candidates")
