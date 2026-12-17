# 04 — Feature Contract & Tasks

- **Contract-Status**: DRAFT (Pending Approval — Gate 1 not requested in Phase 0)
- **Feature**: `tri-state-receipt-and-per-request-store`
- **Feature Branch**: `feat/tri-state-receipt-per-request-store-spec`
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION` (Goal binding is deferred to the human owner after Gate 1; this Phase 0 branch must not write the LoopX registry)
- **Base Commit**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Protocol Versions**: `agent_hitl_v1` (primary), `orca_hitl_v1` (legacy callback alias, unchanged)
- **Spec Anchors**: `REQ-TRI-001..022`, `ADR-TRI-001..010`

> **Freeze rule.** This contract is DRAFT in Phase 0. It must not be marked
> FROZEN or APPROVED, and Gate 1/Gate 2 must not be self-approved, by the
> authoring agent. Implementation slices (`03-tasks.md`) start only after human
> Gate 1 approval.

## 1. 契约冻结 (Technical Requirements & Invariants)

### 1.1 Structured requirements

- **REQ-TRI-001 (Tri-state lifecycle)** — Extend the decision lifecycle to
  `pending → processing → resolved → applied | failed` while retaining
  `expired`, `invalidated`, and `cancelled`. `resolved` continues to mean
  “human choice accepted and forwarded to webhook”. `applied` means the Agent
  executed the choice successfully; `failed` means execution failed, timed out,
  or was dropped. Existing `resolve` / `commitResolved` write only `resolved`.
- **REQ-TRI-002 (Receipt record)** — Add an additive nullable `execution`
  object to every record: `{ outcome: 'applied'|'failed', summary: string|null,
  execution_id: string|null, reported_by: string|null, reported_at: ISO,
  card_patched_at: ISO|null, card_patch_error: string|null }`. Legacy/records
  before receipt report expose `execution: null`. `resolution` is immutable
  across receipt transitions.
- **REQ-TRI-003 (Transition guards)** — Receipt reports are accepted only from
  `resolved` (or as idempotent repeats of the already-recorded terminal
  outcome). `pending`/`processing`/`expired`/`invalidated`/`cancelled` return
  `not_resolved`; missing ids return `not_found`. `invalidate`, `cancel`,
  `markExpired`, `beginProcessing`, `commitResolved`, `rollbackPending`, and
  `reclaimStaleProcessing` must never overwrite `resolved`, `applied`, or
  `failed` (they fail closed with a resolved-terminal reason and zero writes).
- **REQ-TRI-004 (Idempotency & fencing)** — Repeated `applied` or `failed`
  report with the same outcome and same `execution_id` (or both absent) is
  idempotent: `{ok:true, idempotent:true, already:true}` with zero writes and
  zero revision bump. Different `execution_id` on the same outcome, or the
  opposite outcome, returns `{ok:false, reason:'already_applied'|'already_failed'}`
  with zero writes. Concurrent opposite reports have exactly one winner.
- **REQ-TRI-005 (Read-only query)** — Provide a pure read projection
  `getStatus(requestId)` / `getDecisionStatus(...)` returning request id,
  status, `decision_resolved` (true for `resolved`/`applied`/`failed`),
  resolution, execution, message/chat ids, and timestamps without network,
  credential loading, or mutation. `isDecisionResolved(record)` is true for
  `resolved`, `applied`, `failed`.
- **REQ-TRI-006 (Second card patch)** — After committing `applied`/`failed`
  (or repairing an idempotent retry whose prior patch failed), best-effort
  patch the existing card via `im.message.patch` with a locked Card 2.0:
  `renderAppliedDecisionCard` shows `✅ 已执行`; `renderFailedDecisionCard`
  shows `⚠️ 执行失败`. Titles use `[已执行 · <bot>] ` / `[执行失败 · <bot>] `.
  No interactive controls, no stack traces, no raw errors. Patch failure is
  non-fatal: state stays committed, result reports `patched:false` +
  single-line scrubbed `patch_error`, and metadata `card_patched_at` /
  `card_patch_error` is recorded.
- **REQ-TRI-007 (Summary validation & scrubbing)** — `summary` ≤ 500 code
  units, single-line, trimmed, optional, rejects C0/C1 control chars (`\u0000-\u001f`,
  `\u007f-\u009f`). `execution_id` ≤ 128 chars matching
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`; `reported_by` ≤ 128 single-line chars.
  All persisted summaries, patch errors, logs, JSON output, and rendered card
  text are scrubbed of active secrets (config app id/secret/webhook URL,
  `LARK_*`, `FEISHU_*`, `AGENT_WEBHOOK_URL`, percent-encoded variants) to
  `[REDACTED]`, with no multi-line stack content.
