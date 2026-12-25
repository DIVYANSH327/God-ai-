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

## Integration shortlist

Screened upstream GitHub descriptions, licensing and activity on 2026-12-25. These are engineering priorities, not approved dependencies. Recheck release provenance, transitive dependencies, data routing and individual model licenses at adoption. Repository activity alone does not establish maintenance quality.

| Repository | License signal | Decision and validation |
|---|---|---|
| [Freefall](https://github.com/walidboulanouar/freefall) | MIT | Integrated 0.3.1 timing format. No installer or MCP control. Retest against clock.py on upstream changes. |
| [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js) | Apache-2.0 | First pilot. Correlate mission, model, audit and DB latency. Exclude prompts and tenant identifiers, cap trace retention and sampling cost. |
| [pgvector](https://github.com/pgvector/pgvector) | PostgreSQL-style | First memory pilot. Check managed extension support. Compare tenant-filtered keyword retrieval against hybrid recall, p95 and index memory. |
| [Promptfoo](https://github.com/promptfoo/promptfoo) | MIT | Offline regression experiments on redacted fixtures. Disable external providers by default and cap API spend. |
| [LangGraph JS](https://github.com/langchain-ai/langgraphjs) | MIT | Spike resumable agent checkpoints only if existing Commander cannot handle replay. Keep authorization outside the graph. |
| [Temporal TypeScript](https://github.com/temporalio/sdk-typescript) | MIT SDK | Alternative for long-running workflow recovery. Requires workers and a service. Compare kill/restart and duplicate billing tests before choosing either orchestrator. |
| [LiteLLM](https://github.com/BerriAI/litellm) | Mixed, enterprise exceptions | Defer a separate credential-bearing proxy until multiple providers justify maintenance. Measure streaming abort and usage accuracy. |
| [Ollama](https://github.com/ollama/ollama) | MIT runtime | Evaluate private local inference with allowlisted endpoints and models, bounded concurrency and memory. |
| [vLLM](https://github.com/vllm-project/vllm) | Apache-2.0 | Consider for isolated GPU serving after measuring tokens per second and cost against managed models. |
| [Docling](https://github.com/docling-project/docling) | MIT | Use isolated Python workers for licensed PDF structure and provenance. Enforce size, time and page limits. |
| [Whisper](https://github.com/openai/whisper) | MIT | Evaluate consented Hindi and English timestamp accuracy and GPU minutes per audio hour. |
| [LightRAG](https://github.com/HKUDS/LightRAG) | MIT | Defer graph extraction until measured multi-hop gains justify extra calls and tenant-scoped deletion complexity. |
| [Ragas](https://github.com/vibrantlabsai/ragas) | Apache-2.0 | Evaluate citation quality against human labels. Track judge bias and cost. |
| [OpenHands](https://github.com/OpenHands/OpenHands) | MIT core | Defer execution. Require isolated disposable workspaces, reviewed patches and no production credentials. |
| [OPA](https://github.com/open-policy-agent/opa) | Apache-2.0 | Shadow-test decisions against Digital Core. Deny on unavailable policy service before any enforcement migration. |
| [gVisor](https://github.com/gvisor/gvisor) | Apache-2.0 | Evaluate Linux worker isolation and syscall compatibility separately from Windows. Measure overhead. |
| [Ray](https://github.com/ray-project/ray) | Apache-2.0 | Defer cluster operations until queue throughput justifies an isolated compute plane. Never expose a scheduler publicly. |
| [Axolotl](https://github.com/axolotl-ai-cloud/axolotl) | Apache-2.0 | Pin PEFT, CUDA and trainer versions in an offline Foundry worker. Require licensed data and held-out evaluation. |
| [MLflow](https://github.com/mlflow/mlflow) | Apache-2.0 | Pilot private experiment lineage after dataset versioning. Budget artifact storage and restrict model loading. |

## Reproduction and use

Use Node 22.22.0 and Bun 1.5.0 for frozen installation. Run bun install --frozen-lockfile. Provision an empty disposable PostgreSQL 16 database per job. Set NODE_ENV=test, SQL_HOST=127.0.0.1, SQL_PORT=55432, SQL_USER=godx_test, SQL_DB_NAME=godx_test and SQL_PASSWORD from the disposable instance. Leave SQL_SSL_MODE unset so subprocesses use their environment-specific defaults. Do not reuse production credentials or .env files.

Run node scripts/init-test-db.mjs once, then npm test and npm run test:python. Run npm run lint and npm run build with NODE_ENV unset. The workflow provisions PostgreSQL on Linux and has no deployment step. Windows CLI specification tests do not replace a Windows host run.

In a signed-in workspace, open Agent Command Center and expand Freefall. Select an authorized Freefall JSONL session containing timing events. The browser accepts up to 2 MiB, 20,001 lines and 1,000 timing rows. Only the eight numeric or null clock fields are submitted. Invalid or negative times reject the import. Input is user-supplied and unverified. It never authorizes an action.

The POST /api/agents/freefall/diagnostics route shares the ten-per-minute mission quota and requires verified identity and emergency-stop clearance. Coverage counts observations. Latency computes nearest-rank median and p95 and compares only fully observed stages. Total ends at dispatch. An audit write must succeed before results are returned. Both specialists use zero model tokens and have no shell, file, device or external-provider tools. No raw trace or report is persisted by the route. The upstream Python Telemetry and ActionTiming classes were used to generate a synthetic compatibility record. No live desktop session was exercised.

Rollback by reverting the branch commits. No production schema migration, new runtime package, external agent installation or deployment is part of this change.

## Local verification record

Linux x64, Node 22.22.0 and PostgreSQL 16.16 on loopback. Direct git transport failed TLS verification. The GitHub archive matched the API tree exactly. Local installation used individual registry tarballs verified against bun.lock because the npm client could not establish trust. Bun 1.5.0 accepted the unchanged lock in frozen lockfile-only mode. A clean hosted workflow run is still required.

* Baseline using node --import tsx --test yielded 206 passes, eight failures and two skips. The historical 37 failures did not reproduce. Seven failures arose from inherited SQL_SSL_MODE=disable in production subprocesses. The CLI timeout fixture also failed under concurrent load. The original tsx CLI itself could not create a Unix IPC socket in this environment.
* Bounded file concurrency and the Node loader passed the existing checks on rerun. A subsequent run exposed a race between printing readiness and registering SIGINT. The CLI now registers listeners first. The new emergency-stop test fixture was corrected to use the actual engaged field.
* Final npm test yielded 218 passes, zero failures and two skips out of 220. Live Gemini streaming and the Cloud SQL socket test were skipped. All seven Python tests passed. TypeScript and the Vite production bundle passed. Vite warned about large chunks and future native configuration loading.
* No real Gemini charges, live KMS verification, native Windows run, browser interaction test, Firebase emulator run or production rollout. Keep the phase gate open until cloud controls, PR #1, platform validation and CI evidence have been reviewed.

## Integration verification on 2026-12-25

The verification branch combines diagnostics 3624dc7 and security PR #1 e45c149. Neither source branch was changed. The notes above describe the earlier diagnostics-only revision. The combined revision removes the production software key fallback. Its managed startup test now sets a Cloud SQL socket path and checks that missing KMS configuration stops startup before database access. This exercises the configuration guard without a live cloud socket.

Tested tree 7b8b13044102d372c0badf419cb7cf47c34ccee8 on Linux, Node 22.22.0 and dedicated PostgreSQL 16.16. Of 221 Node tests, 220 passed, zero failed and only the live Gemini streaming probe was skipped. Seven Python tests, TypeScript and Vite production build passed. The seven Windows and Freefall smoke cases passed on Linux. The workflow includes a native Windows job which still needs hosted evidence.

Release gates remain open. On a staging project, verify Cloud KMS wrap and unwrap across a restart and denial on missing IAM access. Verify real Cloud SQL transport and persistent state. Register the Firebase web app with App Check, coordinate browser token handling and API verification, and check rejection of missing and invalid tokens separately from user authentication. Confirm live Gemini streaming with a capped test account. Do not infer any of those results from local tests.
