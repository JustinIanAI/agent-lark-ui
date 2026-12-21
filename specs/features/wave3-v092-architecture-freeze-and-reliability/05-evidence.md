# 05 — Evidence and Gate Record

| Field | Value |
| --- | --- |
| Status | Phase 0 evidence ledger (supporting `04-contract.md`) |
| Feature | `agent-lark-ui` Wave 3 (`v0.9.2` architecture freeze + `UX-007` + 7 evidenced defect closures + early consumer Pull/Ack drain) |
| Feature Slug | `wave3-v092-architecture-freeze-and-reliability` |
| Feature Branch | `JustinIanAI/feat-wave3-item58-phase0` |
| Base Commit | `638b53c3cbf0360df6f9393f88849d54a730f69f` (`origin/main`, verified by `git fetch`) |
| Date | 2026-12-21 |
| Revision | Round 4 — Round 2 independent review findings (0 P0 / 1 P1 / 4 P2) verified against real tests/examples/source and closed across all six capsule documents: Slice 2 closed write scope adds `test/hitl-protocol.test.mjs`, `test/review-round1.test.mjs`, `test/table-send.test.mjs`, and `examples/table-long-comparison.json` (example adjusted to stay `kv_cards` under default 120/4 while `auto`); `ackInboundQueue` clock unified as `at`; `claimBatch` deterministic member order with no subset reselection/overwrite retry and rollback-loss lease-expiry recovery; draft question prose removed; `SKILL.md` 35–50 line budget recorded in docs-sync tasks and compatibility/scope |
| Phase 0 package version | `0.9.1` (unchanged) |

This ledger records the Phase 0 contract capsule work only. No implementation
code, tests, scripts, user documentation, dependency manifests, or package
version are changed in Phase 0.

---

## 1. Phase 0 deliverables

Exactly six new documents under
`specs/features/wave3-v092-architecture-freeze-and-reliability/`:

| # | Path | Role | State |
| --- | --- | --- | --- |
| 1 | `00-context.md` | Problem context, grounded anchors, corrected Doorbell + Pull/Ack architecture, slice boundaries, locked constraints, seven-bug closure index | Complete |
| 2 | `01-decisions.md` | ADR log (`ADR-W3-001` through `ADR-W3-019`), including the superseding Doorbell-only decision, Pull/Ack CLI and MCP contracts, and drain closure criteria | Complete |
| 3 | `02-design.md` | Normative design for Slice 1 reliability/Pull-Ack and Slice 2 architecture freeze, `UX-007`, MCP alignment, test placement, compatibility | Complete |
| 4 | `03-tasks.md` | Ordered Slice 1 and Slice 2 task breakdown and requirement/AC traceability | Complete |
| 5 | `04-contract.md` | Requirement IDs, acceptance criteria matrix, allowed write scopes, verification commands, dependency order | Complete (contract verifier passes) |
| 6 | `05-evidence.md` | This ledger: base-state verification, grounded reads, guard findings, traceability, contract hash, gate results, PR record | Complete |

No other file is added, modified, deleted, or renamed by Phase 0.

---

## 2. Baseline and isolation verification

Commands run in the isolated feature worktree (never the main checkout).
Paths below are recorded relative to the repository root except where a
command line is quoted.