- **REQ-TRI-008 (CLI surface)** — `agent-lark-send` adds `--apply <id>`,
  `--fail <id>`, `--status <id>`, `--summary <text>`, `--execution-id <id>`,
  `--reported-by <label>`. `--apply`/`--fail`/`--status`/`--invalidate`/`--cancel`
  are mutually exclusive and do not require `--request`. `--summary`/
  `--execution-id`/`--reported-by` are valid only with `--apply`/`--fail`.
  `--dry-run` with `--apply`/`--fail` previews card + would-be receipt without
  store mutation or credentials. `--status` never loads credentials or calls
  Feishu. Exit codes: `0` success/idempotent/found; `1` conflict/not-found/
  not-resolved/store error; `2` usage/validation error. `--json` outputs one
  JSON object; usage text updated.
- **REQ-TRI-009 (MCP surface)** — Register `mark_decision_applied`,
  `mark_decision_failed`, and `get_decision_status` in `MCP_TOOLS` with
  `additionalProperties: false` schemas; fields `request_id` (required),
  `summary?`, `execution_id?`, `reported_by?`, `store_path?`, `dry_run?` for
  mark tools and `request_id` + `store_path?` for query. Mark tools support
  credential-free `dry_run:true`; `get_decision_status` is always read-only,
  credential-free, no network. Error envelopes:
  `{ok:false, code, tool, request_id, message}` with single-line scrubbed
  messages. Existing 6 tools remain byte-compatible.
- **REQ-TRI-010 (Callback receipt awareness)** — Clicking a card whose record
  is `applied` or `failed` returns the matching locked receipt card and toast
  with zero store writes, zero webhook forwards, and zero dedupe pollution. A
  late background delivery whose `commitResolved` is refused because the record
  became `applied`/`failed` renders the receipt card (not the resolved card).
- **REQ-TRI-011 (Per-request atomic file store)** — Replace the shared store
  write path with one file per `request_id` at
  `<dirname(filePath)>/<basename(filePath)>.d/r-<base64url(UTF-8(request_id))>.json`
  (default `.runtime/hitl-requests.json.d/`). Envelope:
  `{store_version:2, revision:<int>=1+, record:<record>}`. Writes use a unique
  sibling temp file created exclusively (`wx`, mode `0600`) followed by
  `fs.renameSync` (atomic same-directory publish); directory mode `0700`.
  Card A and Card B never share a file; writing A never modifies B.
- **REQ-TRI-012 (No userland lockfile / `.reclaim`)** — The new store creates
  no shared `*.lock` and no `*.reclaim` file and contains no shared-lock
  polling/reclaim logic (`#tryCreateLockFile`, `#acquireReclaimLock`,
  `#releaseFileLock` removed; no `Atomics.wait` lock sleep). Same-request
  mutations use per-request optimistic `revision` compare-and-swap (bounded
  retries, fail-closed `conflict`) and per-request atomic processing claims
  (temp + `linkSync` no-clobber, stale replacement by atomic rename, lease
  fencing on commit). Cross-card writes perform no coordination.
- **REQ-TRI-013 (Crash safety & corruption)** — Any single crash point leaves
  either the previous complete target or the new complete target, plus at most
  an orphan temp/claim that cleanup handles; target files are never parsed
  while partially written. Corrupt legacy or per-request files fail closed with
  `HitlStoreError` containing `corrupt`; no silent overwrite or omission.
