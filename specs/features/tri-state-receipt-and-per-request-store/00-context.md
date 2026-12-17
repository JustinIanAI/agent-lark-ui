# 00 — Context & Problem Framing

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Spec branch**: `feat/tri-state-receipt-and-per-request-store-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending; Round 1 findings F1–F10, Round 2 findings R2-F1..R2-F5, and final 2 Round 3 edges — post-link highest-revision re-scan; duplicate-unbound-`r000001` race + no generation pruning — addressed)
- **Date**: 2026-12-17
- **Owner approval reference**: Feishu messages `om_x100b7d0c0fb034a4dd1bafec72c934d` and `om_x100b7d0ccf4830a8dc14d11c7ff0f37` (approved moving to Step ③ immediately after `v0.6.0` went live)

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code changes, does not bump the package version, does not register
> or mutate LoopX goals, does not touch the live registry file, and does not
> self-approve Gate 1 or Gate 2.

## 1. Why this feature exists

`agent-lark-ui` `v0.6.0` ships two production limitations that become painful
as soon as decision cards are used for real agent-controlled side effects
(merge, deploy, delete, publish).

### 1.1 Ambiguous decision receipt (`resolved` is overloaded)

Today `HitlRequestStore` callbacks complete in one visible state:

```
pending → processing → resolved
```

`resolved` means only that **a human clicked an option and the bridge received
a 2xx from the downstream webhook**. It says nothing about whether the Agent
actually executed the chosen side effect. If the Agent accepts the webhook and
then fails, times out, or is dropped by its relay:

- The Feishu card stays frozen at the green `resolved` card.
- `HitlRequestStore` has no record of the execution outcome.
- There is no CLI, MCP, or read API for an Agent or supervisor to report or
  query execution status.
- Operators cannot distinguish "choice forwarded" from "action completed".

The protocol needs to decouple:

1. **Human decision** — `resolved`: an allowlisted operator selected a choice
   and the bridge forwarded the structured webhook event.
2. **Execution receipt** — `applied` (Agent executed the choice successfully)
   or `failed` (Agent execution failed, timed out, or was dropped).

### 1.2 Single shared store file + userland lockfile bottleneck

Today every card's state lives in one JSON file (default
`.runtime/hitl-requests.json`, override `AGENT_HITL_STORE` / `--store` /
MCP `store_path`). Every mutation:

- Acquires a cross-process lockfile (`<store>.lock`) via `O_EXCL`, polls with
  `Atomics.wait` up to `LOCK_TIMEOUT_MS = 2000`, and releases only under a
  second `<lock>.reclaim` mutex (`#tryCreateLockFile`, `#acquireReclaimLock`,
  `#releaseFileLock` in `src/hitl-store.mjs`).
- Rewrites the **entire** store (all records, compacted to 2000) through a
  single temp file + `renameSync`.

Consequences observed in the current design:

- **Cross-card serialization**: clicking Card A blocks or races with clicking
  or sending Card B, even though the two requests share nothing.
- **Lock timeout degradation**: a slow or wedged writer forces the callback
  fast path into the `系统繁忙，请稍后重试` busy toast
  (`isStoreBusyError` in `src/hitl-callback.mjs`).
- **Lost-update surface**: a stale in-memory snapshot from another process can
  overwrite a newer unrelated record unless hot-sync merge rules catch it.
- **`.reclaim` lockfile complexity**: stale-lock reclamation requires inode +
  token + PID liveness double-checks across a shared reclaim mutex; a double
  crash (holder dies while holding `.reclaim`) is the riskiest branch in the
  store.
- **O(N) write amplification**: every click serializes up to 2000 records.

## 2. Baseline facts (verified on the base commit)

| Fact | Observed value |
|---|---|
| Tests | `npm test` → 480 pass / 0 fail |
| Leak scan | `npm run check:leaks` → 93 files scanned, 0 findings (base) |
| Packed files | `npm pack --dry-run --json` → 52 files, **no `specs/` entries** |
| `package.json` version | `0.6.0` (not changed by this feature during Phase 0) |
| Default store | `.runtime/hitl-requests.json` |
| Store record statuses | `pending`, `processing`, `resolved`, `expired`, `invalidated`, `cancelled` |
| MCP tools | 6 (`list_decision_templates`, `get_decision_template_schema`, `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`, `cancel_decision_card`) |
| Callback fast ACK | synchronous reservation in `HitlRequestStore`, background webhook delivery + `im.message.patch` |
| Idempotency key | `hitl:<request_id>` |
| Supersede key | `subject_id` + `subject_revision` (`pr:<repo>#<number>` + `head_sha` for `pr-review`) |

Relevant source anchors on `ffb251f`:

