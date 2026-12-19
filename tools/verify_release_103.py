"""Verify the production release using read-only object retrieval. Only output counts."""

import re
import boto3
import geo_publish_public as pub
from geo_preview_release import PREFIX as PREVIEW

if boto3.client("sts").get_caller_identity()["Account"] != "313736530215":
    raise RuntimeError("Wrong account")
_, _, client, bucket = pub.connect_storage(
    "ap-northeast-2",
    "bcar-prod-cars",
    "bcar-prod-asset-references",
    "bcar-prod-asset-r2",
)
release = pub.current_release(client, bucket, prefix=pub.PREFIX)
ids = set(
    pub.released_json(client, bucket, release, "_geo-listings.json", prefix=pub.PREFIX)
)
routes = release.routes
viewers = {
    p.split("/")[1]
    for p in routes
    if re.fullmatch(r"reports/v[a-f0-9]{21}/index.html", p)
}
cars = {
    p.split("/")[1] for p in routes if re.fullmatch(r"cars/v[a-f0-9]{21}/index.html", p)
}
print("RECOVERY public counts", len(ids), len(cars), len(viewers))
assert ids and ids == cars == viewers


def get(key, prefix=pub.PREFIX):
    return pub.read_body(
        client.get_object(Bucket=bucket, Key=f"{prefix}/objects/{routes[key]}")
    ).decode()


assert 'id="edit-business"' in get("admin/index.html")
assert "사업자등록번호" in get("index.html")
for public_id in sorted(ids)[:: max(1, len(ids) // 5)][:5]:
    body = get(f"cars/{public_id}/index.html")
    assert "매매유형" in body and "사원증번호" in body and "제시신고번호" in body
    assert "매매알선" not in body or "판매상사" in body
    assert f"/reports/{public_id}/" in body
    assert len(get(f"reports/{public_id}/index.html", PREVIEW)) > 100
print("RECOVERY seller + business + admin + viewer samples passed")
