# Release identity diagnostics and rollback gate

This diagnostic workflow is complementary to the existing Production Verify workflow and commercial operations runbook. Neither an HTTP 200 response nor a configured release marker is proof of deployed artifact integrity.

## Signals

- Availability: health, readiness, authentication capabilities and homepage. Transport failures, non-200 HTTP responses and invalid JSON fail the respective checks. Logs identify the probe and status, without printing response bodies.
- Release consistency: the separate main-branch check compares the reported runtime marker to the workflow commit. A mismatch can indicate intentional hold/rollback, a stale configured marker, or a different deployed artifact. It requires investigation; it does not initiate deployment or rollback.
- Build metadata: the Hostinger packaging step creates dist/release-provenance.json after packaging. A prior manifest is cleared before packaging preflight. A clean project checkout supplies the Git commit; a CI-only declaration is labeled separately. Modified checkouts or inspection failures cannot certify source identity. A CI mismatch or known modified/invalid checkout fails packaging.
- Configured marker status: missing, invalid, unverifiable, match, or mismatch. The legacy runtime marker is retained for compatibility. The diagnostic record does not expose arbitrary configured values.

The build metadata is not a signed artifact digest. Ignored files, generated assets, dependencies, runtime configuration and the actual deployed bundle are not independently attested by Git status. A successful source CI or this manifest alone cannot certify production.

## Release and rollback

1. Record the currently active, independently identified Hostinger deployment and the approved rollback artifact before release. Compare the actual source/build record with the reported runtime marker.
2. Require exact-candidate CI, independent technical review, approved DEV runtime evidence and applicable Owner authorization. Do not deploy a failed build or reuse its old output directory.
3. After the authorized deployment, verify artifact identity, release marker and availability separately, then complete the existing commercial release checklist.
4. If a marker differs, inspect Hostinger deployment/build evidence and configuration; do not relabel an artifact to make monitoring pass. If availability or business regression fails, stop promotion and use the separately authorized known-good rollback procedure.
5. Recheck availability and actual artifact identity after rollback; a deliberate rollback may remain behind main. Record the discrepancy until reconciled. No automatic rollback, data repair, or finance activation is introduced here.
