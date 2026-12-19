"""Read-only reconciliation against published IDs. Only aggregate counts are logged."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import boto3

import geo_publish_public as geo
from geo_disclosures import checked_liens, vehicle_options
from geo_refresh_preview import public_listing_id, read_pages

region = "ap-northeast-2"
cars = "bcar-prod-cars"
refs = "bcar-prod-asset-references"
_, _, client, bucket = geo.connect_storage(region, cars, refs, "bcar-prod-asset-r2", for_writes=False)
release = geo.current_release(client, bucket, prefix=geo.PREFIX)
published = set(geo.released_json(client, bucket, release, "_geo-listings.json", prefix=geo.PREFIX))
salt = geo.id_key(client, bucket, read_only=True)
_, _, revision, _, sellers = geo.read_approvals(client, bucket)
now = datetime.now(timezone.utc)


def check(segment):
    db = boto3.Session(region_name=region).resource("dynamodb")
    all_active, live = Counter(), Counter()
    rows = read_pages(
        db.Table(cars).scan, Segment=segment, TotalSegments=7, ConsistentRead=True,
        ProjectionExpression="carNumber,detailPageNum,#d.sourceKey,#d.presentationNumber,#d.disclosureCheckedAt,#d.#opts,#d.hasSeizure,#d.hasMortgage",
        ExpressionAttributeNames={"#d": "detail", "#opts": "options"},
        FilterExpression="isActive = :t", ExpressionAttributeValues={":t": True},
    )
    for vehicle in rows:
        detail = vehicle.get("detail") or {}
        pid = public_listing_id(vehicle, salt)
        seller = sellers.get(pid, {})
        override = seller.get("fields", {}).get("options") if seller.get("source") == geo.listing_source(vehicle) else None
        if not (detail.get("presentationNumber") or "").strip():
            reason = "no_presentation"
        elif not detail.get("disclosureCheckedAt"):
            reason = "refresh_unconfirmed"
        elif not checked_liens(detail, now):
            reason = "liens"
        elif not vehicle_options(detail, override):
            reason = "no_options"
        else:
            reason = "fields_ready"
        all_active[reason] += 1
        if pid in published:
            live[reason] += 1
    return all_active, live


with ThreadPoolExecutor(max_workers=4) as pool:
    measures = list(pool.map(check, range(7)))
end = geo.current_release(client, bucket, prefix=geo.PREFIX)
if end.etag != release.etag or geo.read_approvals(client, bucket)[2] != revision:
    raise RuntimeError("Release changed while checking totals")
active, current = (sum(group, Counter()) for group in zip(*measures))
print("INVENTORY active", active.total(), dict(active))
print("INVENTORY published", len(published), dict(current), "inactive", len(published)-current.total())
