"""Check a loaded, single-platform image against its verified portable config.

The caller must already have verified the official archive and its origin.
This program does not load, tag or deploy images or authorize financial writes.
"""
import argparse
import hashlib
import json
import re
import subprocess
import tarfile
from pathlib import Path

FILES = (
    "server/index.mjs",
    "server/billing-operations.mjs",
    "server/marketplace-service.mjs",
    "server/dev-auto-invoice-status.mjs",
    "scripts/start-dev-vps.mjs",
)
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def portable_config(directory, sha):
    require(isinstance(sha, str) and SHA.fullmatch(sha), "invalid source SHA")
    tag = "cst-customer-portal-dev:ci-" + sha
    data = json.loads((directory / "image-provenance.json").read_text())
    require(data.get("sourceSha") == sha and data.get("tag") == tag,
            "wrong provenance")
    with tarfile.open(directory / "dev-image.tar.gz", "r:gz") as tar:
        saved = json.load(tar.extractfile("manifest.json"))
        require(len(saved) == 1 and saved[0].get("RepoTags") == [tag],
                "wrong image tag")
        member = tar.getmember(saved[0]["Config"])
        require(member.isfile() and 0 < member.size <= 2 * 1024 * 1024,
                "wrong config member")
        raw = tar.extractfile(member).read()
    require("sha256:" + hashlib.sha256(raw).hexdigest() == data.get("configDigest"),
            "portable config mismatch")
    return json.loads(raw)


def verify_inspect(expected, actual, sha):
    require(expected.get("os") == "linux" and expected.get("architecture") == "amd64",
            "wrong portable platform")
    require(actual.get("Os") == "linux" and actual.get("Architecture") == "amd64",
            "wrong loaded platform")
    layers = expected.get("rootfs", {}).get("diff_ids")
    require(isinstance(layers, list) and len(layers) > 0 and
            all(isinstance(x, str) and DIGEST.fullmatch(x) for x in layers),
            "invalid portable rootfs")
    require(actual.get("RootFS", {}).get("Layers") == layers,
            "loaded rootfs mismatch")
    source = expected.get("config")
    loaded = actual.get("Config")
    require(isinstance(source, dict) and isinstance(loaded, dict),
            "invalid image config")
    labels = source.get("Labels")
    require(isinstance(labels, dict) and
            labels.get("org.opencontainers.image.revision") == sha,
            "wrong portable revision")
    # Compare runtime-relevant config without logging any values. The daemon's
    # Id may be a manifest/index digest, so do not confuse it with config digest.
    for name in ("Labels", "User", "WorkingDir", "Entrypoint", "Cmd",
                 "Env", "ExposedPorts", "Volumes", "Healthcheck", "StopSignal"):
        require(loaded.get(name) == source.get(name), "loaded config mismatch")
    require(isinstance(actual.get("Id"), str) and DIGEST.fullmatch(actual["Id"]),
            "invalid loaded image identity")
    return actual["Id"]


def checked(args, timeout=30):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, timeout=timeout).stdout


def verify_loaded(directory, sha):
    expected = portable_config(directory, sha)
    tag = "cst-customer-portal-dev:ci-" + sha
    actual = json.loads(checked(["docker", "image", "inspect", tag]))
    require(isinstance(actual, list) and len(actual) == 1, "wrong inspect response")
    image_id = verify_inspect(expected, actual[0], sha)
    require(checked(["git", "rev-parse", "HEAD"]).decode().strip() == sha and
            not checked(["git", "status", "--porcelain"]).strip(),
            "certified source checkout mismatch")
    for file in FILES:
        blob = checked(["git", "show", sha + ":" + file])
        digest = hashlib.sha256(blob).hexdigest()
        result = checked(["docker", "run", "--rm", "--pull", "never", "--network",
                          "none", "--read-only", "--cap-drop", "ALL",
                          "--security-opt", "no-new-privileges", "--entrypoint",
                          "sha256sum", image_id, "/app/" + file]).decode().split()
        require(bool(result) and result[0] == digest, "loaded source byte mismatch")
    require(checked(["docker", "image", "inspect", "--format", "{{.Id}}", tag])
            .decode().strip() == image_id, "loaded tag changed")
    # Return only non-secret identity. The verified tag is still not a release.
    return {"status": "PASS_LOADED_CI_IMAGE", "sourceSha": sha,
            "loadedImageId": image_id, "sourceFilesMatched": len(FILES)}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--directory", required=True, type=Path)
    p.add_argument("--source-sha", required=True)
    args = p.parse_args()
    try:
        print(json.dumps(verify_loaded(args.directory, args.source_sha)))
    except (ValueError, OSError, KeyError, TypeError, AttributeError,
            subprocess.SubprocessError, tarfile.TarError) as exc:
        print("Loaded DEV image verification refused: " + type(exc).__name__)
        raise SystemExit(1)