- `src/hitl-store.mjs` — `HitlRequestStore`, `STORE_VERSION = 1`, shared-file
  lock and `.reclaim` handling, `register`, `registerAndSupersede`, `resolve`,
  `beginProcessing`, `commitResolved`, `rollbackPending`, `markExpired`,
  `invalidate`, `cancel`, `list`, `get`, supersede.
- `src/hitl-callback.mjs` — `createCardActionHandler`, lease fencing, background
  webhook forward, resolved/locked card patch, store-busy degradation.
- `src/hitl-card.mjs` — Card 2.0 renderers (`renderDecisionCard`,
  `renderProcessingDecisionCard`, `renderResolvedDecisionCard`,
  `renderExpiredDecisionCard`, `renderInvalidatedDecisionCard`,
  `renderCancelledDecisionCard`).
- `src/decision-send.mjs` — `updateDecisionLifecycle`, `sendDecisionRequest`,
  `parseDecisionSendArgs`, `main`, `DEFAULT_STORE_PATH`, `DECISION_SEND_USAGE`.
- `src/mcp-server.mjs` — `MCP_TOOLS`, lifecycle tool handler, secret scrubbing
  (`scrubText`, `sanitizeDeepValue`).
- `src/bridge.mjs` — `HitlRequestStore` construction, `patchCard` wiring into
  `createCardActionHandler`.
- `docs/protocol.md` §3 “Persistent request store”, `README.md`, `CHANGELOG.md`,
  `skills/agent-lark-ui/SKILL.md`.
- `test/hitl-store.test.mjs`, `test/hitl-callback.test.mjs`,
  `test/hitl-card.test.mjs`, `test/decision-send.test.mjs`,
  `test/mcp-server.test.mjs` — existing regression surface.

## 3. Goals

1. Add an explicit post-resolution execution receipt: `resolved → applied | failed`,
   preserving every existing status and callback payload.
2. Make the receipt idempotent, race-safe, fail-closed, and observable through:
   - `HitlRequestStore` methods,
   - `agent-lark-send` CLI (`--apply`, `--fail`, `--status`, `--summary`),
   - MCP tools (`mark_decision_applied`, `mark_decision_failed`,
     `get_decision_status`),
   - an optional second `im.message.patch` final-status card.
3. Replace the single shared `hitl-requests.json` + `.lock`/`.reclaim` write
   path with **immutable monotonic per-request revision files** published via
   kernel-atomic `fs.linkSync(tmp, targetRev)`: one winner per
   `(request_id, revision)`; Card A and Card B never share a file; no userland
   lockfile, no `.reclaim`, and no separate mutable claim file. Every revision
   slot `r000001..r(k)` stays intact for the request's active lifecycle (never
   recycled/unlinked while active); compaction is fenced by an immutable
   `status:'compacted'` tombstone revision (`r<k+1>`) published with
   `linkSync` before enumerated old revisions are unlinked.
4. Provide a **clean-cutover** upgrade from the existing single-file store:
   legacy v0.6.0 writers are stopped/drained before v2 writers start; v2 reads
   the legacy file read-only, imports missing records only on write paths or
   explicit `migrate()`, and never writes back to the legacy file. Pure read
   APIs (`getStatus`, `get`, `list`, CLI `--status`, MCP `get_decision_status`)
   perform zero disk writes.
5. Preserve all existing `agent_hitl_v1` / `orca_hitl_v1` wire payloads, CLI
   flags, MCP tool contracts, and the existing 480-test baseline.
6. Keep the package dependency-free (Node.js built-ins only) and keep `specs/`
   out of the published npm tarball.

## 4. Non-goals (explicitly out of scope)

- No SQLite, external database, message queue, Redis, or new npm dependency.
- No breaking change to `agent_hitl_v1` or legacy `orca_hitl_v1` callback
  values, forwarded webhook payload shape, or action-value schema.
- No rewrite of existing `pending` / `processing` / `resolved` / `expired` /
  `invalidated` / `cancelled` semantics.
- No rolling coexistence with concurrent v0.6.0 writers; upgrade is a clean
  cutover (stop/drain legacy writers first).
- No change to outbound card layout, blank/adaptive button rules, table
  renderer, reply CLI, image channel, or reaction lifecycle.
- No automatic transition from `failed` to `applied` (see ADR-TRI-002).
- No deletion or silent rewriting of the legacy single-file store.
- No new packaging of `specs/` or test fixtures into the npm tarball.
- No Gate 1 approval, Gate 2 approval, merge, release bump, or registry write
  in Phase 0.

## 5. Actors and lifecycle context