- **REQ-TRI-014 (Supersede across files)** — `registerAndSupersede` creates the
  new request first, then scans per-request files (+ legacy) for same
  `subject_id` records in `pending`/`processing` with a different
  `request_id`/revision and CAS-invalidates each in its own file with
  `superseded_by`, `invalidated_reason`, `invalidated_at`. Crash mid-scan
  converges on retry; already-resolved/applied/failed/cancelled/invalidated/
  expired records are untouched.
- **REQ-TRI-015 (Compaction & cleanup)** — Retain `COMPACT_AFTER_RECORDS =
  2000` bound: when per-request record count exceeds 2000, delete oldest
  terminal records by `updated_at` (never `pending`/`processing`) until 2000
  remain. Remove orphan `.tmp-*` older than 10 minutes and safely stale claim
  files during cleanup; cleanup never touches the legacy file.
- **REQ-TRI-016 (Legacy lazy migration)** — On store use, if the legacy
  `hitl-requests.json` exists, parse it read-only and import each absent record
  into its per-request file using atomic no-clobber publish (temp + `linkSync`);
  preserve all fields/statuses/unknown keys and add `execution: null`.
  Re-running is idempotent and crash-safe. The legacy file is never modified,
  renamed, truncated, or deleted.
- **REQ-TRI-017 (Rolling coexistence)** — While the legacy file exists, v2
  reads merge per-request and legacy records deterministically: `applied`/
  `failed`/`resolved` terminal beats non-terminal; per-request wins `applied`
  vs `failed` conflicts; otherwise newer `updated_at` wins, tie → per-request;
  active local `processing` lease wins over non-terminal disk. When legacy wins,
  the merged record is republished to the per-request file; legacy re-scan is
  gated by its `ino:size:mtimeMs` fingerprint. Marker file
  `<storeDir>/.migration-v2.json` is non-authoritative; missing/corrupt marker
  re-runs idempotent import.
- **REQ-TRI-018 (Coexistence documentation)** — Document rolling upgrade and
  downgrade caveat (v0.6.0 cannot see records created only in the v2 directory)
  in `docs/protocol.md` and `README.md`; new writes are not mirrored to legacy
  file.
- **REQ-TRI-019 (Backward compatibility)** — Existing public APIs, CLI flags,
  MCP tool schemas/results for send/invalidate/cancel, `agent_hitl_v1` /
  `orca_hitl_v1` callback parsing, forwarded webhook payload shape, idempotency
  key `hitl:<request_id>`, card send/table/reply/image/reaction behavior, and
  all existing 480 tests remain behaviorally intact. Existing store tests may
  change only physical file-layout assertions (Slice 1) or additive MCP tool
  count assertions (Slice 2) while preserving behavioral intent.
- **REQ-TRI-020 (Docs & Skill sync)** — Update `docs/protocol.md`, `README.md`,
  `CHANGELOG.md`, and `skills/agent-lark-ui/SKILL.md` for storage layout,
  tri-state receipts, CLI/MCP usage, and scrubbing rules; `test/skill-drift.test.mjs`
  remains green.
- **REQ-TRI-021 (Packaging & dependency hygiene)** — No new runtime dependency
  (Node.js ≥ 22 built-ins only). `npm pack --dry-run --json` lists exactly 52
  files and contains zero `specs/` entries. `src/`, `bin/`, `package.json`
  are not modified in Phase 0.
- **REQ-TRI-022 (Verification & governance)** — Phase 0 and each slice pass
  `npm test`, `npm run check:leaks` (0 findings), `npm pack --dry-run --json`
  (52 files, no `specs/`), `loopx-flow doctor` (exit 0), and
  `loopx-flow pre-review --l0-only --json` (exit 0, 0 violations). No mutation
  of `~/.loopx/registry.global.json`, no live service changes, no version bump,
  no self-approval of Gate 1/Gate 2, no merge in Phase 0.

### 1.2 Frozen interfaces & types (implementation target)

