# CI-built DEV image: producer and review-only validation

The existing DEV Dockerfile is built on the hosted CI runner. The existing source
certification, Accounting owner static guard, tests and small application bundle
are retained. The staging workflow adds a portable image archive before certified
ref publication. The pull-request workflow produces a separate review-only image;
never promote an image from a PR test-merge run.

## Evidence

The producer checks the clean CI checkout against GITHUB_SHA, builds a linux/amd64
image using the existing DEV Dockerfile, and verifies four critical image file
hashes against that checkout. It records the exact commit, run ID, event, image
daemon image ID, portable config digest, archive digest and unique CI-only image tag.
The daemon ID is diagnostic and may represent an OCI index; it is not used as
the config digest. Export selects linux/amd64 explicitly. The metadata verifier
does not load, extract layers, or execute the image. Its synthetic fixtures test
metadata, not actual runnable image contents or signatures.

## Deployment remains unchanged in this candidate

No active VPS deployment script, timer, credentials, Invoice guard, database,
container, or rollback is changed. The old bundle remains available. The
producer adds an image build on CI temporarily; it does not yet remove the
existing local VPS build.

Before enabling a separate delivery change, require the trusted repository's
successful official staging run on the exact certified SHA, nonexpired artifact
from that run, GitHub-published outer archive digest verification, and internal
archive/manifest checks. PR review-only artifacts are not eligible. Preserve the
existing certified-checkout and source-byte checks, preflight controls, DEV
Compose behavior and rollback. Fail closed on absent/mismatched evidence rather
than silently falling back to an unverified image. An image manifest is not
cryptographic attestation of every dependency; trust in the official CI run and
artifact bytes is still required.