| Actor | Interaction |
|---|---|
| Human operator | Clicks an option in a Feishu Card 2.0 decision card |
| Bridge daemon | Receives `card.action.trigger`, reserves processing via immutable revision CAS, forwards webhook, commits `resolved`, patches card |
| Agent runtime | Receives webhook, executes the chosen action, then reports `applied` or `failed` |
| One-shot CLI caller | `agent-lark-send` sends cards, locks pending cards, reports/queries execution receipts |
| MCP client | Uses stdio tools to send cards, lock pending cards, report/query execution receipts |
| Supervisor / auditor | Calls read-only `get_decision_status` (zero disk writes) to observe decision + execution state |

## 6. Glossary

- **Decision resolution (`resolved`)**: human choice was accepted and forwarded
  to the downstream webhook.
- **Execution receipt (`applied` / `failed`)**: post-resolution outcome reported
  by the executing Agent. `applied` = executed successfully; `failed` =
  execution failed, timed out, or was dropped.
- **Tri-state receipt**: the post-click lifecycle `resolved → applied | failed`
  (three observable receipt states after forwarding: resolved, applied, failed).
- **Revision file**: an immutable JSON file `r-<sha256_hex>.r<6-digit-rev>.json`
  published with `fs.linkSync(temp, targetRev)`; after every successful link
  the writer immediately re-scans `r-<hash>.r*.json` and only reports success
  if `max_rev === target` (no higher revision or `compacted` tombstone above
  it). Readers derive current state from the highest valid revision; the
  kernel allows only one creator per `(request_id, revision)`.
- **Subject generation file**: an immutable JSON file
  `s-<subject_sha256_hex>.g<6-digit-gen>.json` allocated atomically per
  `subject_id` and NEVER deleted or pruned (generation numbers can never be
  reused); supersede only invalidates records whose bound
  `subject_generation < bound Gmax`. `Gmax` counts only generation files whose
  referenced request has a matching bound `subject_generation === G`; orphan
  generation files from mid-crash or a lost duplicate race remain inert and
  are ignored.
- **Tombstone revision**: an immutable final revision
  `r-<hash>.r<k+1>.json` with `{status:'compacted', compacted_at}` published
  via `linkSync` before compaction unlinks the enumerated old revision files
  `r000001..r<k>`. It atomically fences any lagging writer and prevents
  resurrection; readers treat compacted records as absent.
- **Legacy store**: the existing single-file `hitl-requests.json` format
  (`{ version: 1, updated_at, requests: { ... } }`), read-only after cutover.
- **Clean cutover**: stop/drain all legacy v0.6.0 bridge/CLI/MCP writers,
  deploy v2, then let the first write path or explicit `migrate()` import
  missing legacy records; never run v1 and v2 writers concurrently.
- **Pure-read path**: `getStatus`, `get`, `list`, CLI `--status`, MCP
  `get_decision_status` merge revision files and the legacy file in memory with
  zero disk writes (no dir creation, no import, no marker, no compaction).
- **Supersede**: invalidating older pending revisions of the same `subject_id`
  when a newer `subject_revision` is sent, using monotonic subject generations.
- **Lease**: `processing.lease_id` + `processing.lease_expires_at` fencing
  token that makes `commitResolved` / `rollbackPending` single-winner.
- **Kernel-atomic CAS**: `fs.linkSync(tmp, r-<hash>.r<next>.json)` succeeds
  only if the target revision does not exist (`EEXIST` otherwise); no userland
  lock files, no `.reclaim`, no separate claim file.

## 7. Traceability summary

| Requirement group | Spec anchor | Primary design | AC range |
|---|---|---|---|
| Tri-state state machine, idempotency, guard order | `REQ-TRI-001..005` | `01-decisions.md` ADR-TRI-001/002, `02-design.md` §4 | AC-9..AC-12 |
| Card patch + scrub order + CLI + MCP + pure-read query | `REQ-TRI-006..010` | ADR-TRI-003/004/010, `02-design.md` §5–§7 | AC-11..AC-17 |
| Immutable revision files, lock removal, crash safety, case-safe names | `REQ-TRI-011..015` | ADR-TRI-005/006/008, `02-design.md` §8 | AC-1..AC-8 |
| Clean-cutover migration + read-only legacy fallback | `REQ-TRI-016..018` | ADR-TRI-007, `02-design.md` §9 | AC-3..AC-6, AC-18 |
| Compatibility, docs, packaging, verification | `REQ-TRI-019..022` | ADR-TRI-009, `02-design.md` §10–§12 | AC-18..AC-22 |

Implementation slices and task ordering are defined in `03-tasks.md`; the frozen
surface and AC matrix are in `04-contract.md`; observed Phase 0 evidence and
the pending Slice 1/2 verification plan are in `05-evidence.md`.