```typescript
export type DecisionStatus =
  | 'pending' | 'processing' | 'resolved'
  | 'applied' | 'failed'
  | 'expired' | 'invalidated' | 'cancelled';

export interface ExecutionReceipt {
  outcome: 'applied' | 'failed';
  summary: string | null;
  execution_id: string | null;
  reported_by: string | null;
  reported_at: string;                 // ISO-8601
  card_patched_at: string | null;
  card_patch_error: string | null;     // <=500 chars, single-line, scrubbed
}

export interface StoredDecisionRecord {
  request_id: string;
  status: DecisionStatus;
  request: DecisionRequest;
  message_id: string | null;
  chat_id: string | null;
  created_at: string;
  expires_at: string | null;
  processing: object | null;
  last_error: string | null;
  resolution: object | null;
  execution: ExecutionReceipt | null;  // additive
  updated_at: string;
}

export interface DecisionStatusProjection {
  found: boolean;
  request_id: string;
  status: DecisionStatus | null;
  decision_resolved: boolean;
  resolution: object | null;
  execution: ExecutionReceipt | null;
  message_id: string | null;
  chat_id: string | null;
  created_at: string | null;
  expires_at: string | null;
  updated_at: string | null;
}

export function isDecisionResolved(record: StoredDecisionRecord | null): boolean;

declare class HitlRequestStore {
  constructor(options?: {
    filePath?: string | null;
    now?: () => Date | string | number;
    processingLeaseMs?: number;
  });
  recordExecution(
    requestId: string,
    execution: {
      outcome: 'applied' | 'failed';
      summary?: string | null;
      execution_id?: string | null;
      reported_by?: string | null;
      now?: Date | string | number;
    },
  ): {
    ok: boolean;
    reason?: string;
    idempotent?: boolean;
    changed?: boolean;
    record: StoredDecisionRecord | null;
  };
  markApplied(requestId: string, execution?: object, options?: object): object;
  markFailed(requestId: string, execution?: object, options?: object): object;
  recordExecutionPatch(
    requestId: string,
    patch: { ok: boolean; error?: string | null; now?: Date | string | number },
  ): { ok: boolean; reason?: string; record: StoredDecisionRecord | null };
  getStatus(requestId: string): DecisionStatusProjection;
}

export function renderAppliedDecisionCard(request: DecisionRequest, info?: object): object;
export function renderFailedDecisionCard(request: DecisionRequest, info?: object): object;
```

File envelope (v2):

```json
{
  "store_version": 2,
  "revision": 1,
  "record": { "request_id": "req_example", "status": "pending", "execution": null }
}
```

Legacy v1 marker (non-authoritative): `<storeDir>/.migration-v2.json` with
`{ version: 2, legacy_fingerprint, imported_count, completed_at }`.

## 2. AC 矩阵

