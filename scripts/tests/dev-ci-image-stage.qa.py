"""Synthetic official-artifact staging tests; no Docker or remote credentials."""
import hashlib
import importlib.util
import json
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

here = Path(__file__).resolve().parent
stage_module = load("stage_image", here.parent / "stage-dev-ci-image.py")
fixtures = load("image_fixtures", here / "dev-ci-image-metadata.qa.py")


class StageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.write = lambda data: (self.root / "image-provenance.json").write_text(json.dumps(data))
        fixtures.ArchiveTest.fixture(self)
        self.run_data = {"id": int(fixtures.RUN), "repository": {"full_name": stage_module.REPO},
                         "head_repository": {"full_name": stage_module.REPO},
                         "path": stage_module.WORKFLOW, "head_branch": stage_module.BRANCH,
                         "head_sha": fixtures.SHA, "event": "push",
                         "status": "completed", "conclusion": "success"}
        self.artifact = {"id": 67890, "name": stage_module.ARTIFACT, "expired": False,
                         "workflow_run": {"id": int(fixtures.RUN), "head_sha": fixtures.SHA}}
        self.artifacts = {"total_count": 1, "artifacts": [self.artifact]}
        self.archive = self.root / "download.zip"
        self.output = self.root / "staged"
        self.pack()

    def pack(self, extra=None, omit=None):
        with zipfile.ZipFile(self.archive, "w") as z:
            for name in sorted(stage_module.EXPECTED_FILES):
                if name != omit:
                    z.write(self.root / name, name)
            if extra:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", UserWarning)
                    z.writestr(*extra)
        self.artifact["size_in_bytes"] = self.archive.stat().st_size
        self.artifact["digest"] = "sha256:" + hashlib.sha256(self.archive.read_bytes()).hexdigest()

    def stage(self):
        return stage_module.stage(self.run_data, self.artifacts, fixtures.SHA,
                                  self.archive, self.output)

    def refused(self, reason):
        with self.assertRaisesRegex(ValueError, reason):
            self.stage()
        self.assertFalse(self.output.exists())

    def test_valid_official_fixture(self):
        result = self.stage()
        self.assertEqual(result["status"], "PASS_OFFICIAL_ARTIFACT_STAGING")
        self.assertEqual(result["artifactId"], 67890)
        self.assertEqual({p.name for p in self.output.iterdir()}, stage_module.EXPECTED_FILES)

    def test_pr_event_refused(self):
        self.run_data["event"] = "pull_request"
        self.refused("wrong official staging")

    def test_review_only_name_refused(self):
        self.artifact["name"] = "customer-portal-dev-image-review-only"
        self.refused("missing or ambiguous")

    def test_other_repository_refused(self):
        self.run_data["head_repository"]["full_name"] = "other/repo"
        self.refused("wrong repository")

    def test_wrong_source_refused(self):
        self.run_data["head_sha"] = "b" * 40
        self.refused("wrong official staging")

    def test_failed_ci_refused(self):
        self.run_data["conclusion"] = "failure"
        self.refused("not successful")

    def test_incomplete_ci_refused(self):
        self.run_data["status"] = "in_progress"
        self.refused("not successful")

    def test_wrong_workflow_refused(self):
        self.run_data["path"] = ".github/workflows/other.yml"
        self.refused("wrong official staging")

    def test_expired_refused(self):
        self.artifact["expired"] = True
        self.refused("expired")

    def test_duplicate_artifact_refused(self):
        self.artifacts["artifacts"].append(dict(self.artifact))
        self.artifacts["total_count"] = 2
        self.refused("missing or ambiguous")

    def test_incomplete_listing_refused(self):
        self.artifacts["total_count"] = 2
        self.refused("listing incomplete")

    def test_wrong_run_association_refused(self):
        self.artifact["workflow_run"]["id"] += 1
        self.refused("not bound")

    def test_missing_digest_refused(self):
        del self.artifact["digest"]
        self.refused("missing trusted")

    def test_wrong_outer_digest_refused(self):
        self.artifact["digest"] = "sha256:" + "0" * 64
        self.refused("outer ZIP digest mismatch")

    def test_wrong_outer_size_refused(self):
        self.artifact["size_in_bytes"] += 1
        self.refused("outer ZIP size mismatch")

    def test_traversal_refused(self):
        self.pack(extra=("../outside", "x"))
        self.refused("unexpected ZIP member names")
        self.assertFalse((self.root.parent / "outside").exists())

    def test_duplicate_member_refused(self):
        self.pack(extra=("image-provenance.json", "{}"))
        self.refused("unexpected ZIP member names")

    def test_symlink_member_refused(self):
        entry = zipfile.ZipInfo("image-provenance.json")
        entry.create_system = 3
        entry.external_attr = 0o120777 << 16
        self.pack(extra=(entry, "../outside"), omit="image-provenance.json")
        self.refused("unexpected ZIP member type")

    def test_inner_digest_refused(self):
        path = self.root / "image-provenance.json"
        data = json.loads(path.read_text())
        data["archiveSha256"] = "0" * 64
        self.write(data)
        self.pack()
        self.refused("image archive digest mismatch")

    def test_no_overwrite(self):
        self.output.mkdir()
        (self.output / "keep").write_text("old")
        with self.assertRaisesRegex(ValueError, "output already exists"):
            self.stage()
        self.assertEqual((self.output / "keep").read_text(), "old")


if __name__ == "__main__":
    unittest.main(verbosity=2)
