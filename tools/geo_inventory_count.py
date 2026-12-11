"""Verify an isolated multipart upload using the private GEO R2 endpoint."""

from hashlib import sha256
from uuid import uuid4
from geo_attach_inspection_archives import connect_storage
from geo_preview_release import PREFIX, put_large_object, read_body

_, _, s3, bucket = connect_storage("ap-northeast-2", "bcar-prod-cars", "bcar-prod-asset-references", "bcar-prod-asset-r2", for_writes=True)
key = f"{PREFIX}/probes/multipart-{uuid4()}"
data = (b"private GEO synthetic upload probe\n" * 600000)
try:
    put_large_object(s3, bucket, key, data, "text/html; charset=utf-8")
    stored = read_body(s3.get_object(Bucket=bucket, Key=key))
    assert len(stored) == len(data) and sha256(stored).digest() == sha256(data).digest()
    print(f"GEO multipart R2 upload and read-back verified ({len(data)} bytes).")
finally:
    s3.delete_object(Bucket=bucket, Key=key)