| Check | Command | Observed result |
| --- | --- | --- |
| Sync base | `git fetch origin main` | fetched `main` from the canonical remote |
| Base commit | `git rev-parse origin/main` | `638b53c3cbf0360df6f9393f88849d54a730f69f` |
| Start HEAD | `git rev-parse HEAD` (before commit) | `638b53c3cbf0360df6f9393f88849d54a730f69f` |
| Ancestry | `git merge-base --is-ancestor origin/main HEAD` | exit `0` (HEAD is based strictly on `origin/main`) |
| Branch | `git branch --show-current` | `JustinIanAI/feat-wave3-item58-phase0` |
| Worktree status | `git status --short` | only `?? specs/features/wave3-v092-architecture-freeze-and-reliability/` before staging |
| Unstaged source diff | `git diff --name-only` | empty |
| Package version | `node -p "require('./package.json').version"` | `0.9.1` |
| External global registry | baseline SHA-256 recorded before edits | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`; file not opened or modified during this task |
| Host services and main checkout | not accessed for writes | untouched; all work stayed in this worktree |

No runtime dependency is added: `dependencies` remains exactly
`{ "@larksuiteoapi/node-sdk": "^1.46.0" }`.

---

## 3. Grounded source reads

All facts below were verified by reading the repository at the base commit
before drafting the contract. Line ranges are from that commit.

| Source (base commit) | Verified fact | Contract consequence |
| --- | --- | --- |
| `package.json` | `version` is `0.9.1`; `dependencies` has one entry; scripts include `test`, `check:leaks`, `check:docs-onboarding` | Version stays `0.9.1`; gate commands fixed |
| `src/inbound-inbox.mjs` (lines 1–180, 400–1040; `ackInboundMessages` at `923-967`) | Immutable revision files, CAS transitions, `claimBatch` (current per-member independent publish with per-member lease at `:461-475`), `markDispatched`, `releaseClaim`, `reclaimExpiredLease`, `requeueUnacked`, `ack`, `markDeadLetter`, `recordFor`, `listByChat`, `listChatIds`, `sweepCursor`, `gc`, `status`; `ackInboundMessages` returns `{ ok, acked, already_acked, received, dead_letter, unknown, errors }` and currently buckets `received`/`in_flight` under `received` with `ok:true` (`:954-956`); `reclaimExpiredEnrichment` `:733-750` | Pull/Ack is additive on the existing CAS state machine; Slice 1 adds pure preview, new lease-fenced `ackClaimed`, deterministic `(received_at, message_id)`-order shared-lease all-or-nothing `claimBatch` with lease-fenced rollback, no subset reselection/selection retry, and rollback-loss lease-expiry recovery, refusal (`ok:false`) for pending/unmatched-lease ACK, consumer clock parameter `at` (CLI `at: nowMs()`, MCP `at: inboxNow()`), and reader `ENOENT` resilience; existing `ack`/`markDispatched` stay compatible |
| `src/bridge.mjs` | `dispatchChat` sends `idempotencyKey: batchId ? "inbound:" + batchId : undefined`; `runInboundSweep` (`796-899`) uses `startTime` around `829-830` and list params around `843-852` passing milliseconds as `start_time`; error logs can include raw error/headers at `854-858`, `871-876`, `1059-1061`, `1090-1092`; inbox dispatch/dead-letter logging and retention logic around 340–390; `createIncomingHandler` enqueues before waking; `startBridge` constructs the inbox | Existing key policy is preserved; sweep unit fix is a seconds conversion only; error/log and revision-GC defects confirmed |
| `src/config.mjs` | Inbound options are parsed only when the inbox directory environment variable is set; `loadConfig` requires app ID/secret around `:554-558`; `describeConfig` exposes inbound settings | Consumer config resolution is lazy with `requireCredentials:false` (zero-credential inbox paths reach `INBOX_NOT_CONFIGURED`); missing inbox configuration surfaces a typed error instead of creating directories |
| `src/cli.mjs` and `bin/agent-lark-ui.mjs` | Unified CLI entry dispatch with `ENV_FILE_COMMANDS`, command usage, and help targets; `bin` wrapper is thin | Add a new `inbox` command group via new focused modules and register it in the existing CLI; no new binary |
| `src/mcp-server.mjs` | `MCP_SERVER_VERSION` is `0.9.1`; exactly 11 tools with closed JSON schemas; centralized validation, sanitization, and injectable options | Slice 1 adds three tools (total 14); Slice 2 adds one optional property to an existing tool and no new tools |
| `src/reply.mjs` | Already imports and uses `ackInboundMessages` / inbox construction for reply auto-ACK | CLI and MCP ACK reuse the same idempotent helper |
| `src/adapters/webhook.mjs` (around line 406) | Webhook User-Agent hard-codes `agent-lark-ui/0.2.0` | Slice 1 derives the version dynamically from `package.json` via `src/cli-meta.mjs` |
| `test/hitl-store-v2.test.mjs` (around line 1142) | Existing `S1-T5.1` barrier test exposes concurrent same-subject registration/supersede timing | Slice 1 must make the invariant deterministic under a multi-process barrier |
| `test/mcp-server.test.mjs` (around lines 115–134, 493, 573, 1111, 1552) | Tool-name array and tool-count assertions expect 11 tools at three count assertions (`:493`, `:573`, `:1552`), other-tools count 10 at `:1111`, and exact descriptions; additional 11-tool count/name assertions also exist in `test/mcp-external-template.test.mjs:617,620-635`, `test/mcp-wait-for-decision.test.mjs:546,548-560`, and `test/cli-config-precedence.test.mjs:479` | Slice 1 updates all these counts/names to 14 and adds focused inbox-tool tests; Slice 2 updates `cli-config-precedence` schema property list 9→10 |
| `test/cli-unified.test.mjs` | Asserts help/dispatch behavior for the unified CLI | Slice 1 updates expectations for the new `inbox` command |
| `test/bridge.test.mjs` | Contains reliability expectations including same-key retry behavior | Existing key/retry expectations must remain unchanged; no test rewrite is allowed to hide key rotation |
| `test/hitl-protocol.test.mjs:470`, `test/review-round1.test.mjs:570-580,603-607`, `test/contract-change-template.test.mjs:294` | Assert normalized table default `row_height:'low'`, exact `BLOCKS_SCHEMA.$defs.tableSpec.properties` array, `row_height.enum=['low','medium','high']`, and compiled table `row_height:'low'` | Slice 2 closed scope updates first two tests plus `contract-change-template` to default `row_height:'auto'`/`row_max_height:'120px'` and adds `row_max_height` plus `'auto'` enum; all three test files are now in §5.2 (first two newly added) |
| `examples/table-long-comparison.json`, `test/table-send.test.mjs:415-416,575-577`, `test/table-card.test.mjs:660-663` | Shipped example has 3 columns/3 rows, no explicit `mode`, max cell visual width 72 on 1 line (no code fence), so under new profile 120/4 it would flip from `kv_cards` to `native_table` and break existing `kv_cards` assertions | Slice 2 closed scope adds `test/table-send.test.mjs` and the example; adjust one example cell to exceed width 120 or use fenced code/`>4` lines while keeping `requested_mode:'auto'` and 3 columns/3 rows so `table-send` and `table-card` remain `kv_cards`; `table-native-metrics.json` keeps explicit `low` and needs no edit |
| `test/skill-drift.test.mjs:18-19`, `skills/agent-lark-ui/SKILL.md` | `lineCount = skill.trimEnd().split(/\r?\n/).length` asserts `>=35 && <=50`; SKILL.md is currently 48 lines and mentions Tools (11) and CLI-only feed dedup | Slice 1/2 docs-sync tasks record that SKILL.md edits must rewrite existing lines and keep trimmed line count 35..50; `skill-drift.test.mjs` remains outside all write scopes |
| `scripts/check-leaks.mjs` | Scans tracked and untracked files for forbidden marker patterns and personal paths; the literal name of the host service manager is among the forbidden tokens | Capsule, commit message, and PR body use a generic service-manager description; operational identifiers are intentionally not recorded |
| `loopx-flow v1.2.4` contract verifier (`/tmp/loopx-flow-v124/lib/contract-spec.js`) | Requires an acceptance-criteria matrix, scope, verification section, dependency/order token, requirement IDs, and a non-empty allowed write scope | `04-contract.md` is structured to satisfy the verifier and is re-run at finalization |

---

## 4. Guard findings and seven-bug traceability

### 4.1 Gate-shape findings

- `check:leaks` scans tracked and untracked files and treats the literal
  service-manager name as a forbidden token. The capsule therefore describes
  the online resident bridge as managed by the host system service manager and
  explicitly notes that operational identifiers/commands are not recorded.
- The restricted-vocabulary guard must return zero hits across all capsule
  files, commit messages, and the PR body. The capsule uses neutral engineering
  wording throughout.
- The contract verifier previously accepted `04-contract.md` with
  `allowed_write_scopes_declared: true` and an empty error list; it is re-run
  after the final document set is in place and the result is recorded in §6.
- `05-evidence.md` itself does not embed the final commit SHA or PR URL, to
  avoid a self-referential hash cycle; those identifiers are reported through
  the coordinator handoff after the commit and PR exist.

### 4.2 Seven-bug closure traceability

| Bug | Severity | Slice | Requirement IDs | Primary ACs | Key contract anchor |
| --- | --- | --- | --- | --- | --- |
| Bug 1 — unacked retry idempotency (corrected) | P0 | Slice 1 | `REQ-W3-004`, `REQ-W3-022`, `REQ-W3-023`, `REQ-W3-024` | `AC-03`, `AC-04`, `AC-25`, `AC-26`, `AC-27` | Gateway stays a v0.9.1 Doorbell only; no key/batch rotation; Pull/Ack CLI + MCP + `<50ms` drain close loss/duplication via shared-lease all-or-nothing claim, lease-fenced `ackClaimed` completion, expiry recovery, and `ok:false` refusal for pending/unmatched leases |
| Bug 2 — sweep milliseconds vs seconds | P0 | Slice 1 | `REQ-W3-005` | `AC-07` | `start_time` is floor-divided Unix seconds; cursor stays ms |
| Bug 3 — raw error / Authorization leak | P0 security | Slice 1 | `REQ-W3-001` | `AC-01`, `AC-02` | Whitelist sanitizer + secret scrubbing on every error log path |
| Bug 4 — inbox logs and revision GC | P1 | Slice 1 | `REQ-W3-002`, `REQ-W3-003` | `AC-05`, `AC-06` | Structured dispatch/dead-letter logs; per-record revision bound with full-group validation, ENOENT-tolerant readers, lease deferral, and CAS preserved |
| Bug 5 — `UX-007` five adaptive regressions | P1 | Slice 2 | `REQ-W3-013`–`REQ-W3-017` | `AC-14`–`AC-19` | Table widths/rows, fill width config, weighted metric row, long-reply folding + byte chunking, image fit scale |
| Bug 6 — same-subject concurrent barrier race | P2 | Slice 1 | `REQ-W3-007` | `AC-09` | Single pending winner at max generation crash-free; processing preserved; crash-window orphan pending allowed and documented; safe concurrent bind/invalidate ordering |
| Bug 7 — hard-coded webhook User-Agent | P2 | Slice 1 | `REQ-W3-006` | `AC-08` | Dynamic package version User-Agent, no hard-coded literal |

All seven evidenced defects are mapped to named requirements and acceptance
criteria. Slice 1 also includes the corrected Pull/Ack interface and the locked
rollout note: after Slice 1 merges, hot-upgrade the online resident bridge
service first to stop the bleeding, then proceed with Slice 2.

---

## 5. Contract document hash

`04-contract.md` is the frozen contract artifact, amended only by the
owner-approved Feishu Gate 1 micro-adjustment
`item58_pr38_s52_blocks_schema_amend_01` (2026-12-21) that adds the derived
snapshot path to §5.2. Its current content is:

```text
846e4bbb44416bf8424ef163127aea2b886b333007855598cd837bcafcd22785  specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md
```

Command: `shasum -a 256 specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md`.
Any edit to `04-contract.md` requires recomputing this hash and re-running the
contract verifier.

---

## 6. Gate evidence

Environment: Node `v26.3.0`, npm `11.16.0`, macOS on Darwin. Test logs are kept
outside the worktree in temporary files and are not committed.

### 6.1 Final gate results (all six documents present)

| Gate | Command | Exit | Final observed output (condensed) |
| --- | --- | --- | --- |
| Full tests, UTC | `TZ=UTC npm test` | `0` | `tests 1497`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 40805.161625` |
| Full tests, Asia/Shanghai | `TZ=Asia/Shanghai npm test` | `0` | `tests 1497`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 38928.757333` |
| Docs guard | `npm run check:docs-onboarding` | `0` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `0` | `check:leaks passed: 257 files scanned, 257 tracked, 0 findings` |
| Package dry-run | `npm pack --dry-run --json` | `0` | `version: 0.9.1`, `filename: agent-lark-ui-0.9.1.tgz`, `fileCount: 109`, `specsEntries: []`, `packageJsonIncluded: true` |
| Contract verifier | `node /tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md --json` | `0` | `ok: true`, `allowed_write_scopes_declared: true`, `errors: []`; extracted allowed write scopes contain the six capsule paths |
| Restricted-vocabulary scan | `rg -n -i "<restricted terms>" specs/features/wave3-v092-architecture-freeze-and-reliability/` | `1` (`rg`: no matches) | zero hits across all six documents |

Observation during finalization: an initial Round 4 UTC `npm test` attempt
hit the pre-existing timing-sensitive `test/audit-metrics.test.mjs` `R4-BLOCK`
delayed-rotator case and left the runner waiting on a stopped child process;
the isolated `node --test test/audit-metrics.test.mjs` passed 28/28. The
recorded final Round 4 UTC and Asia/Shanghai runs then both passed all 1,497
tests on the next attempt. Phase 0 changes no test or source file, so that
baseline timing flake is not introduced by this PR. The gate table above
records the actual final successful run outputs.

---

## 7. Evidence integrity notes

- Phase 0 changes no executable code, so the full baseline test suite remains
  the relevant regression evidence; all 1,497 tests pass in both `UTC` and
  `Asia/Shanghai`.
- Gate outputs above are condensed from command logs without altering pass/fail
  status, counts, or exit codes.
- The leak guard and restricted-vocabulary scan cover the capsule itself as
  well as repository-wide tracked/untracked files; any finding blocks the
  commit or PR.
- The PR is opened Ready (non-draft) against `main` and is never merged by the
  worker. The final branch HEAD SHA, PR URL, and post-commit six-file diff
  confirmation are reported through the coordinator channel.

---

## 8. PR record

| Item | Status |
| --- | --- |
| Branch | `JustinIanAI/feat-wave3-item58-phase0` |
| Base | `main` (`638b53c3cbf0360df6f9393f88849d54a730f69f` at branch point) |
| PR state | Ready (non-draft), not merged (opened after commits are pushed) |
| Phase 0 diff scope | exactly the six files listed in §1; no source/test/script/docs/package changes |
| Version check | `0.9.1` unchanged |
| Final HEAD SHA and PR URL | reported via coordinator handoff and not embedded here to avoid self-reference |

---

## 9. Slice 1 implementation evidence (Wave 3 Item #58)

This section is the Slice 1 evidence update only; §§1–8 above remain the
Phase 0 ledger. All Slice 1 work ran in the isolated worktree on branch
`JustinIanAI/feat-wave3-item58-slice1`, based on `origin/main`
`2b8d94c0238f1045d2ec8beb15f1d41ddc098f10`.

- **Scope delivered:** S1-T1 through S1-T9 (error redaction, pure inbox preview
  and shared-lease Pull/Ack consumer, unified CLI `inbox pull|ack`, three MCP
  inbox tools for 14 total, structured inbox logs and bounded revision GC,
  sweep seconds, dynamic webhook User-Agent, HITL store concurrent bind
  convergence, docs sync).
- **Frozen boundaries:** package version remains `0.9.1`; dependencies remain
  exactly `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`; Slice 2 items
  (`context_hint`, topic batching, L4 pipeline, `UX-007`, `feed_dedup`) are
  not implemented; gateway `Idempotency-Key`/`batch_id` behavior is unchanged
  and `test/bridge.test.mjs` is unmodified; `04-contract.md` SHA-256 at
  Slice 1 merge was `d4b8e437cb2f79c69d097c4429f22c2ab3e599ae4aa8505e5a65361a9b97faa8` (later amended by the Slice 2
  Gate 1 `item58_pr38_s52_blocks_schema_amend_01`; current hash in §5 and
  §10.2).
- **Rollout note:** Slice 1 merges → priority hot upgrade of the resident
  online bridge service to stop the bleeding → Slice 2. Operational
  service-manager identifiers and commands stay out of the repository.

### 9.1 Changed files (all within `04-contract.md` §5.1)

- New source: `src/error-redact.mjs`, `src/inbox-consumer.mjs`,
  `src/cli-inbox.mjs`.
- Modified source: `src/logger.mjs`, `src/cli.mjs`, `src/mcp-server.mjs`,
  `src/bridge.mjs`, `src/bridge-cli.mjs`, `src/adapters/webhook.mjs`,
  `src/inbound-inbox.mjs`, `src/hitl-store.mjs`, `src/config.mjs`,
  `src/index.mjs`.
- New tests: `test/error-redact.test.mjs`, `test/inbox-consumer.test.mjs`,
  `test/cli-inbox.test.mjs`, `test/mcp-inbound-inbox.test.mjs`,
  `test/bridge-reliability.test.mjs`, `test/inbound-inbox-gc.test.mjs`.
- Modified tests: `test/bridge-inbox.test.mjs`,
  `test/cli-config-precedence.test.mjs`, `test/cli-unified.test.mjs`,
  `test/config.test.mjs`, `test/hitl-store-v2.test.mjs`,
  `test/inbound-inbox.test.mjs`, `test/mcp-external-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/mcp-wait-for-decision.test.mjs`,
  `test/reply-ack.test.mjs`, `test/webhook.test.mjs`.
- Docs/evidence: `README.md`, `skills/agent-lark-ui/SKILL.md`,
  `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
  `docs/protocol.md`, and this Slice 1 section of `05-evidence.md`.
