"""Range transport fixtures only: no live services or Docker."""
import hashlib
import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "transfer", Path(__file__).resolve().parents[1] / "dev-ci-image-transfer.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class TransferTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.cache = self.root / "cache"
        self.out = self.root / "image.zip"
        self.data = b"0123456789abcdef"
        self.artifact = {"id": 123, "size_in_bytes": len(self.data),
                         "digest": "sha256:" + hashlib.sha256(self.data).hexdigest()}
        self.calls = []

    def request(self, aid, first, last, total, timeout):
        self.calls.append((aid, first, last, total))
        return self.data[first:last+1]

    def fetch(self, **kw):
        return m.download(self.artifact, self.out, cache=self.cache,
                          request=kw.pop("request", self.request), chunk=4, **kw)

    def test_exact_complete(self):
        self.fetch()
        self.assertEqual(self.out.read_bytes(), self.data)
        self.assertEqual([x[1] for x in self.calls], [0, 4, 8, 12])

    def test_timeout_resume(self):
        def interrupted(*args):
            if self.calls:
                raise subprocess.TimeoutExpired("gh", 1)
            return self.request(*args)
        with self.assertRaises(subprocess.TimeoutExpired):
            self.fetch(request=interrupted)
        self.assertFalse(self.out.exists())
        self.assertEqual(next(self.cache.glob("*.part")).read_bytes(), self.data[:4])
        self.fetch()
        self.assertEqual(self.out.read_bytes(), self.data)
        self.assertEqual([x[1] for x in self.calls], [0, 4, 8, 12])

    def test_verified_cache_reuse(self):
        self.fetch()
        self.out.unlink()
        self.calls.clear()
        self.fetch()
        self.assertFalse(self.calls)
        self.assertEqual(self.out.read_bytes(), self.data)

    def test_digest_mismatch_removes_cache(self):
        self.artifact["digest"] = "sha256:" + "0"*64
        with self.assertRaisesRegex(ValueError, "cached artifact digest mismatch"):
            self.fetch()
        self.assertFalse(self.out.exists())
        self.assertFalse(list(self.cache.glob("*.part")))

    def test_short_body_is_not_appended(self):
        with self.assertRaisesRegex(ValueError, "range body mismatch"):
            self.fetch(request=lambda *args: b"x")
        self.assertFalse(self.out.exists())
        self.assertEqual(next(self.cache.glob("*.part")).stat().st_size, 0)

    def test_artifact_identity_changes(self):
        self.fetch()
        old = next(self.cache.glob("*.part"))
        self.out.unlink()
        self.calls.clear()
        self.artifact["id"] = 124
        self.fetch()
        self.assertFalse(old.exists())
        self.assertEqual(len(list(self.cache.glob("*.part"))), 1)
        self.assertEqual(self.calls[0][:2], (124, 0))

    def test_unsafe_directory_rejected(self):
        self.cache.mkdir(mode=0o755)
        with self.assertRaisesRegex(ValueError, "unsafe cache directory"):
            self.fetch()
        self.assertFalse(self.out.exists())

    def test_cache_symlink_rejected(self):
        self.cache.mkdir(mode=0o700)
        outside = self.root / "outside"
        outside.write_bytes(b"keep")
        name = "image-123-" + self.artifact["digest"][7:] + ".part"
        (self.cache/name).symlink_to(outside)
        with self.assertRaises(OSError):
            self.fetch()
        self.assertEqual(outside.read_bytes(), b"keep")
        self.assertFalse(self.out.exists())

    def test_existing_output_rejected(self):
        self.out.write_bytes(b"keep")
        with self.assertRaisesRegex(ValueError, "output exists"):
            self.fetch()
        self.assertEqual(self.out.read_bytes(), b"keep")

    def test_invalid_metadata_rejected(self):
        self.artifact["id"] = "../wrong"
        with self.assertRaisesRegex(ValueError, "invalid artifact identity"):
            self.fetch()
        self.assertFalse(self.cache.exists())


class HeaderTest(unittest.TestCase):
    def response(self, status=b"206 Partial Content", content_range=b"bytes 4-7/16",
                 length=b"4", body=b"4567", extra=b""):
        return (b"HTTP/1.1 "+status+b"\r\nContent-Range: "+content_range
                +b"\r\nContent-Length: "+length+b"\r\n"+extra+b"\r\n"+body)

    def test_exact_range(self):
        self.assertEqual(m.parse_range(self.response(),4,7,16), b"4567")

    def test_lf_headers_binary_body(self):
        raw = b"HTTP/1.1 206 Partial Content\nContent-Range: bytes 0-3/16\nContent-Length: 4\n\n\r\n\r\n"
        self.assertEqual(m.parse_range(raw,0,3,16), b"\r\n\r\n")

    def test_full_response_rejected(self):
        with self.assertRaisesRegex(ValueError, "expected HTTP 206"):
            m.parse_range(self.response(status=b"200 OK"),4,7,16)

    def test_wrong_offset_rejected(self):
        with self.assertRaisesRegex(ValueError, "wrong or duplicate"):
            m.parse_range(self.response(content_range=b"bytes 0-3/16"),4,7,16)

    def test_wrong_total_rejected(self):
        with self.assertRaisesRegex(ValueError, "wrong or duplicate"):
            m.parse_range(self.response(content_range=b"bytes 4-7/17"),4,7,16)

    def test_duplicate_header_rejected(self):
        with self.assertRaisesRegex(ValueError, "wrong or duplicate"):
            m.parse_range(self.response(extra=b"Content-Range: bytes 4-7/16\r\n"),4,7,16)

    def test_truncated_or_extra_body_rejected(self):
        for body in (b"456", b"45678"):
            with self.assertRaisesRegex(ValueError, "short or oversized"):
                m.parse_range(self.response(body=body),4,7,16)


if __name__ == "__main__":
    unittest.main(verbosity=2)
