"""Synthetic API/ZIP fixtures: no GitHub, Docker or live service calls."""
import importlib.util
import shutil
import unittest
from pathlib import Path

def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

here = Path(__file__).resolve().parent
fetcher = load("fetch_image", here.parent / "fetch-dev-ci-image.py")
fixtures = load("stage_fixtures", here / "dev-ci-image-stage.qa.py")


class FetchTest(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.StageTest("test_valid_official_fixture")
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.f = self.fixture
        self.sha = fixtures.fixtures.SHA
        self.ref_checks = 0
        self.downloads = []
        self.move_ref = False
        self.listing = {"total_count": 1, "workflow_runs": [dict(self.f.run_data)]}
        self.run_path = fetcher.PREFIX + "/actions/runs/" + str(self.f.run_data["id"])

    def api(self, path):
        if path == fetcher.REF:
            self.ref_checks += 1
            sha = "b" * 40 if self.move_ref and self.ref_checks > 1 else self.sha
            return {"ref": "refs/heads/dev-vps-certified",
                    "object": {"type": "commit", "sha": sha}}
        if path.startswith(fetcher.RUNS + "?"):
            return self.listing
        if path == self.run_path:
            return self.f.run_data
        if path == self.run_path + "/artifacts?per_page=100":
            return self.f.artifacts
        raise AssertionError("unexpected endpoint")

    def download(self, artifact, destination):
        self.downloads.append(artifact["id"])
        shutil.copyfile(self.f.archive, destination)

    def fetch(self):
        return fetcher.fetch(self.sha, self.f.output, api=self.api, download=self.download)

    def refused(self, reason, downloads=0):
        with self.assertRaisesRegex(ValueError, reason):
            self.fetch()
        self.assertEqual(len(self.downloads), downloads)
        self.assertFalse(self.f.output.exists())

    def test_official_delivery(self):
        result = self.fetch()
        self.assertEqual(result["status"], "PASS_OFFICIAL_ARTIFACT_STAGING")
        self.assertEqual(self.downloads, [self.f.artifact["id"]])
        self.assertEqual(self.ref_checks, 2)

    def test_missing_successful_run(self):
        self.listing["workflow_runs"][0]["status"] = "in_progress"
        self.refused("no successful official")

    def test_pr_run_refused(self):
        self.listing["workflow_runs"][0]["event"] = "pull_request"
        self.refused("no successful official")

    def test_incomplete_listing(self):
        self.listing["total_count"] = 2
        self.refused("incomplete workflow")

    def test_wrong_run_detail_refused(self):
        self.f.run_data["path"] = ".github/workflows/other.yml"
        self.refused("wrong official staging")

    def test_wrong_artifact_refused_before_download(self):
        self.f.artifact["name"] = "customer-portal-dev-image-review-only"
        self.refused("official artifact missing")

    def test_expired_refused_before_download(self):
        self.f.artifact["expired"] = True
        self.refused("expired")

    def test_corrupt_archive_refused(self):
        self.f.artifact["digest"] = "sha256:" + "0"*64
        self.refused("outer ZIP digest mismatch", downloads=1)

    def test_certified_ref_changes_after_download(self):
        self.move_ref = True
        self.refused("certified ref moved", downloads=1)

    def test_newest_run_missing_artifact_no_fallback(self):
        old = dict(self.listing["workflow_runs"][0])
        old["id"] -= 1
        self.listing["workflow_runs"].insert(0, old)
        self.listing["total_count"] = 2
        self.f.artifact["expired"] = True
        self.refused("expired")


if __name__ == "__main__":
    unittest.main(verbosity=2)
