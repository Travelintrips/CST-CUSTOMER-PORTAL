# CP-009 production monitoring

Source-only; do not dispatch production workflows or execute production probes for this PR. Existing scheduled monitoring is unchanged until separately approved merge/deployment.

- Availability and main release drift remain separate jobs. Core availability checks liveness, readiness, database connectivity, production environment, auth capabilities (not real login) and homepage. Storage degradation is explicitly reported but does not make core auth unavailable.
- Release verification compares health, readiness and release-info to the same expected full SHA on every snapshot, requires three consecutive successful snapshots with private storage, and rechecks after existing smoke tests. Mixed release IDs fail the gate. This is sampled evidence, not proof that every replica matches.
- The shared monitor uses GET, no redirects, no cache, bounded response sizes and timeouts; logs status and validated SHA only, not remote response bodies. Existing post-deployment negative auth/webhook tests remain separate and were not run.
- Runtime operational scheduler clears pending startup callbacks on stop; existing enablement and cadence are unchanged. Recovery drill residue must be explicitly zero. No worker is started by this patch.
- The monitor reports drift but does not deploy, repair production release markers, change DB, or send notifications. Actual production build identity, TLS database connectivity, malware scanner, OTP, shared-table RLS, GL and end-to-end production behavior require separate approved verification.
- CI uses synthetic fixtures only. The release gate remains HOLD until evidence is reviewed.
