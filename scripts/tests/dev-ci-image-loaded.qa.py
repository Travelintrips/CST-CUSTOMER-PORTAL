"""Synthetic inspect/portable-config and deploy branch tests, no live Docker."""
import copy
import importlib.util
import subprocess
import unittest
from pathlib import Path

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    "loaded_image", here.parent / "verify-loaded-dev-ci-image.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
SHA = "a" * 40

class LoadedTest(unittest.TestCase):
    def setUp(self):
        self.expected = {
            "os": "linux", "architecture": "amd64",
            "rootfs": {"diff_ids": ["sha256:"+"1"*64, "sha256:"+"2"*64]},
            "config": {"Labels": {"org.opencontainers.image.revision": SHA},
                       "User": "node", "WorkingDir": "/app",
                       "Entrypoint": ["docker-entrypoint.sh"],
                       "Cmd": ["node", "scripts/start-dev-vps.mjs"],
                       "Env": ["APP_ENV=development"]}}
        self.actual = {
            "Os": "linux", "Architecture": "amd64",
            "RootFS": {"Layers": self.expected["rootfs"]["diff_ids"][:]},
            "Config": copy.deepcopy(self.expected["config"]),
            "Id": "sha256:"+"3"*64}

    def test_matching_runtime(self):
        self.assertEqual(m.verify_inspect(self.expected, self.actual, SHA), self.actual["Id"])

    def test_platform_mismatch(self):
        self.actual["Architecture"] = "arm64"
        with self.assertRaisesRegex(ValueError, "loaded platform"):
            m.verify_inspect(self.expected, self.actual, SHA)

    def test_layer_mismatch(self):
        self.actual["RootFS"]["Layers"].reverse()
        with self.assertRaisesRegex(ValueError, "rootfs mismatch"):
            m.verify_inspect(self.expected, self.actual, SHA)

    def test_config_mismatch(self):
        self.actual["Config"]["User"] = "root"
        with self.assertRaisesRegex(ValueError, "loaded config mismatch"):
            m.verify_inspect(self.expected, self.actual, SHA)

    def test_revision_mismatch(self):
        self.actual["Config"]["Labels"]["org.opencontainers.image.revision"] = "b"*40
        with self.assertRaisesRegex(ValueError, "loaded config mismatch"):
            m.verify_inspect(self.expected, self.actual, SHA)

    def test_missing_rootfs_refused(self):
        del self.expected["rootfs"]
        with self.assertRaisesRegex(ValueError, "portable rootfs"):
            m.verify_inspect(self.expected, self.actual, SHA)

    def test_invalid_identity_refused(self):
        self.actual["Id"] = "unknown"
        with self.assertRaisesRegex(ValueError, "loaded image identity"):
            m.verify_inspect(self.expected, self.actual, SHA)


class DeployChoiceTest(unittest.TestCase):
    def run_choice(self, setting, fail=False):
        # Extract only the new case block, replace its two external actions
        # with inert shell functions. Never source the actual deployer.
        source = (here.parent / "deploy-certified-vps.sh").read_text()
        start = source.index('case "${CST_DEV_CI_IMAGE_DELIVERY:-false}" in')
        end = source.index("\nesac", start)+len("\nesac")
        branch = source[start:end]
        branch = branch.replace('bash scripts/prepare-dev-ci-image-candidate.sh "$certified_sha"',
                                "mock_ci")
        begin = branch.index("nice -n 15 ionice -c3 timeout 240 docker build")
        finish = branch.index("\n", begin)
        branch = branch[:begin]+"mock_local"+branch[finish:]
        script = "set -eu\ncertified_sha=synthetic\n"
        script += "mock_ci() { echo CI_DELIVERY; return "+("1" if fail else "0")+"; }\n"
        script += "mock_local() { echo LOCAL_BUILD; }\n"
        if setting is not None:
            script += "CST_DEV_CI_IMAGE_DELIVERY="+setting+"\n"
        script += branch+"\necho EXISTING_GATES_CONTINUE\n"
        return subprocess.run(["bash", "-c", script], env={"PATH":"/usr/bin:/bin"},
                              capture_output=True, text=True)

    def test_default_local(self):
        r = self.run_choice(None)
        self.assertEqual(r.returncode, 0)
        self.assertEqual(r.stdout.splitlines(), ["LOCAL_BUILD", "EXISTING_GATES_CONTINUE"])

    def test_ci_delivery(self):
        r = self.run_choice("true")
        self.assertEqual(r.returncode, 0)
        self.assertEqual(r.stdout.splitlines(), ["CI_DELIVERY", "EXISTING_GATES_CONTINUE"])

    def test_delivery_failure_no_fallback(self):
        r = self.run_choice("true", fail=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(r.stdout.splitlines(), ["CI_DELIVERY"])

    def test_invalid_setting_refused(self):
        r = self.run_choice("invalid")
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(r.stdout, "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
