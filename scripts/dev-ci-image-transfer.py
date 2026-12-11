"""Bounded resumable download of the official GitHub artifact ZIP.

Only the existing GitHub CLI is used; no secrets, new endpoints or signed URLs
are stored. A partial cache is never a deployable artifact.
"""
import fcntl
import hashlib
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

CACHE = Path("/var/cache/cst-customer-portal-dev-ci-image")
PREFIX = "repos/Travelintrips/CST-CUSTOMER-PORTAL/actions/artifacts/"
PART = re.compile(r"image-[1-9][0-9]*-[a-f0-9]{64}\.part")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
CHUNK = 1024 * 1024
BUDGET = 200


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def parse_range(raw, first, last, total):
    separators = [(raw.find(x), x) for x in (b"\r\n\r\n", b"\n\n")]
    matches = [(offset, x) for offset, x in separators if offset >= 0]
    require(bool(matches), "missing response headers")
    offset, sep = min(matches)
    head, body = raw[:offset], raw[offset+len(sep):]
    lines = head.splitlines()
    require(sep and lines and re.fullmatch(br"HTTP/\d(?:\.\d)? 206(?: .*)?", lines[0]),
            "expected HTTP 206")
    expected = {
        b"content-range": f"bytes {first}-{last}/{total}".encode(),
        b"content-length": str(last-first+1).encode(),
    }
    for key, value in expected.items():
        actual = [line.split(b":", 1)[1].strip() for line in lines[1:]
                  if b":" in line and line.split(b":", 1)[0].lower() == key]
        require(actual == [value], "wrong or duplicate range header")
    require(len(body) == last-first+1, "short or oversized range body")
    return body


def gh_range(artifact_id, first, last, total, timeout):
    # Bound memory even if a server mistakenly returns a complete ZIP. Do not
    # retain response headers, redirect URLs or error output.
    with tempfile.TemporaryFile() as output:
        subprocess.run(
            ["gh", "api", "--hostname", "github.com", "--method", "GET",
             "--include", "-H", f"Range: bytes={first}-{last}",
             PREFIX + str(artifact_id) + "/zip"],
            stdout=output, stderr=subprocess.DEVNULL, check=True, timeout=timeout)
        output.seek(0)
        raw = output.read(last-first+1+65537)
    return parse_range(raw, first, last, total)


def private_regular(fd):
    s = os.fstat(fd)
    require(stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid() and
            s.st_nlink == 1 and s.st_mode & 0o077 == 0,
            "unsafe cache file")


def download(artifact, destination, *, cache=CACHE, request=gh_range,
             budget=BUDGET, chunk=CHUNK):
    # Caller has already verified the authenticated official run and metadata.
    aid, size, digest = (artifact[k] for k in ("id", "size_in_bytes", "digest"))
    require(type(aid) is int and aid > 0 and type(size) is int and
            0 < size <= 1024**3+65536 and
            isinstance(digest, str) and DIGEST.fullmatch(digest),
            "invalid artifact identity")
    require(0 < chunk <= CHUNK and 0 < budget <= BUDGET, "invalid transfer budget")
    require(not destination.exists() and not destination.is_symlink(), "output exists")
    cache.mkdir(mode=0o700, exist_ok=True)
    d = cache.lstat()
    require(stat.S_ISDIR(d.st_mode) and d.st_uid == os.geteuid() and
            d.st_mode & 0o077 == 0, "unsafe cache directory")
    name = f"image-{aid}-{digest[7:]}.part"
    part = cache / name
    with os.fdopen(os.open(cache/"lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+b") as lock:
        private_regular(lock.fileno())
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Retain one exact artifact only. Never follow a symlink or delete
        # unrelated paths. Completed files remain cached for a safe retry.
        for old in cache.iterdir():
            if old.name != name and PART.fullmatch(old.name):
                s = old.lstat()
                require(stat.S_ISREG(s.st_mode) and s.st_uid == os.geteuid() and
                        s.st_nlink == 1 and s.st_mode & 0o077 == 0,
                        "unsafe stale cache file")
                old.unlink()
        with os.fdopen(os.open(part, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), "r+b") as f:
            private_regular(f.fileno())
            first = f.seek(0, os.SEEK_END)
            require(first <= size, "oversized partial cache")
            deadline = time.monotonic() + budget
            print(f"CI_IMAGE_TRANSFER offset={first} total={size}", file=sys.stderr, flush=True)
            try:
                while first < size:
                    remaining = deadline-time.monotonic()
                    if remaining <= 1:
                        raise TimeoutError("transfer budget exhausted")
                    last = min(first+chunk, size)-1
                    data = request(aid, first, last, size, min(60, remaining))
                    require(len(data) == last-first+1, "range body mismatch")
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                    first = last+1
                    print(f"CI_IMAGE_TRANSFER offset={first} total={size}", file=sys.stderr, flush=True)
            except (TimeoutError, subprocess.SubprocessError):
                print(f"CI_IMAGE_TRANSFER_INCOMPLETE cached={first} total={size}",
                      file=sys.stderr, flush=True)
                raise
            f.seek(0)
            if "sha256:"+hashlib.file_digest(f, "sha256").hexdigest() != digest:
                part.unlink()
                raise ValueError("cached artifact digest mismatch")
            f.seek(0)
            with destination.open("xb") as out:
                shutil.copyfileobj(f, out, length=CHUNK)
    return {"bytes":size, "digest":digest}
