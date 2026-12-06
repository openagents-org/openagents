"""The bucket for packs and each jam's saved files (S3-compatible: DigitalOcean Spaces).

Only this server holds the bucket's key. A provider gets signed links, each for
one object and a short time, so a run can touch one jam's objects and nothing else.
"""
from typing import Optional

from app.config import config

_backend = None


class Bucket:
    def __init__(self):
        import boto3
        from botocore.config import Config
        self.bucket = config.JAM_SPACES_BUCKET
        self.s3 = boto3.client(
            "s3", endpoint_url=config.JAM_SPACES_ENDPOINT or None, region_name=config.JAM_SPACES_REGION or "us-east-1",
            aws_access_key_id=config.JAM_SPACES_KEY, aws_secret_access_key=config.JAM_SPACES_SECRET,
            config=Config(signature_version="s3v4", retries={"max_attempts": 3}),
        )

    def put(self, key: str, data: bytes, content_type: str = "application/gzip") -> None:
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType=content_type, ACL="private")

    def head(self, key: str) -> Optional[dict]:
        from botocore.exceptions import ClientError
        try:
            found = self.s3.head_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
                return None
            raise
        return {"bytes": int(found.get("ContentLength") or 0)}

    def open(self, key: str):
        """A readable stream of the object (for reading archive members without saving it)."""
        return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"]

    def delete(self, keys: list[str]) -> None:
        for start in range(0, len(keys), 500):
            chunk = keys[start:start + 500]
            if chunk:
                self.s3.delete_objects(Bucket=self.bucket, Delete={"Objects": [{"Key": k} for k in chunk], "Quiet": True})

    def delete_prefix(self, prefix: str) -> None:
        token = None
        while True:
            page = self.s3.list_objects_v2(Bucket=self.bucket, Prefix=prefix, **({"ContinuationToken": token} if token else {}))
            self.delete([item["Key"] for item in page.get("Contents", [])])
            token = page.get("NextContinuationToken")
            if not token:
                return

    def sign_get(self, key: str, seconds: int) -> str:
        return self.s3.generate_presigned_url("get_object", Params={"Bucket": self.bucket, "Key": key}, ExpiresIn=seconds)

    def sign_put(self, key: str, seconds: int) -> str:
        return self.s3.generate_presigned_url("put_object", Params={"Bucket": self.bucket, "Key": key}, ExpiresIn=seconds)


def configured() -> bool:
    return bool(config.JAM_SPACES_BUCKET and config.JAM_SPACES_KEY and config.JAM_SPACES_SECRET)


def bucket():
    global _backend
    if _backend is None:
        _backend = Bucket()
    return _backend


def pack_key(copy_id: str, version: int) -> str:
    return f"packs/{copy_id}/v{version}.tar.gz"


def workspace_key(copy_id: str, run_id: str) -> str:
    return f"workspaces/{copy_id}/{run_id}.tar.gz"


def copy_prefixes(copy_id: str) -> list[str]:
    return [f"packs/{copy_id}/", f"workspaces/{copy_id}/"]
