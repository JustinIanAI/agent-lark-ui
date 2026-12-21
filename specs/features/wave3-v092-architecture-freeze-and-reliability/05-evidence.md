# 05 — Evidence and Gate Record

| Field | Value |
| --- | --- |
| Status | Phase 0 evidence ledger (supporting `04-contract.md`) |
| Feature | `agent-lark-ui` Wave 3 (`v0.9.2` architecture freeze + `UX-007` + 7 evidenced defect closures + early consumer Pull/Ack drain) |
| Feature Slug | `wave3-v092-architecture-freeze-and-reliability` |
| Feature Branch | `JustinIanAI/feat-wave3-item58-phase0` |
| Base Commit | `638b53c3cbf0360df6f9393f88849d54a730f69f` (`origin/main`, verified by `git fetch`) |
| Date | 2026-12-21 |
| Revision | Round 3 — Round 1 independent review findings (1 P0 / 2 P1 / 11 P2) verified against real source and closed across all six capsule documents: lease-fenced `ackClaimed` + shared-lease all-or-nothing `claimBatch` completion, MCP/test count and scope corrections, credential-optional inbox config, preview enrichment visibility, full-group GC validation/ENOENT resilience, all-emitter `width_mode:'fill'`, single-source profile thresholds, frozen context-hint/warning/limit semantics, generalized auth redaction, HITL processing/liveness, `deliverReply` default, docs allowlist sync, and evidence line references |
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
| `src/inbound-inbox.mjs` (lines 1–180, 400–1040; `ackInboundMessages` at `923-967`) | Immutable revision files, CAS transitions, `claimBatch` (current per-member independent publish with per-member lease at `:461-475`), `markDispatched`, `releaseClaim`, `reclaimExpiredLease`, `requeueUnacked`, `ack`, `markDeadLetter`, `recordFor`, `listByChat`, `listChatIds`, `sweepCursor`, `gc`, `status`; `ackInboundMessages` returns `{ ok, acked, already_acked, received, dead_letter, unknown, errors }` and currently buckets `received`/`in_flight` under `received` with `ok:true` (`:954-956`); `reclaimExpiredEnrichment` `:733-750` | Pull/Ack is additive on the existing CAS state machine; Slice 1 adds pure preview, new lease-fenced `ackClaimed`, shared per-group all-or-nothing `claimBatch` rollback/retry, refusal (`ok:false`) for pending/unmatched-lease ACK, and reader `ENOENT` resilience; existing `ack`/`markDispatched` stay compatible |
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

`04-contract.md` is the frozen contract artifact. Its content as verified by
the contract parser is:

```text
4a3b18ea3ca72f71a063184612aea92cb9c15b6b4bd4fd2516f1f3e2ed3f7a6c  specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md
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
| Full tests, UTC | `TZ=UTC npm test` | `0` | `tests 1497`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 41005.071333` |
| Full tests, Asia/Shanghai | `TZ=Asia/Shanghai npm test` | `0` | `tests 1497`, `pass 1497`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 36863.266709` |
| Docs guard | `npm run check:docs-onboarding` | `0` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `0` | `check:leaks passed: 257 files scanned, 257 tracked, 0 findings` |
| Package dry-run | `npm pack --dry-run --json` | `0` | `version: 0.9.1`, `filename: agent-lark-ui-0.9.1.tgz`, `fileCount: 109`, `specsEntries: []`, `packageJsonIncluded: true` |
| Contract verifier | `node /tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/wave3-v092-architecture-freeze-and-reliability/04-contract.md --json` | `0` | `ok: true`, `allowed_write_scopes_declared: true`, `errors: []`; extracted allowed write scopes contain the six capsule paths |
| Restricted-vocabulary scan | `rg -n -i "<restricted terms>" specs/features/wave3-v092-architecture-freeze-and-reliability/` | `1` (`rg`: no matches) | zero hits across all six documents |

Observation during finalization: in the Round 3 final run both UTC and
Asia/Shanghai suites passed all 1,497 tests on the first attempt. An earlier
revision's UTC run had once hit the pre-existing `S1-T5.1` concurrent race at
`test/hitl-store-v2.test.mjs:1142` (Bug 6, the defect scheduled for Slice 1)
with `0 !== 1` and passed on immediate rerun. Phase 0 changes no test or source
file, so that race is not introduced by this PR. The recorded final results
above are the actual first-attempt Round 3 outputs.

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
