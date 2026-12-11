# CI-built DEV image: producer and review-only validation

The existing DEV Dockerfile is built on the hosted CI runner. The existing source
certification, Accounting owner static guard, tests and small application bundle
are retained. The staging workflow adds a portable image archive before certified
ref publication. The pull-request workflow produces a separate review-only image;
never promote an image from a PR test-merge run.

## Evidence

The producer checks the clean CI checkout against GITHUB_SHA, builds a linux/amd64
image using the existing DEV Dockerfile, and verifies five critical image file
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

## Official artifact staging candidate (not deployed)

The new `scripts/stage-dev-ci-image.py` accepts the exact certified SHA,
trusted GitHub API run metadata and complete artifact listing, the downloaded
ZIP, and a fresh output directory. It refuses a failed/incomplete, wrong-source,
wrong-repository, wrong-workflow, or PR review-only run. It checks the official
artifact's run association, expiration, published outer size and SHA-256 digest,
then stages only the two expected regular ZIP members and verifies their inner
metadata. The caller must obtain those JSON responses directly from authenticated
GitHub API calls; supplying locally invented metadata is not authorization.

The staging helper does not download, load, tag, run or deploy an image. The
20 synthetic staging tests and 16 metadata tests cover the acceptance boundary;
they are not actual official image delivery evidence. Integration with the
existing VPS deployment script and its Invoice source-pin regressions requires
separate review. Do not remove the existing local verification path or bypass
its Invoice, credential-injection, rollback or authorization checks. No live
service configuration or GitHub credential changes are made by this candidate.

## Read-only delivery helper

The fetch-dev-ci-image.py helper uses the existing GitHub CLI authentication
to fetch exact certified-ref, official staging workflow run and artifact metadata,
then download and verify the official artifact ZIP into a new private directory.
It selects the newest successful official run for the requested SHA. It refuses
missing, expired or mismatched artifacts rather than accepting older or PR
review-only artifacts, and rechecks the certified ref before publishing the
verified directory. The 10 delivery regression tests use synthetic API and ZIP
fixtures. This helper does not load, tag or start a Docker image, modify live
configuration, change any Invoice guard, or replace the active deployment script.
No additional credentials are provisioned. Actual deployment integration remains
subject to review and the official staging image being available.

## Optional delivery integration (candidate; OFF by default)

The deployer source now has one explicit DEV-only choice, `CST_DEV_CI_IMAGE_DELIVERY`.
Unset/false retains the existing local Docker build. True calls the official
artifact fetcher and prepares a verified candidate without building locally.
Invalid settings or missing/mismatched official archives fail closed; a failed
CI-image delivery never silently falls back to the local build.

Only the Docker build is replaced. Existing VPS installation, typecheck,
application regressions, exact checkout, Invoice source pin, Compose preflight,
private credential injection, health checks and rollback remain unchanged.
The prepared image must match the verified archive's portable rootfs layer IDs,
runtime configuration and five exact source files. A daemon manifest/index ID
is not treated as the portable configuration digest. All service mutations
remain in the original deployer. No review-only image may be deployed.

The hosted CI producer also removes its unique temporary build tag and reloads
the archive on the ephemeral runner, then checks the loaded image. This is a
real image round-trip, not a live VPS release. Eleven new synthetic tests cover
loaded configuration and deploy-branch selection. The original Invoice source
pin tests are retained unmodified and rerun.

Operational enablement requires a reviewed, certified release, a successful
exact-SHA official staging image and authenticated delivery verification. The
existing live environment and timer remain unchanged by this source candidate.
No writer activation, finance approval, credentials or PROD deployment is part
of this work. Do not interpret a CI-image success as Issue238 QA or invoice PASS.

## Slow artifact transport: resumable transfer

Measurements on 11 December 2026 from the DEV VPS showed about 36-37 KB/s
for both the small Actions bundle and the official 174456977-byte image ZIP,
while the GitHub homepage response was much faster. An ordinary authenticated
Range request to the official artifact endpoint returned HTTP 206 with exact
Content-Range and Content-Length. This identifies a slow artifact delivery
path, not an application or Finance regression.

The fetcher now retains one private partial artifact in
/var/cache/cst-customer-portal-dev-ci-image, keyed by official artifact ID and
published ZIP SHA-256. A bounded attempt downloads sequential 1 MiB ranges,
checks the status, range, total size and body length, and saves progress after
each complete chunk. A subsequent authorized attempt resumes that same artifact.
The cache is locked, rejects unsafe files, and removes stale artifact parts.
No partial artifact is published or loaded. Final SHA-256 and all existing
staging, source, loaded-image and certified-ref checks still apply. Corrupted
complete caches are discarded. No new credentials or signed URLs are stored.

This change prevents restarting a large download from byte zero; it does not
increase the underlying network speed. The 200-second per-attempt budget leaves
time for existing deployment checks. At the measured throughput the first full
transfer still requires many bounded attempts or a suitable transfer window.
The 17 new synthetic transfer cases and 10 existing fetch regressions passed.
A live acceptance using the exact official artifact validated two successive
65536-byte HTTP 206 ranges with intentional interruption and resume; scratch
files were removed. That is real resume evidence, not a completed image or
successful image-based rollout. No change to active delivery mode, Finance,
credentials, or PROD was made.