| AC | Requirement | 可核验断言 (before → after) |
|---|---|---|
| AC-1 | REQ-TRI-011 | Before: one shared `hitl-requests.json` for all cards. After: registering `req_a` and `req_b` creates two distinct `r-<base64url>.json` files under `<store>.d/`; mutating `req_a` leaves `req_b` file bytes/mtime unchanged; `get` is O(1) direct-path. |
| AC-2 | REQ-TRI-011 | Before: whole-file rewrite via one temp. After: each write publishes a complete JSON envelope via unique `wx` temp (0600) + `renameSync`; dir mode `0700`; no partial target is ever parsed. |
| AC-3 | REQ-TRI-012 | Before: `.lock` + `.reclaim` O_EXCL polling and reclaim mutex. After: after register/resolve/beginProcessing/commit/rollback/crash simulation, store dir contains zero `*.lock`/`*.reclaim`; source contains no lock/reclaim helpers; concurrent `beginProcessing` on one request yields exactly one `ok:true` and others `already_processing`. |
| AC-4 | REQ-TRI-016 | Before: records only in v1 `hitl-requests.json`. After: v2 store imports every record once into per-request files with `execution:null`, preserves fields, re-run is idempotent, and legacy file content/inode/mtime is unchanged. |
| AC-5 | REQ-TRI-017, REQ-TRI-013 | Before: single-writer format only. After: old writer updates to legacy file are adopted per merge rules; v2 `applied` is never downgraded by legacy; corrupt legacy/per-request file throws `HitlStoreError` `/corrupt/i` with zero writes. |
| AC-6 | REQ-TRI-014 | Before: supersede scans one shared map. After: new subject revision invalidates older pending/processing records across their own files, skips resolved/applied/failed/cancelled/invalidated/expired, and a crash-mid-scan fixture converges on retry with no loss/duplication. |
| AC-7 | REQ-TRI-015 | Before: compaction trims single file at 2000. After: >2000 terminal per-request files → oldest terminal files unlinked to 2000; pending/processing never deleted; orphan temp/stale claim cleanup bounded; legacy file untouched. |
| AC-8 | REQ-TRI-012, REQ-TRI-004 | Before: shared lock serializes writes. After: concurrent children updating different ids lose zero updates; concurrent same-id reports/receipts have one winner, losers get `conflict`/`already_*` and no partial/corrupt file. |
| AC-9 | REQ-TRI-001, REQ-TRI-003 | Before: status set has 6 values and no receipt. After: `resolved → applied` and `resolved → failed` succeed; reports from `pending`/`processing`/`expired`/`invalidated`/`cancelled` return `not_resolved`; unknown id returns `not_found`; all non-receipt lifecycle methods refuse to overwrite `applied`/`failed`. |
| AC-10 | REQ-TRI-004 | After: repeat same outcome + same/absent `execution_id` → `{ok:true,idempotent:true,already:true}` with no revision bump; same outcome with different `execution_id` → `already_applied`/`already_failed`; opposite outcome → same conflict; `resolution` bytes unchanged. |
| AC-11 | REQ-TRI-002, REQ-TRI-005, REQ-TRI-019 | After: legacy record without `execution` reads as `execution:null` and supports receipt report; `isDecisionResolved` true only for `resolved`/`applied`/`failed`; `getStatus` returns all projection fields with no credentials/network; all 480 baseline behaviors remain green (only intentional layout/tool-count test updates). |
| AC-12 | REQ-TRI-006, REQ-TRI-007 | After: `renderAppliedDecisionCard` / `renderFailedDecisionCard` return locked Card 2.0 with title prefixes, `✅ 已执行`/`⚠️ 执行失败`, escaped choice/summary, timeout/limits; Markdown/HTML injection and control chars are escaped/rejected; no buttons/forms and no stack traces. |
| AC-13 | REQ-TRI-006, REQ-TRI-007 | After: successful mark patches card once; patch network failure keeps committed receipt, returns `patched:false` + scrubbed one-line `patch_error`, records `card_patch_error`; idempotent retry with prior patch failure repatches and records `card_patched_at`; secrets appear only as `[REDACTED]` in store/result/card. |
| AC-14 | REQ-TRI-008 | After: CLI parses/validates new flags and mutual exclusions; `--apply`/`--fail` live JSON/exit codes cover success/idempotent/conflict/not-found/not-resolved; `--dry-run` previews with zero store mutation/credentials; `--status` is read-only and never loads env/SDK; usage includes new flags; invalid inputs exit 2. |
| AC-15 | REQ-TRI-009 | After: MCP `tools/list` exposes 9 tools with the 3 new names and strict schemas; mark success/idempotent/conflict/not-found/not-resolved envelopes match CLI vocabulary and scrub secrets; `dry_run:true` needs no credentials; `get_decision_status` works with no credentials/network; existing 6 tool contracts unchanged. |
| AC-16 | REQ-TRI-010 | After: clicking a card already `applied`/`failed` returns matching locked card+toast with no store write/webhook forward/dedupe entry; late background `commitResolved` refusal renders receipt card; existing callback tests unchanged. |
| AC-17 | REQ-TRI-007, REQ-TRI-011, REQ-TRI-013 | After: path traversal/invalid `request_id` cannot escape store dir; canonical base64url round-trip enforced; files `0600`/dir `0700`; secret scrub test covers summary, `patch_error`, logs, JSON, and card; corrupt records fail closed. |
| AC-18 | REQ-TRI-019 | After: `agent_hitl_v1` and legacy `orca_hitl_v1` callback payloads parse identically; forwarded webhook payload and `hitl:<request_id>` idempotency key unchanged; reply/table/image/reaction/card send contracts unchanged. |
| AC-19 | REQ-TRI-020, REQ-TRI-018 | After: `docs/protocol.md`, `README.md`, `CHANGELOG.md`, `skills/agent-lark-ui/SKILL.md` document layout/migration/receipt/CLI/MCP/scrub/rollback caveat; `test/skill-drift.test.mjs` green. |
| AC-20 | REQ-TRI-021 | After: zero new dependencies; `npm pack --dry-run --json` lists 52 files with zero `specs/` entries; Phase 0 diff touches only `specs/features/tri-state-receipt-and-per-request-store/` (no `src/`, `bin/`, `test/`, `package.json`, `skills/`, `README.md`). |
| AC-21 | REQ-TRI-022 | After: `npm run check:leaks` reports 0 findings on base and each slice; no absolute home paths, private identifiers, or banned operational terms in capsule/docs. |
| AC-22 | REQ-TRI-022 | After: `npm test` passes; `loopx-flow doctor` exits 0; `loopx-flow pre-review --l0-only --json` exits 0 with 0 violations; `~/.loopx/registry.global.json` SHA-256 is byte-identical before/after Phase 0; Gate 1/Gate 2 remain unapproved. |

