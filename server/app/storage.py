"""Thin wrapper around S3-compatible object storage (DO Spaces / Cloudflare R2).

The bucket is also our "database": every session is a folder with a session.json,
and every clip has a small JSON file next to its session. No separate DB to run.

Bucket layout:
  sessions/<session_id>/session.json          metadata written by the uploader
  sessions/<session_id>/pieces/NNN.mp4        one full-quality video per game (pieces.py)
  between/<session_id>/NNN.mp4                the stretches between games (deleted after 30 days)
  sessions/<session_id>/original/game.mkv     older sessions: full-quality recordings
  sessions/<session_id>/original/webcam.mkv
  sessions/<session_id>/preview/game.mp4      older sessions: light browser preview (mixed audio)
  sessions/<session_id>/preview/webcam.mp4
  sessions/<session_id>/clips/<clip_id>.json  one file per finished clip
  clips/<clip_id>/<nice-name>.mp4             the clip video itself
  public/<clip_id>                            exists = anyone can open /c/<clip_id>
  sessions/<session_id>/analysis/<id>.json    analysis notebooks (owner + private flag), pictures in analysis/<id>/
"""
import json

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError


class Storage:
    def __init__(self, settings):
        self.bucket = settings.s3_bucket
        self.s3 = boto3.client(
            "s3",
            endpoint_url=settings.s3_endpoint,
            region_name=settings.s3_region,
            aws_access_key_id=settings.s3_key,
            aws_secret_access_key=settings.s3_secret,
            config=Config(signature_version="s3v4", retries={"max_attempts": 5, "mode": "standard"}),
        )

    def get_json(self, key):
        try:
            obj = self.s3.get_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                return None
            raise
        return json.loads(obj["Body"].read())

    def get_bytes(self, key):
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("NoSuchKey", "404"):
                return None
            raise

    def put_json(self, key, data):
        self.s3.put_object(
            Bucket=self.bucket, Key=key,
            Body=json.dumps(data, indent=2).encode(), ContentType="application/json",
        )

    def exists(self, key):
        try:
            self.s3.head_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in ("NoSuchKey", "404", "NotFound"):
                return False
            raise
        return True

    def list_keys(self, prefix):
        keys = []
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix):
            keys += [o["Key"] for o in page.get("Contents", [])]
        return keys

    def list_sizes(self, prefix):
        """{key: size in bytes} for every file under prefix."""
        sizes = {}
        for page in self.s3.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix):
            sizes.update({o["Key"]: o["Size"] for o in page.get("Contents", [])})
        return sizes

    def copy(self, src_key, dst_key, content_type):
        """Server-side copy inside the bucket (nothing is downloaded)."""
        self.s3.copy({"Bucket": self.bucket, "Key": src_key}, self.bucket, dst_key,
                     ExtraArgs={"ContentType": content_type, "MetadataDirective": "REPLACE"})

    def delete_keys(self, keys):
        keys = list(keys)
        for i in range(0, len(keys), 1000):  # the API takes at most 1000 per call
            batch = [{"Key": k} for k in keys[i:i + 1000]]
            resp = self.s3.delete_objects(Bucket=self.bucket, Delete={"Objects": batch, "Quiet": True})
            if resp.get("Errors"):
                raise RuntimeError(f"Couldn't delete {len(resp['Errors'])} file(s): {resp['Errors'][0].get('Message')}")

    def list_folders(self, prefix):
        """Names of the 'folders' directly under prefix, e.g. session ids under sessions/."""
        names = []
        for page in self.s3.get_paginator("list_objects_v2").paginate(
            Bucket=self.bucket, Prefix=prefix, Delimiter="/"
        ):
            names += [p["Prefix"][len(prefix):].rstrip("/") for p in page.get("CommonPrefixes", [])]
        return names

    def upload_file(self, path, key, content_type):
        self.s3.upload_file(str(path), self.bucket, key, ExtraArgs={"ContentType": content_type})

    def presign(self, key, seconds, download_name=None):
        """A temporary direct link to a private file. Browsers and ffmpeg read it straight
        from storage (with seeking), so big videos never pass through our small server."""
        params = {"Bucket": self.bucket, "Key": key}
        if download_name:
            params["ResponseContentDisposition"] = f'attachment; filename="{download_name}"'
        return self.s3.generate_presigned_url("get_object", Params=params, ExpiresIn=seconds)
