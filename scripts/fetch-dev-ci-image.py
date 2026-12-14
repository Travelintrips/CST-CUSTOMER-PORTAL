"""Fetch and verify the exact official CI archive; never load or deploy it.

Use the existing GitHub CLI authentication. No new credentials, repository
selection, arbitrary URLs, PR image fallback, or shell execution.
"""
import argparse
import importlib.util
import json
import subprocess
import tempfile
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "stage_image", Path(__file__).with_name("stage-dev-ci-image.py"))
stage_image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage_image)

REPO = stage_image.REPO
PREFIX = "repos/" + REPO
REF = PREFIX + "/git/ref/heads/dev-vps-certified"
RUNS = PREFIX + "/actions/workflows/dev-vps-baseline.yml/runs"


def gh_json(endpoint):
    response = subprocess.run(
        ["gh", "api", "--hostname", "github.com", "--method", "GET", endpoint],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=30)
    return json.loads(response.stdout)


transfer_spec = importlib.util.spec_from_file_location(
    "image_transfer", Path(__file__).with_name("dev-ci-image-transfer.py"))
image_transfer = importlib.util.module_from_spec(transfer_spec)
transfer_spec.loader.exec_module(image_transfer)


def gh_download(artifact, destination):
    return image_transfer.download(artifact, destination)


def fetch(source_sha, output, *, api=gh_json, download=gh_download):
    require = stage_image.require
    require(isinstance(source_sha, str) and stage_image.SHA.fullmatch(source_sha),
            "invalid expected source SHA")
    require(not output.exists() and not output.is_symlink(), "output already exists")

    def assert_certified():
        ref = api(REF)
        require(ref.get("ref") == "refs/heads/dev-vps-certified" and
                ref.get("object", {}).get("type") == "commit" and
                ref["object"].get("sha") == source_sha,
                "certified ref moved or mismatched")

    assert_certified()
    query = RUNS + "?branch=" + stage_image.BRANCH + "&head_sha=" + source_sha + "&per_page=100"
    listing = api(query)
    runs = listing.get("workflow_runs")
    require(isinstance(runs, list) and listing.get("total_count") == len(runs),
            "incomplete workflow run listing")
    matches = [r for r in runs if r.get("head_sha") == source_sha and
               r.get("head_branch") == stage_image.BRANCH and
               r.get("event") in ("push", "workflow_dispatch") and
               r.get("status") == "completed" and r.get("conclusion") == "success" and
               type(r.get("id")) is int and r["id"] > 0]
    require(bool(matches), "no successful official staging run")
    # Prefer the newest successful official run. If its artifact is unavailable
    # or invalid, fail closed rather than search older artifacts.
    run_id = max(r["id"] for r in matches)
    run_path = PREFIX + "/actions/runs/" + str(run_id)
    run = api(run_path)
    require(run.get("id") == run_id, "run identity mismatch")
    artifacts = api(run_path + "/artifacts?per_page=100")
    artifact = stage_image.validate_metadata(run, artifacts, source_sha)

    # The intermediate files are private and always removed. Publish only
    # after digest checks and a second authoritative certification lookup.
    with tempfile.TemporaryDirectory(prefix=".fetch-dev-ci-image-", dir=output.parent) as temp:
        root = Path(temp)
        archive = root / "download.zip"
        download(artifact, archive)
        staged = root / "verified"
        result = stage_image.stage(run, artifacts, source_sha, archive, staged)
        assert_certified()
        require(not output.exists() and not output.is_symlink(), "output already exists")
        staged.rename(output)
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--source-sha", required=True)
    p.add_argument("--output", required=True, type=Path)
    args = p.parse_args()
    try:
        print(json.dumps(fetch(args.source_sha, args.output)))
    except (ValueError, OSError, KeyError, TypeError, AttributeError,
            subprocess.SubprocessError) as exc:
        # Keep credentials, HTTP responses and environment out of logs.
        print("Official DEV image fetch refused: " + type(exc).__name__)
        raise SystemExit(1)