## 3. Scope

- **In scope**:
  - Slice 1: per-request atomic `HitlRequestStore` backend, removal of shared
    `.lock`/`.reclaim`, per-request CAS + claim, legacy lazy migration and
    rolling coexistence, cross-file subject supersede, compaction/cleanup,
    store tests, store docs.
  - Slice 2: `resolved → applied | failed` lifecycle, `execution` receipt,
    idempotency/fencing, `renderAppliedDecisionCard` /
    `renderFailedDecisionCard`, second best-effort card patch, callback
    duplicate-click handling, CLI `--apply`/`--fail`/`--status`/`--summary`/
    `--execution-id`/`--reported-by`, MCP `mark_decision_applied`/
    `mark_decision_failed`/`get_decision_status`, scrubbing, docs/SKILL sync,
    tests.
  - Phase 0 (this PR): the six spec files in this capsule only.
- **Out of scope**:
  - SQLite/external DB/queue/new dependencies; `flock`/native addons.
  - Breaking changes to `agent_hitl_v1`/`orca_hitl_v1` wire payloads, existing
    forwarding shape, existing CLI/MCP contracts.
  - `failed → applied` in-place retry (requires new `DecisionRequest`).
  - Deleting/modifying legacy store file; offline migration command; mirroring
    v2 writes back into legacy file.
  - Gate 1/Gate 2 approval, merge, release version bump, live service changes,
    LoopX registry mutation.
  - Packaging `specs/` into npm tarball.
- **Allowed Write Scope**: `specs/features/tri-state-receipt-and-per-request-store/**`, `src/hitl-store.mjs`, `src/hitl-card.mjs`, `src/hitl-callback.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/index.mjs`, `src/bridge.mjs`, `bin/agent-lark-send.mjs`, `bin/agent-lark-mcp.mjs`, `test/**`, `docs/**`, `skills/**`, `README.md`, `CHANGELOG.md`

Phase 0 actual diff scope (must remain exactly):
`specs/features/tri-state-receipt-and-per-request-store/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`

## 4. Verification Plan