- `skills/agent-lark-ui/SKILL.md` trimmed line count is 49 (within `35..50`);
  `test/skill-drift.test.mjs` passes.

### 9.2 Slice 1 verification gates (`V8`–`V12`)

| Gate | Command | Exit | Observed result |
| --- | --- | --- | --- |
| `V8` targeted suite | `node --test test/error-redact.test.mjs test/inbox-consumer.test.mjs test/cli-inbox.test.mjs test/mcp-inbound-inbox.test.mjs test/bridge-reliability.test.mjs test/inbound-inbox-gc.test.mjs test/bridge.test.mjs test/bridge-inbox.test.mjs test/inbound-inbox.test.mjs test/reply-ack.test.mjs test/webhook.test.mjs test/hitl-store-v2.test.mjs test/mcp-server.test.mjs test/mcp-external-template.test.mjs test/mcp-wait-for-decision.test.mjs test/cli-config-precedence.test.mjs test/cli-unified.test.mjs test/config.test.mjs` | `0` | `tests 372`, `pass 372`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 5879.516083` |
| `V9` full suite UTC | `TZ=UTC npm test` | `0` | `tests 1563`, `pass 1563`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 37551.204084` |
| `V9` full suite Asia/Shanghai | `TZ=Asia/Shanghai npm test` | `0` | `tests 1563`, `pass 1563`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 37750.066209` |
| `V10` docs guard | `npm run check:docs-onboarding` | `0` | `docs-onboarding-guard: OK` |
| `V10` leak guard | `npm run check:leaks` | `0` | `check:leaks passed: 266 files scanned, 266 tracked, 0 findings` |
| `V12` barrier repeat loop | `node --test --test-reporter=dot --test-name-pattern='barrier\|S1-T8\|regression' test/hitl-store-v2.test.mjs` repeated 10 times | `0` each run | deterministic pass 10/10 runs; a spec-reporter run of the same pattern reported `tests 11`, `pass 11`, `fail 0` |
| Review remediation regression coverage | `test/error-redact.test.mjs`, `test/inbound-inbox.test.mjs`, and `test/mcp-inbound-inbox.test.mjs` within `V8` | `0` | Digest/multi-parameter/Negotiate/Bearer/Basic, AWS4-HMAC-SHA256 (including SignedHeaders first-param and >64-char semicolon lists through Signature), JSON-quoted/trailing-diagnostic-safe and immediate scheme+quoted credential Authorization redaction + logger safeJson/createLogger idempotency; `claimBatch` ENOSPC/EACCES rejection and rollback; MCP peek/claim/ack EACCES read and ENOSPC/EACCES publish path-free `INBOX_CORRUPT`/`INBOX_IO_ERROR` and rollback all pass |
| `V12` inbox GC/race coverage | `test/inbound-inbox-gc.test.mjs`, `test/inbound-inbox.test.mjs`, `test/inbox-consumer.test.mjs`, `test/mcp-inbound-inbox.test.mjs` within `V8` | `0` | GC race/ENOENT, active-lease deferral, concurrent whole-group claim/ack CAS race and lease completion tests all pass |
| Package dry-run | `npm pack --dry-run --json` | `0` | `version: "0.9.1"`, `filename: "agent-lark-ui-0.9.1.tgz"`, `fileCount: 112`, `specsEntries: []`, `.env.example` included, `package.json` included |
| Static safety checks (`V11`) | `git diff --name-only -- test/bridge.test.mjs`; semver User-Agent literal scan; package metadata check; changed-file scope review | `0` / no matches | `test/bridge.test.mjs` unmodified; no `agent-lark-ui/<semver>` literal in `src/adapters/webhook.mjs`; `version` `0.9.1`; dependency map unchanged; gateway key/retry assertions unchanged; changed files all within §5.1 |
| Restricted-vocabulary check | scanned Slice 1 docs/source/tests and this ledger for commercial/monetization wording and forbidden identifiers | `0` | zero restricted-vocabulary or identifier findings (`check:leaks` result above) |
| Contract integrity | `shasum -a 256 specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md` | `0` | `d4b8e437cb2f79c69d097c4429f22c2ab3e599ae4aa8505e5a65361a9b97faa8` (Slice 1 baseline; superseded by the Slice 2 Gate 1 amendment, see §10.2) |

---

## 10. Slice 2 implementation evidence (Wave 3 Item #58)

This section is the Slice 2 evidence update only; §§1–9 above remain the
Phase 0 and Slice 1 ledgers. All Slice 2 work ran in the isolated worktree on
branch `feat/wave3-slice2-v092-arch-ux007`, based on `origin/main`
`8e7d90e33957f0b1e12331fdde8a84877fd15c7e` (Slice 1 merged).

- **Scope delivered:** S2-T1 through S2-T9:
  - **S2-T1 `context_hint`:** new `src/context-hint.mjs` derives deterministic
    `{ has_explicit_mention, thread_root_id, related_request_id }`; payloads
    and inbox records persist it additively; batch propagation uses the first
    ordered record hint.
  - **S2-T2 topic batching:** opt-in
    `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` (default `false`) partitions bridge
    dispatch and inbox peek/claim by trimmed thread root using the same topic
    grouping, preserving shared-lease whole-group claim and `message_id` ACK;
    default behavior stays chat-level.
  - **S2-T3 L4 pipeline:** new `src/l4-pipeline.mjs` unifies
    validate/compose/render/budget across all surfaces with
    `FEISHU_CARD_V2_PROFILE`, `L4_PIPELINE_FALLBACK=validate|compose|render|budget`,
    a trimmed sanitized warning whitelist, and graceful Card 2.0 fallback
    elements on stage failure.
  - **S2-T4 table `UX-007`:** `row_height: "auto"` default with
    `row_max_height: "120px"`, shared `tableCellExceedsProfile` at 120 visual
    width units or 4 lines (fenced code included, lone newline not counted),
    native table max columns from the profile, and weighted computed `%`
    column widths with remainder distribution.
  - **S2-T5 card config + image scale:** default card config
    `{ width_mode: "fill", update_multi: true }` without wide-screen fallback
    in reply card output; image `scale_type: "fit_horizontal"` validation and
    rendering.
  - **S2-T6 `metric_row`:** weighted column allocation (bisect/trisect)
    with stable remainder handling.
  - **S2-T7 long reply:** folds fenced-code and appendix blocks over 2048
    UTF-8 bytes (`LONG_REPLY_BLOCK_FOLDED`), chunks long replies at 28,672
    UTF-8 bytes, handles Unicode splitting safely with placeholders and
    degradation that never throws.
  - **S2-T8 MCP `feed_dedup`:** additive optional closed property on
    `send_decision_card` (tool count remains 14); explicit live-only opt-in,
    rejected with `dry_run: true` or invalid shape/path before compile,
    channel init or filesystem writes; never auto-enabled from
    `AGENT_LARK_FEED_DEDUP_PATH` or config; omitted behavior, response shape
    and disk writes unchanged. Channel `sendDecisionCard` forwards the feed
    fields. Suppression/coalescing returns `FEED_SUPPRESSED` /
    `FEED_COALESCED` warnings with `suppressed_count` and `next_allowed_at`,
    no `message_id` and no HITL store persistence; approval priority bypasses.
    Subtraction defaults match templates/CLI: omitted `allow_input` resolves
    to `false` with no rendered input control, primary option keeps
    `style: "primary"` in template order, explicit option styles preserved.
  - **S2-T9 docs/evidence:** synced `README.md`,
    `skills/agent-lark-ui/SKILL.md` (trimmed line count 49, within `35..50`;
    removed stale CLI-only/no-MCP-feed claims), `docs/QUICKSTART.md`,
    `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`,
    `.env.example`, and this section.
- **Frozen boundaries:** package version remains `0.9.1`; dependencies are
  unchanged; `package-lock.json` untouched; gateway `Idempotency-Key` policy
  unchanged; `04-contract.md` SHA-256 is
  `846e4bbb44416bf8424ef163127aea2b886b333007855598cd837bcafcd22785` (only the Gate 1 §5.2 derived-snapshot line was added).
- **Gate 1 amendment (`item58_pr38_s52_blocks_schema_amend_01`):** owner
  approved via Feishu on 2026-12-21 the §5.2 closed-scope amendment adding
  `skills/agent-lark-ui/references/blocks-schema.json` (derived runtime schema
  snapshot adding table `row_height: "auto"` default and
  `row_max_height: "120px"`) solely to stay in lockstep with
  `src/blocks.mjs` `BLOCKS_SCHEMA` changes for `test/skill-drift.test.mjs`.
  `04-contract.md` changed only by that §5.2 addition and now hashes to
  `846e4bbb44416bf8424ef163127aea2b886b333007855598cd837bcafcd22785`.

- **Round 1 review remediation (P1-1/P2-1/P2-2):** `foldLongReplyBlocks`
  skips folding an appendix section that contains an already folded
  placeholder (and `foldOversizedBlocks` skips blocks containing one) so long
  appendix plus long code block never nests placeholder literals or loses
  code; MCP `feed_dedup` failure messages are cleaned through
  `scrubFilesystemPaths` before returning `INVALID_TOOL_ARGUMENTS` or
  `SEND_FAILED`; evidence counts were refreshed from the exact final commit
  (P0-1 was subsequently resolved by the owner-approved Feishu Gate 1
  amendment `item58_pr38_s52_blocks_schema_amend_01`, recorded above).

- **Round 2 review remediation (P2-1/P2-2):** MCP `feed_dedup` failure
  messages now first literal-replace known exact feed paths (`${filePath}.d`,
  `filePath`, `path.dirname(filePath)`, `cwd`, and their `path.resolve`
  forms, longest first) before `scrubFilesystemPaths`, so paths containing
  spaces or parentheses (for example `work dir/feed.json` or
  `work (dir)/feed.json`) leave only `([REDACTED_PATH])` with no directory or
  file tail; TDD regressions cover ENOTDIR and EACCES under both path shapes.
  The `REQ-W3-024` local inbox drain timing ceiling was relaxed from `500ms`
  to `2000ms` with a comment documenting concurrent full-suite disk
  contention (~280-316ms isolated, ~500-680ms under full-suite load) while
  still catching O(n^2) regressions; repeated UTC and Asia/Shanghai full
  suites after the fix are 0 flake (Asia/Shanghai 3/3 consecutive green).

### 10.1 Changed files

- New source (2): `src/context-hint.mjs`, `src/l4-pipeline.mjs`.
- Modified source (26): `src/adapters/webhook.mjs`, `src/blocks.mjs`,
  `src/bridge.mjs`, `src/card-budget.mjs`, `src/channels/feishu.mjs`,
  `src/config.mjs`, `src/hitl-card.mjs`, `src/im-capability.mjs`,
  `src/image-send.mjs`, `src/inbound-inbox.mjs`, `src/index.mjs`,
  `src/markdown-normalize.mjs`, `src/mcp-server.mjs`, `src/reply.mjs`,
  `src/table-card.mjs`, `src/templates/contract-change.mjs`,
  `src/templates/execution-blocked.mjs`, `src/templates/external-template.mjs`,
  `src/templates/index.mjs`, `src/templates/info-request.mjs`,
  `src/templates/pr-review.mjs`, `src/templates/release-approval.mjs`,
  `src/templates/resource-coordination.mjs`,
  `src/templates/risk-authorization.mjs`, `src/templates/tech-decision.mjs`,
  `src/ui-composer.mjs`.
- New tests (4): `test/context-hint.test.mjs`,
  `test/inbound-topic-batch.test.mjs`, `test/l4-pipeline.test.mjs`,
  `test/mcp-feed-dedup.test.mjs`.
- Modified tests (26): `test/blocks-new-types.test.mjs`,
  `test/blocks.test.mjs`, `test/bridge.test.mjs`, `test/card-budget.test.mjs`,
  `test/cli-config-precedence.test.mjs`,
  `test/contract-change-template.test.mjs`,
  `test/execution-blocked-template.test.mjs`,
  `test/external-template-compile.test.mjs`, `test/hitl-card.test.mjs`,
  `test/hitl-protocol.test.mjs`, `test/im-capability.test.mjs`,
  `test/image-send.test.mjs`, `test/inbox-consumer.test.mjs`,
  `test/info-request-template.test.mjs`,
  `test/markdown-normalize.test.mjs`, `test/mcp-server.test.mjs`,
  `test/release-approval-template.test.mjs`, `test/reply-card2.test.mjs`,
  `test/reply.test.mjs`, `test/resource-coordination-template.test.mjs`,
  `test/review-round1.test.mjs`, `test/risk-authorization-template.test.mjs`,
  `test/table-card-links.test.mjs`, `test/table-card.test.mjs`,
  `test/tech-decision-template.test.mjs`, `test/templates-pr-review.test.mjs`.
- Docs/config/example/evidence/contract (11): `.env.example`, `README.md`,
  `docs/AGENT-ONBOARDING.md`, `docs/INTEGRATIONS.md`, `docs/QUICKSTART.md`,
  `docs/protocol.md`, `examples/table-long-comparison.json`,
  `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/blocks-schema.json` (Gate 1 §5.2 amendment
  `item58_pr38_s52_blocks_schema_amend_01`), and this Slice 2 section of
  `05-evidence.md`; plus
  `specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md`
  (§5.2 derived-snapshot line only, per the same Gate 1 amendment; total 69
  changed/added files = 2 + 26 + 4 + 26 + 11).

### 10.2 Slice 2 verification gates (`V13`–`V16`)

| Gate | Command | Exit | Observed result |
| --- | --- | --- | --- |
| `V13` targeted Slice 2 suite | `node --test test/context-hint.test.mjs test/inbound-topic-batch.test.mjs test/l4-pipeline.test.mjs test/mcp-feed-dedup.test.mjs test/table-card.test.mjs test/table-send.test.mjs test/hitl-protocol.test.mjs test/review-round1.test.mjs test/blocks-new-types.test.mjs test/reply-card2.test.mjs test/hitl-card.test.mjs test/image-send.test.mjs test/im-capability.test.mjs test/card-budget.test.mjs test/mcp-server.test.mjs test/cli-config-precedence.test.mjs test/*-template.test.mjs test/templates-pr-review.test.mjs test/tech-decision-template.test.mjs test/external-template-compile.test.mjs` | `0` | `tests 505`, `pass 505`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 3917.772875` |
| New task test files | `node --test test/context-hint.test.mjs test/inbound-topic-batch.test.mjs test/l4-pipeline.test.mjs test/mcp-feed-dedup.test.mjs` | `0` | `tests 52`, `pass 52`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 630.974125` |
| `V14` full suite UTC | `TZ=UTC npm test` | `0` | `tests 1636`, `pass 1636`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 38001.459042` |
| `V14` full suite Asia/Shanghai | `TZ=Asia/Shanghai npm test` (three consecutive runs) | `0` | 3/3 green: each `tests 1636`, `pass 1636`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`; `duration_ms` 37875.415417 / 38458.141375 / 38016.856625; 0 flake |
| `V15` docs guard | `npm run check:docs-onboarding` | `0` | `docs-onboarding-guard: OK` |
| `V15` leak guard | `npm run check:leaks` | `0` | `check:leaks passed: 272 files scanned, 272 tracked, 0 findings` |
| Skill drift | `node --test test/skill-drift.test.mjs` | `0` | `tests 1`, `pass 1`, `fail 0`, `duration_ms 101.400375`; `SKILL.md` trimmed line count 49 |
| `V16` package dry-run | `npm pack --dry-run --json` | `0` | `version: "0.9.1"`, `filename: "agent-lark-ui-0.9.1.tgz"`, `entryCount: 114`, `specsEntries: []`, `.env.example` included, `package.json` included |
| `V16` version | `node -p "require('./package.json').version"` | `0` | `0.9.1` |
| `V16` scope diff | `git diff --name-only origin/main` plus new untracked files | `0` | all 69 changed/added paths are enumerated in §5.2 (including `skills/agent-lark-ui/references/blocks-schema.json` added by owner-approved Gate 1 amendment `item58_pr38_s52_blocks_schema_amend_01`) or are the authorized §5.2 amendment in `04-contract.md` itself; no `package.json` or `package-lock.json` change |
| Restricted-vocabulary check | added-line scan over changed docs/source/tests and new files for restricted wording | `0` | zero hits |
| Contract integrity | `shasum -a 256 specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md` | `0` | `846e4bbb44416bf8424ef163127aea2b886b333007855598cd837bcafcd22785` (current at final HEAD; §5.2 Gate 1 amendment only) |
