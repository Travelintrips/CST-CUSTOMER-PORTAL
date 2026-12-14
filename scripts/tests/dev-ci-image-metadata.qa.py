"""Metadata-only synthetic archive tests: no Docker or remote services."""
import hashlib
import importlib.util
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "verify_dev_ci_image", Path(__file__).resolve().parents[1] / "verify-dev-ci-image.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

SHA = "a" * 40
RUN = "12345"
TAG = "cst-customer-portal-dev:ci-" + SHA


class ArchiveTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def fixture(self, *, platform="amd64", revision=SHA, tags=None, extra=None,
                duplicate=False, layer_missing=False, config_override=None):
        config = {"os": "linux", "architecture": platform,
                  "config": {"Labels": {"org.opencontainers.image.revision": revision}}}
        raw = json.dumps(config).encode() if config_override is None else config_override
        cfg_id = hashlib.sha256(raw).hexdigest()
        config_name = cfg_id + ".json"
        saved = [{"Config": config_name, "RepoTags": tags if tags is not None else [TAG],
                  "Layers": ["layer.tar"]}]
        with tarfile.open(self.root / "dev-image.tar.gz", "w:gz") as t:
            def add(name, payload):
                member = tarfile.TarInfo(name)
                member.size = len(payload)
                t.addfile(member, io.BytesIO(payload))
            add(config_name, raw)
            add("manifest.json", json.dumps(saved).encode())
            if not layer_missing:
                add("layer.tar", b"synthetic only")
            if extra:
                add(extra, b"synthetic")
            if duplicate:
                add("manifest.json", b"[]")
        data = {"schema": 1, "repository": module.REPO, "sourceSha": SHA,
                "tag": TAG, "runId": RUN, "event": "push", "platform": "linux/amd64",
                "daemonImageId": "sha256:" + "d"*64,
                "configDigest": "sha256:" + cfg_id,
                "archiveSha256": module.digest(self.root / "dev-image.tar.gz")}
        self.write(data)
        return data

    def write(self, data):
        (self.root / "image-provenance.json").write_text(json.dumps(data))

    def verify(self, sha=SHA, run=RUN, event="push"):
        return module.verify(self.root, sha, run, event)

    def test_matching_archive(self):
        self.fixture()
        self.assertEqual(self.verify()["status"], "PASS_ARCHIVE_METADATA")

    def test_daemon_id_can_differ_from_config_digest(self):
        data=self.fixture()
        result=self.verify()
        self.assertNotEqual(result["daemonImageId"], result["configDigest"])
        self.assertEqual(result["configDigest"], data["configDigest"])

    def test_invalid_daemon_id(self):
        data=self.fixture()
        data["daemonImageId"]="not-a-digest"
        self.write(data)
        with self.assertRaisesRegex(ValueError, "invalid daemon image ID"):
            self.verify()

    def test_wrong_expected_source(self):
        self.fixture()
        with self.assertRaisesRegex(ValueError, "source or tag mismatch"):
            self.verify(sha="b"*40)

    def test_wrong_run(self):
        self.fixture()
        with self.assertRaisesRegex(ValueError, "workflow identity mismatch"):
            self.verify(run="67890")

    def test_review_artifact_not_push_artifact(self):
        self.fixture()
        with self.assertRaisesRegex(ValueError, "workflow identity mismatch"):
            self.verify(event="pull_request")

    def test_archive_digest_mismatch(self):
        data=self.fixture()
        data["archiveSha256"]="0"*64
        self.write(data)
        with self.assertRaisesRegex(ValueError, "archive digest mismatch"):
            self.verify()

    def test_image_config_id_mismatch(self):
        data=self.fixture()
        data["configDigest"]="sha256:"+"0"*64
        self.write(data)
        with self.assertRaisesRegex(ValueError, "configuration digest mismatch"):
            self.verify()

    def test_unexpected_image_tag(self):
        self.fixture(tags=[TAG,"cst-customer-portal-dev:local"])
        with self.assertRaisesRegex(ValueError, "unexpected image tags"):
            self.verify()

    def test_revision_mismatch(self):
        self.fixture(revision="b"*40)
        with self.assertRaisesRegex(ValueError, "revision label mismatch"):
            self.verify()

    def test_platform_mismatch(self):
        self.fixture(platform="arm64")
        with self.assertRaisesRegex(ValueError, "platform mismatch"):
            self.verify()

    def test_duplicate_path(self):
        self.fixture(duplicate=True)
        with self.assertRaisesRegex(ValueError, "unsafe or duplicate archive path"):
            self.verify()

    def test_path_outside_archive(self):
        self.fixture(extra="../outside")
        with self.assertRaisesRegex(ValueError, "unsafe or duplicate archive path"):
            self.verify()

    def test_missing_layer(self):
        self.fixture(layer_missing=True)
        with self.assertRaises(KeyError):
            self.verify()

    def test_invalid_manifest_object(self):
        self.fixture()
        self.write([])
        with self.assertRaisesRegex(ValueError, "invalid provenance object"):
            self.verify()

    def test_invalid_config_object(self):
        self.fixture(config_override=b"[]")
        with self.assertRaisesRegex(ValueError, "invalid image configuration"):
            self.verify()


if __name__ == "__main__":
    unittest.main(verbosity=2)