| Dimension | Plan |
|---|---|
| **Surface** | `HitlRequestStore` API, Card 2.0 renderers, `agent-lark-send` CLI, stdio MCP server (`tools/list`, `tools/call`), `docs/protocol.md`/`README.md`/`SKILL.md`, npm tarball contents |
| **Run** | `npm test` (`node --test test/*.test.mjs`); new store/migration/multi-process/receipt/card/CLI/MCP tests; `npm run check:leaks`; `npm pack --dry-run --json` |
| **Drive** | Real child-process concurrency harness on temp store directory; CLI subprocess/in-process `main()` invocations; MCP JSON-RPC loopback calls with injected fake client/sdk; simulated legacy fixture upgrade and crash/orphan fixtures |
| **Observe** | Exact assertion results per AC matrix in `05-evidence.md`; store directory listings (no `.lock`/`.reclaim`); legacy file inode/mtime unchanged; secret scrub strings; exit codes and JSON envelopes |
| **Isolate** | All tests/fixtures use temporary directories under OS temp root; no writes to real `.runtime/`, no live Feishu calls, no `.loopx/` or `~/.loopx/registry.global.json` mutation; `specs/` absent from pack |

Slice verification commands (run from repo root):

```sh
npm test
npm run check:leaks
npm pack --dry-run --json
loopx-flow doctor
loopx-flow pre-review --l0-only --json
```

Anti-regression gates:
- Phase 0 baseline: 480/480 tests, 0 leak findings, 52 pack files, 0 `specs/`
  in pack, registry SHA-256 unchanged, L0 pre-review 0 violations.
- Slice 1: baseline behavioral tests preserved (only layout assertions
  adapted); new per-request + migration + concurrency + crash tests green; zero
  `.lock`/`.reclaim` artifacts/source references; pack still 52 files.
- Slice 2: Slice 1 tests green; new receipt/CLI/MCP/card/scrub tests green;
  existing 6 MCP tools and wire payloads unchanged; pack still 52 files.
- Any failure blocks PR creation/merge; no evidence claim may be recorded as
  passing without a captured command output (see `05-evidence.md`).

## 5. 依赖顺序 (Dependency Order)

- Phase 0 spec capsule (`00`–`05`) → human Gate 1 approval.
- Slice 1: `S1-T1 → S1-T2 → S1-T3 → S1-T5`; `S1-T2 → S1-T4`; `S1-T3/S1-T4/S1-T5 → S1-T6 → S1-T7 → S1-T8`.
- Slice 2 (requires Slice 1): `S2-T1 → S2-T2 → S2-T3`; `S2-T1 → S2-T4 → S2-T5`; `S2-T4 → S2-T6`; `S2-T2/S2-T5/S2-T6 → S2-T7 → S2-T8`.
- Gate 2 (human authorization) precedes merge/release; Phase 0 does not
  approve Gate 1/Gate 2 or merge anything.
- Task detail is in `03-tasks.md`; phase status is recorded in `05-evidence.md`.

## 6. 任务清单 (Tasks)

- [ ] 【Slice 1】t1: Lock-removal/per-request layout tests and storage engine
  (`S1-T1`, `S1-T2`).
- [ ] 【Slice 1】t2: Claim/lease without `.lock`/`.reclaim` (`S1-T3`).
- [ ] 【Slice 1】t3: Legacy lazy migration + rolling coexistence (`S1-T4`).
- [ ] 【Slice 1】t4: Cross-file subject supersede (`S1-T5`).
- [ ] 【Slice 1】t5: Compaction, cleanup, corruption, permissions (`S1-T6`).
- [ ] 【Slice 1】t6: Multi-process/crash tests and Slice 1 docs/verification
  (`S1-T7`, `S1-T8`).
- [ ] 【Slice 2】t7: Receipt state machine + store APIs/tests (`S2-T1`).
- [ ] 【Slice 2】t8: Applied/failed cards + callback handling (`S2-T2`, `S2-T3`).
- [ ] 【Slice 2】t9: Service layer, scrubbing, CLI, MCP tools (`S2-T4`, `S2-T5`,
  `S2-T6`).
- [ ] 【Slice 2】t10: Docs/SKILL sync and final verification (`S2-T7`, `S2-T8`).
- [ ] 【Phase 0】t0: Spec capsule authored; human Gate 1 review pending (this PR).
