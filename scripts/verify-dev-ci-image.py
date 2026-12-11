"""Verify a CI-built DEV image archive without loading or running it."""
import argparse
import hashlib
import json
import re
import tarfile
from pathlib import Path, PurePosixPath

REPO = "Travelintrips/CST-CUSTOMER-PORTAL"
SHA = re.compile(r"^[0-9a-f]{40}$")
DIGEST = re.compile(r"^[0-9a-f]{64}$")
IMAGE_ID = re.compile(r"^sha256:[0-9a-f]{64}$")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def safe_name(name):
    return not PurePosixPath(name).is_absolute() and ".." not in PurePosixPath(name).parts


def read_json_member(tar, name):
    member = tar.getmember(name)
    require(member.isfile() and member.size <= 2 * 1024 * 1024,
            "unexpected image metadata member")
    with tar.extractfile(member) as f:
        return json.load(f)


def verify(directory, source_sha, run_id, event):
    require(SHA.fullmatch(source_sha) is not None, "invalid expected source SHA")
    require(str(run_id).isdigit(), "invalid expected workflow run")
    require(event in {"push", "pull_request", "workflow_dispatch"}, "invalid expected event")
    manifest_path = directory / "image-provenance.json"
    archive = directory / "dev-image.tar.gz"
    require(manifest_path.is_file() and manifest_path.stat().st_size <= 16384,
            "image provenance missing or oversized")
    require(archive.is_file() and 0 < archive.stat().st_size <= 1024**3,
            "image archive missing or oversized")
    data = json.loads(manifest_path.read_text())
    require(isinstance(data, dict), "invalid provenance object")
    tag = "cst-customer-portal-dev:ci-" + source_sha
    require(data.get("schema") == 1 and data.get("repository") == REPO,
            "unexpected provenance schema or repository")
    require(data.get("sourceSha") == source_sha and data.get("tag") == tag,
            "image source or tag mismatch")
    require(data.get("runId") == str(run_id) and data.get("event") == event,
            "workflow identity mismatch")
    require(data.get("platform") == "linux/amd64", "unexpected platform")
    require(IMAGE_ID.fullmatch(str(data.get("daemonImageId", ""))) is not None,
            "invalid daemon image ID")
    require(IMAGE_ID.fullmatch(str(data.get("configDigest", ""))) is not None,
            "invalid configuration digest")
    require(DIGEST.fullmatch(str(data.get("archiveSha256", ""))) is not None,
            "invalid archive digest")
    require(digest(archive) == data["archiveSha256"], "image archive digest mismatch")

    # Inspect Docker save metadata only; never extract layers or run the image.
    with tarfile.open(archive, "r:gz") as tar:
        members = tar.getmembers()
        names = [m.name for m in members]
        require(len(names) == len(set(names)) and all(safe_name(n) for n in names),
                "unsafe or duplicate archive path")
        require(all(m.isfile() or m.isdir() for m in members),
                "unexpected archive member type")
        saved = read_json_member(tar, "manifest.json")
        require(isinstance(saved, list) and len(saved) == 1,
                "expected exactly one image")
        entry = saved[0]
        require(isinstance(entry, dict), "invalid image manifest entry")
        require(entry.get("RepoTags") == [tag], "unexpected image tags")
        config_name = entry.get("Config")
        require(isinstance(config_name, str) and safe_name(config_name),
                "unsafe image configuration path")
        config = tar.getmember(config_name)
        require(config.isfile() and config.size <= 2 * 1024 * 1024,
                "unexpected image config size")
        with tar.extractfile(config) as f:
            raw = f.read()
        require("sha256:" + hashlib.sha256(raw).hexdigest() == data["configDigest"],
                "image configuration digest mismatch")
        obj = json.loads(raw)
        require(isinstance(obj, dict) and isinstance(obj.get("config"), dict),
                "invalid image configuration")
        labels = obj["config"].get("Labels")
        require(isinstance(labels, dict), "missing image labels")
        require(obj.get("os") == "linux" and obj.get("architecture") == "amd64",
                "image config platform mismatch")
        require(labels.get("org.opencontainers.image.revision") == source_sha,
            "image revision label mismatch")
        layers = entry.get("Layers")
        require(isinstance(layers, list) and layers and len(layers) == len(set(layers)),
                "invalid image layer list")
        require(all(isinstance(n, str) and safe_name(n) and tar.getmember(n).isfile()
                    for n in layers), "image layer missing")
    return {"status": "PASS_ARCHIVE_METADATA", "sourceSha": source_sha,
            "daemonImageId": data["daemonImageId"], "configDigest": data["configDigest"],
            "runId": str(run_id), "event": event}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", required=True, type=Path)
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--event", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.directory, args.source_sha, args.run_id, args.event)))
    except (ValueError, KeyError, TypeError, OSError, tarfile.TarError) as exc:
        # Failure categories only; do not dump archive contents.
        reason = str(exc) if type(exc) is ValueError and str(exc) in {
            "invalid expected source SHA", "invalid expected workflow run",
            "invalid expected event", "image provenance missing or oversized",
            "image archive missing or oversized", "invalid provenance object",
            "unexpected provenance schema or repository", "image source or tag mismatch",
            "workflow identity mismatch", "unexpected platform", "invalid daemon image ID",
            "invalid configuration digest", "invalid archive digest",
            "image archive digest mismatch", "unsafe or duplicate archive path",
            "unexpected archive member type", "unexpected image metadata member",
            "expected exactly one image", "invalid image manifest entry",
            "unexpected image tags", "unsafe image configuration path",
            "unexpected image config size", "image configuration digest mismatch",
            "invalid image configuration", "missing image labels",
            "image config platform mismatch", "image revision label mismatch",
            "invalid image layer list", "image layer missing"
        } else type(exc).__name__
        print("DEV image archive verification failed: " + reason)
        raise SystemExit(1)
