# GOD-X phase 1 engineering review

Baseline 570ffd470ac253205c774830d1eda4cece531001. Verified archive against Git tree cb9a41f0. Reviewed the repository inventory, release, architecture and security documents, schema, build manifest, tests and selected runtime paths. This is an implementation review, not a certification or a line-by-line audit.

## Boundaries and priorities

* React 19 and Vite share Express with authenticated routes. AgentCommandView and MultiAgentContext already coordinate eight specialist definitions. Preview fixtures must stay distinct from measured results. Firestore stores workspace data while the active mission map and cancellation controllers are process-local. A restart or a second Cloud Run instance requires durable ownership, leases and idempotent event processing before distributed work.
* PostgreSQL owns operational policy, Sentinel, Kaggle, Quantum Shield and Digital Core records. The single checked-in migration covers only a subset of the 24 Drizzle tables. Bootstrap an empty test database from the schema. Production needs separately reviewed migrations and restore rehearsal. The existing Drizzle config lacks the application port setting and explicitly disables SSL. Keep it out of production provisioning.
* PR #1 is open and draft. It changes production KMS startup, heartbeat quotas, shared repair authorization and timeout retries. Preserve it for separate review. Main still has a managed software key path despite the docs. Require live KMS wrap/unwrap, restart, IAM denial and durable storage evidence before release. Verify App Check enforcement in staging separately from Firebase identity. No cloud credentials or device access needed here.
* VisionLearn diverges by 23 commits ahead and one behind. Reconcile server.ts, schema and shared routes against the final Gemini and security changes in a separate branch. Test tenant isolation, source permissions and deletion before enabling ingestion.
* Gemini's attempt signal stops at wrapper callbacks in Commander and askGemini. Pass it through the installed SDK and preserve cancellation through synthesis. External billing cancellation requires provider evidence. Training notebooks include floating pip upgrades. Freeze and evaluate them on a separate GPU environment before reporting any model results.

## Implementation sequence and gates

1. Reproduce on Node 22 and fresh local PostgreSQL. Run the baseline, fix verified regression causes, repeat tests, type check and bundle. Add only bounded Freefall diagnostics to measure real agent traces. No autonomous desktop tools.
2. After green CI and security review, put provider capability tests, abort, structured output, usage reservations and durable mission state behind the existing server adapters. Reject unsupported model IDs.
3. Require tenant-filtered retrieval, deletion, deduplication and citation tests before enabling persistent memory.
4. Require rights records and timestamped extraction evaluation for VisionLearn.
5. Expand specialist creation only after signed identities, budget reservation, per-run grants, cancellation and audit survive restart.
6. Require signed workers, explicit enrollment, revocation, isolation and emergency stop tests for NEXUS.
7. Version datasets, training environments and independent evaluation before model promotion.
8. Run experiments in isolation. Require external approval, benchmark improvement and tested rollback. Exclude policy changes.
9. Rehearse Windows installation, Cloud Run recovery, key rotation, load and cost limits. Require explicit approval before merge or deployment.
