"""Validate and stage an official CI image ZIP, without Docker load or deploy.

Run/artefact metadata must be retrieved by the caller from authenticated
GitHub API responses. This program does not authenticate the metadata itself.
The outer ZIP digest must come from that API, not from the archive.
"""
import argparse
import hashlib
import importlib.util
import json
import re
import shutil
import tempfile
import zipfile
from pathlib import Path

REPO = "Travelintrips/CST-CUSTOMER-PORTAL"
BRANCH = "dev-vps-srv1792369"
WORKFLOW = ".github/workflows/dev-vps-baseline.yml"
ARTIFACT = "customer-portal-dev-ci-image"
EXPECTED_FILES = {"dev-image.tar.gz", "image-provenance.json"}
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
MAX_ZIP = 1024 ** 3 + 65536

spec = importlib.util.spec_from_file_location(
    "verify_image", Path(__file__).with_name("verify-dev-ci-image.py"))
verify_image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify_image)


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def validate_metadata(run, artifacts, source_sha):
    require(isinstance(source_sha, str) and SHA.fullmatch(source_sha),
            "invalid expected SHA")
    require(isinstance(run, dict) and isinstance(artifacts, dict),
            "invalid metadata response")
    require(run.get("repository", {}).get("full_name") == REPO and
            run.get("head_repository", {}).get("full_name") == REPO,
            "wrong repository")
    require(run.get("path") == WORKFLOW and
            run.get("head_branch") == BRANCH and
            run.get("head_sha") == source_sha and
            run.get("event") in ("push", "workflow_dispatch"),
            "wrong official staging workflow or source")
    require(run.get("status") == "completed" and run.get("conclusion") == "success",
            "official staging CI not successful")
    run_id = run.get("id")
    require(type(run_id) is int and run_id > 0, "invalid run ID")
    candidates = artifacts.get("artifacts")
    require(isinstance(candidates, list) and
            artifacts.get("total_count") == len(candidates),
            "artifact listing incomplete")
    matches = [a for a in candidates if a.get("name") == ARTIFACT]
    require(len(matches) == 1, "official artifact missing or ambiguous")
    a = matches[0]
    require(a.get("expired") is False, "official artifact expired")
    require(type(a.get("id")) is int and a["id"] > 0, "invalid artifact ID")
    require(type(a.get("size_in_bytes")) is int and
            0 < a["size_in_bytes"] <= MAX_ZIP, "invalid artifact size")
    require(isinstance(a.get("digest"), str) and DIGEST.fullmatch(a["digest"]),
            "missing trusted artifact digest")
    association = a.get("workflow_run")
    require(isinstance(association, dict) and association.get("id") == run_id and
            association.get("head_sha") == source_sha,
            "artifact not bound to official run")
    return a


def stage(run, artifacts, source_sha, archive, output):
    a = validate_metadata(run, artifacts, source_sha)
    require(archive.is_file() and archive.stat().st_size == a["size_in_bytes"],
            "outer ZIP size mismatch")
    with archive.open("rb") as f:
        require("sha256:" + hashlib.file_digest(f, "sha256").hexdigest() == a["digest"],
                "outer ZIP digest mismatch")
    require(not output.exists() and not output.is_symlink(),
            "output already exists")
    # Never extract arbitrary archive paths. Copy only two exact regular entries
    # into a fresh private directory and publish after all verification passes.
    with tempfile.TemporaryDirectory(prefix=".dev-ci-image-", dir=output.parent) as temp:
        root = Path(temp) / "verified"
        root.mkdir(mode=0o700)
        with zipfile.ZipFile(archive) as z:
            entries = z.infolist()
            require(len(entries) == 2 and {i.filename for i in entries} == EXPECTED_FILES,
                    "unexpected ZIP member names")
            for i in entries:
                mode = (i.external_attr >> 16) & 0o170000
                require(not i.is_dir() and mode in (0, 0o100000),
                        "unexpected ZIP member type")
                limit = 16384 if i.filename.endswith(".json") else 1024 ** 3
                require(0 < i.file_size <= limit, "ZIP member size exceeds limit")
                with z.open(i) as src, (root / i.filename).open("xb") as dst:
                    shutil.copyfileobj(src, dst, length=1024 * 1024)
        result = verify_image.verify(root, source_sha, str(run["id"]), run["event"])
        root.rename(output)
    return {**result, "status": "PASS_OFFICIAL_ARTIFACT_STAGING",
            "artifactId": a["id"], "outerDigest": a["digest"]}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--run-json", required=True, type=Path)
    p.add_argument("--artifacts-json", required=True, type=Path)
    p.add_argument("--source-sha", required=True)
    p.add_argument("--zip", required=True, type=Path)
    p.add_argument("--output", required=True, type=Path)
    args = p.parse_args()
    try:
        print(json.dumps(stage(json.loads(args.run_json.read_text()),
                               json.loads(args.artifacts_json.read_text()),
                               args.source_sha, args.zip, args.output)))
    except (ValueError, OSError, KeyError, TypeError, AttributeError,
            zipfile.BadZipFile) as exc:
        print("Official DEV artifact staging refused: " + type(exc).__name__)
        raise SystemExit(1)
