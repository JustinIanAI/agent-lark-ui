# 04 — Feature Contract & Tasks

- **Contract-Status**: DRAFT (Pending Approval — Gate 1 not requested in Phase 0)
- **Feature**: `tri-state-receipt-and-per-request-store`
- **Feature Branch**: `feat/tri-state-receipt-per-request-store-spec`
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION` (Goal binding is deferred to the human owner after Gate 1; this Phase 0 branch must not write the LoopX registry)
- **Base Commit**: `ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf` (`v0.6.0`)
- **Protocol Versions**: `agent_hitl_v1` (primary), `orca_hitl_v1` (legacy callback alias, unchanged)
- **Spec Anchors**: `REQ-TRI-001..022`, `ADR-TRI-001..010`
- **Revision**: Round 1 revised — closes review findings F1–F10 (atomic immutable revisions, sha256 hex filenames, no claim file, subject generations, clean cutover, unified terminal guard, pure-read zero-write path, `execution_id` truth table, scrub-before-validate, reverified compaction, locked `STORE_VERSION = 2`)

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
- **REQ-TRI-003 (Unified terminal guard order — F6)** — Every mutation path
  (`resolve`, `recordExecution` / `markApplied` / `markFailed`,
  `recordExecutionPatch`, `beginProcessing`, `commitResolved`,
  `rollbackPending`, `markExpired`, `invalidate`, `cancel`,
  `reclaimStaleProcessing`) uses one guard order: (1) existence check
  (`not_found`); (2) **terminal-state rejection before any expiry or lease
  evaluation** — `applied`, `failed`, `invalidated`, `cancelled`, and for
  non-expiry transitions `resolved` and `expired` as terminal for that method,
  returning the method’s terminal reason with zero writes even when
  `expires_at` is in the past or a lease is stale; (3) non-terminal method
  preconditions (`expires_at`, lease id, revision); (4) validation. Receipt
  reports are accepted only from `resolved` (or as idempotent repeats per
  REQ-TRI-004); `pending`/`processing`/`expired`/`invalidated`/`cancelled`
  return `not_resolved`; missing ids return `not_found`. No method ever
  rewrites a terminal record to `expired` or another status.
- **REQ-TRI-004 (Idempotency & execution_id truth table — F8)** — `execution_id`
  is a receipt dedup/correlation identifier, **not** an execution fence or
  authorization mechanism; local store file permissions are the authorization
  boundary. Repeated `applied` or `failed` report: same outcome AND equal
  `execution_id` (both `null` counts as equal) → `{ok:true,
  idempotent:true, already:true}` with zero writes and zero revision bump; same
  outcome AND unequal `execution_id` (including `null` vs `"exec-1"`) →
  `{ok:false, reason:'execution_conflict'}` with zero writes; opposite outcome
  → `{ok:false, reason:'already_applied'|'already_failed'}` with zero writes.
  Concurrent opposite reports have exactly one winner; exactly one new
  revision is published.
- **REQ-TRI-005 (Pure-read query & zero-write read path — F7)** — `getStatus(
  requestId)` / `getDecisionStatus(...)` and `get`/`list`/`--status` are pure:
  they merge `<store>.d/` revision state and legacy `hitl-requests.json`
  purely in memory, never create `<store>.d/`, never write temp/marker files,
  never import legacy records, and never compact. `list`/`get`/`getStatus`
  report `decision_resolved` true for `resolved`/`applied`/`failed`;
  `isDecisionResolved(record)` matches. No network or credential loading in
  any read path; the constructor itself performs zero disk writes.
- **REQ-TRI-006 (Second card patch)** — After committing `applied`/`failed`
  (or repairing an idempotent retry whose prior patch failed), best-effort
  patch the existing card via `im.message.patch` with a locked Card 2.0:
  `renderAppliedDecisionCard` shows `✅ 已执行`; `renderFailedDecisionCard`
  shows `⚠️ 执行失败`. Titles use `[已执行 · <bot>] ` / `[执行失败 · <bot>] `.
  No interactive controls, no stack traces, no raw errors. Patch failure is
  non-fatal: state stays committed, result reports `patched:false` +
  single-line scrubbed `patch_error`, and metadata `card_patched_at` /
  `card_patch_error` is recorded.
- **REQ-TRI-007 (Scrubbing boundary & validation order — F9)** — Scrub ALL
  free-text fields (`summary`, `reported_by`, `patch_error`) **before**
  evaluating length limits (`summary`/`patch_error` ≤ 500, `reported_by` ≤ 128
  code units) and control-character/newline rejection (`\u0000-\u001f`,
  `\u007f-\u009f`). Scrubbing runs at the service layer (loaded config/env
  secrets) and at the store layer (store accepts an optional injected
  `scrubber` and always applies built-in token/URL redaction before any disk
  write). Persisted values, logs, JSON output, CLI/MCP responses, and rendered
  card text replace active secrets (config app id/secret/webhook URL,
  `LARK_*`, `FEISHU_*`, `AGENT_WEBHOOK_URL`, bearer/token patterns, URL
  credentials, percent-encoded variants) with `[REDACTED]`; no multi-line
  stack content. `execution_id` ≤ 128 chars matching
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`.
- **REQ-TRI-008 (CLI surface)** — `agent-lark-send` adds `--apply <id>`,
  `--fail <id>`, `--status <id>`, `--summary <text>`, `--execution-id <id>`,
  `--reported-by <label>`. `--apply`/`--fail`/`--status`/`--invalidate`/`--cancel`
  are mutually exclusive and do not require `--request`. `--summary`/
  `--execution-id`/`--reported-by` are valid only with `--apply`/`--fail`.
  `--dry-run` with `--apply`/`--fail` previews card + would-be receipt without
  store mutation or credentials. `--status` never loads credentials or calls
  Feishu. Conflict reason `execution_conflict` maps to error code
  `EXECUTION_CONFLICT`. Exit codes: `0` success/idempotent/found; `1`
  conflict/not-found/not-resolved/store error; `2` usage/validation error.
  `--json` outputs one JSON object; usage text updated.
- **REQ-TRI-009 (MCP surface)** — Register `mark_decision_applied`,
  `mark_decision_failed`, and `get_decision_status` in `MCP_TOOLS` with
  `additionalProperties: false` schemas; fields `request_id` (required),
  `summary?`, `execution_id?`, `reported_by?`, `store_path?`, `dry_run?` for
  mark tools and `request_id` + `store_path?` for query. Mark tools support
  credential-free `dry_run:true`; `get_decision_status` is always pure-read,
  credential-free, no network, zero disk writes. Error envelopes:
  `{ok:false, code, tool, request_id, message}` with single-line scrubbed
  messages; `execution_conflict` → `EXECUTION_CONFLICT`. Existing 6 tools
  remain byte-compatible.
- **REQ-TRI-010 (Callback receipt awareness)** — Clicking a card whose record
  is `applied` or `failed` returns the matching locked receipt card and toast
  with zero store writes, zero webhook forwards, and zero dedupe pollution. A
  late background delivery whose `commitResolved` is refused because the record
  became `applied`/`failed` renders the receipt card (not the resolved card).
- **REQ-TRI-011 (Immutable monotonic revision files & sha256 hex names — F1/F2)**
  — Replace the shared store write path with one immutable revision file per
  published state under `<dirname(filePath)>/<basename(filePath)>.d/` (default
  `.runtime/hitl-requests.json.d/`), named
  `r-<sha256_hex(UTF-8(request_id))>.r<6-digit-revision>.json` (e.g.
  `r-<64 lowercase hex>.r000001.json`, regex
  `^r-[0-9a-f]{64}\.r\d{6}\.json$`, 80 chars). Lowercase hex is immune to
  macOS APFS / Windows NTFS case folding (e.g. `aaa` vs `aaG`,
  `req_abc` vs `req_abC` map to distinct files). Envelope:
  `{store_version:2, revision:<int>=1+, write_id:<unique>, record:<record>}`.
  Readers derive current state from the highest valid revision file, verify
  `sha256_hex(record.request_id)` equals the filename hash, and ignore
  incomplete/orphan temp files. `STORE_VERSION = 2` is locked and exported;
  records are single-writer immutable per revision (no rename over an existing
  revision path). Card A and Card B never share a file; writing A never
  modifies B.
- **REQ-TRI-012 (Kernel-atomic CAS; no locks, `.reclaim`, or claim files —
  F1/F3)** — Every transition (register → rev 1, `beginProcessing` → rev k+1
  with `status:'processing'`, `lease_id`, `started_at`, `lease_expires_at`,
  `commitResolved`, `rollbackPending`, `markExpired`, `invalidate`, `cancel`,
  `recordExecution`, `recordExecutionPatch`) reads the current highest valid
  revision `k`, writes a unique sibling temp (`wx`, `0600`), and publishes the
  next immutable revision `k+1` via `fs.linkSync(tmp, targetRev)` (atomic
  no-clobber; equivalent O_CREAT|O_EXCL semantics), then unlinks temp. The
  kernel guarantees exactly one writer per `(request_id, k+1)`; losers receive
  `EEXIST`, re-read the new highest revision, and deterministically derive the
  state-based result (`conflict`, `already_*`, `execution_conflict`, or
  idempotent) **without overwriting**. Bounded retry is used only where a
  state-derived mapping permits metadata re-patch (`recordExecutionPatch`);
  no check-then-rename CAS, no `>=` revision confirmation, no `.lock`,
  no `.reclaim`, no separate `.claim` file, no lock polling or `Atomics.wait`.
  Processing leases live in the revision record (`processing.lease_id`,
  `processing.lease_expires_at`). Superseded revision files
  `rev < latest - 1` may be opportunistically unlinked after a higher revision
  is durable; the latest and previous revision files are never deleted by
  normal transitions. Directory mode `0700`, files `0600`.
- **REQ-TRI-013 (Crash safety & corruption)** — Any single crash point leaves
  either the previous complete revision or the new complete revision, plus at
  most an orphan temp/partial file that readers ignore; published revision
  files are never modified after publication and are never parsed while
  partially written. Corrupt legacy or revision files fail closed with
  `HitlStoreError` containing `corrupt`; no silent overwrite, fallback to a
  lower revision, or omission.
- **REQ-TRI-014 (Subject-generation supersede — F4)** — Allocate subject
  generations via immutable files
  `s-<sha256_hex(subject_id)>.g<6-digit-generation>.json` containing
  `{store_version:2, generation, subject_id, request_id, subject_revision,
  created_at}`, published with the same kernel-atomic `fs.linkSync` no-clobber
  pattern. `registerAndSupersede` allocates generation `G`, registers the new
  request record carrying `subject_generation: G`, re-reads `Gmax` (highest
  valid generation for the subject), self-invalidates if `Gmax > G`, and
  invalidates only same-subject pending/processing records with
  `subject_generation < Gmax` (never `>= Gmax`, never strictly `> Gmax`).
  Concurrent sends obtain distinct `G1 < G2`; the higher generation survives
  pending while the lower is invalidated with `superseded_by`,
  `invalidated_reason`, `invalidated_at`; zero mutual invalidation. Legacy
  records without `subject_generation` are treated as generation `0`. Already
  terminal/resolved/applied/failed/cancelled/invalidated/expired records are
  untouched. Crash mid-supersede converges on retry without duplication/loss.
- **REQ-TRI-015 (Reverified compaction & cleanup — F10)** — Retain
  `COMPACT_AFTER_RECORDS = 2000` and `COMPACT_MIN_AGE_MS = 60_000`. Compaction
  runs only on write paths (never pure reads): when record count exceeds 2000,
  select oldest terminal records by `updated_at` (never `pending`/`processing`
  and never records updated within `COMPACT_MIN_AGE_MS`), then **re-verify
  immediately before unlinking** each candidate’s current highest revision:
  status is still terminal, `updated_at` unchanged, and the highest revision
  is the same revision observed at selection; if anything changed, skip the
  candidate. Only after re-verification are that record’s revision files
  unlinked; non-terminal and recently updated records are never deleted (zero
  over-pruning/resurrection). Orphan temp files older than 10 minutes are
  removed during write-path cleanup only; cleanup never touches the legacy
  file.
- **REQ-TRI-016 (Legacy lazy import & pure-read legacy fallback — F7)** — The
  v2 store reads a legacy `hitl-requests.json` read-only when present and
  merges its records in memory for read queries. Legacy import (writing v2 rev
  1 files with `execution:null`, preserving all fields/statuses/unknown keys)
  occurs **only on write paths** (`ensureMigratedForWrite()`) or an explicit
  `migrate()` call, never from the constructor or pure-read methods, and
  never creates `<store>.d/` from a read. Import is idempotent and crash-safe
  (temp + `linkSync` no-clobber). The legacy file is never modified, renamed,
  truncated, or deleted. Marker file `<storeDir>/.migration-v2.json` is
  non-authoritative and written only on write/migrate paths; reads ignore it.
  A corrupt legacy file fails closed with `corrupt` before any import/overwrite.
- **REQ-TRI-017 (Clean Cutover — F5)** — Lock **Clean Cutover** as the only
  upgrade path: stop and drain all legacy v0.6.0 bridge/CLI/MCP writers so no
  v1 writer runs concurrently with v2 writers; v2 then performs lazy import or
  explicit `migrate()` while reading the legacy file read-only and never
  writing it back. The contract does not claim rolling coexistence with
  concurrent v0.6 writers. Rollback/downgrade caveat documented: downgrading
  after v2 writes requires restoring a pre-cutover legacy snapshot; v0.6.0
  cannot see records created only in the v2 directory.
- **REQ-TRI-018 (Cutover documentation)** — Document the clean-cutover
  procedure (drain/stop legacy service, snapshot legacy store, deploy v2,
  verify import, rollback caveat) and storage layout in `docs/protocol.md` and
  `README.md`; new writes are not mirrored to the legacy file.
- **REQ-TRI-019 (Backward compatibility)** — Existing public APIs, CLI flags,
  MCP tool schemas/results for send/invalidate/cancel, `agent_hitl_v1` /
  `orca_hitl_v1` callback parsing, forwarded webhook payload shape, idempotency
  key `hitl:<request_id>`, card send/table/reply/image/reaction behavior, and
  all existing 480 tests remain behaviorally intact. Existing store tests may
  change only physical file-layout assertions (Slice 1) or additive MCP tool
  count assertions (Slice 2) while preserving behavioral intent.
- **REQ-TRI-020 (Docs & Skill sync)** — Update `docs/protocol.md`, `README.md`,
  `CHANGELOG.md`, and `skills/agent-lark-ui/SKILL.md` for storage layout,
  clean cutover, tri-state receipts, CLI/MCP usage, and scrubbing rules;
  `test/skill-drift.test.mjs` remains green.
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
export const STORE_VERSION = 2;

export type DecisionStatus =
  | 'pending' | 'processing' | 'resolved'
  | 'applied' | 'failed'
  | 'expired' | 'invalidated' | 'cancelled';

export type ExecutionOutcome = 'applied' | 'failed';

export interface ExecutionReceipt {
  outcome: ExecutionOutcome;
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
  processing: object | null;           // includes lease_id / lease_expires_at
  last_error: string | null;
  resolution: object | null;
  execution: ExecutionReceipt | null;  // additive
  subject_id?: string | null;
  subject_generation?: number;
  superseded_by?: string | null;
  invalidated_reason?: string | null;
  invalidated_at?: string | null;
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
    scrubber?: (text: string) => string;
  });
  // constructor and read methods perform ZERO disk writes
  get(requestId: string): StoredDecisionRecord | null;
  list(): StoredDecisionRecord[];
  getStatus(requestId: string): DecisionStatusProjection;
  migrate(): { ok: boolean; imported: number; skipped: number; legacy_found: boolean };
  recordExecution(
    requestId: string,
    execution: {
      outcome: ExecutionOutcome;
      summary?: string | null;
      execution_id?: string | null;
      reported_by?: string | null;
      now?: Date | string | number;
    },
  ): {
    ok: boolean;
    reason?: string;        // not_found | not_resolved | execution_conflict | already_applied | already_failed | ...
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
}

export function renderAppliedDecisionCard(request: DecisionRequest, info?: object): object;
export function renderFailedDecisionCard(request: DecisionRequest, info?: object): object;
```

Revision envelope (v2):

```json
{
  "store_version": 2,
  "revision": 1,
  "write_id": "uuid",
  "record": { "request_id": "req_example", "status": "pending", "execution": null }
}
```

Subject generation envelope (v2):

```json
{
  "store_version": 2,
  "generation": 1,
  "subject_id": "subj_1",
  "request_id": "req_example",
  "subject_revision": "rev-2",
  "created_at": "2026-12-17T00:00:00.000Z"
}
```

Legacy v1 marker (non-authoritative, write/migrate paths only):
`<storeDir>/.migration-v2.json` with `{ version: 2, legacy_fingerprint,
imported_count, completed_at }`.

## 2. AC 矩阵

| AC | Requirement | 可核验断言 (before → after) |
|---|---|---|
| AC-1 | REQ-TRI-011, REQ-TRI-012, REQ-TRI-003 | Before: one shared `hitl-requests.json` for all cards. After: registering `req_a` and `req_b` creates `r-<sha256_hex>.r000001.json` files with distinct lowercase 64-hex names, `store_version:2`, unique `write_id`; every transition publishes rev `k+1`; mutating `req_a` never touches `req_b` files; revision files are immutable after publish (`open` write does not overwrite target). |
| AC-2 | REQ-TRI-011, REQ-TRI-013 | Before: whole-file rewrite via one temp. After: each publish writes unique `wx` temp (0600) then `fs.linkSync(tmp, targetRev)` (atomic no-clobber) and unlinks temp; dir mode `0700`; readers use highest valid revision and ignore incomplete temps; a losing writer gets `EEXIST` and re-reads without overwriting. |
| AC-3 | REQ-TRI-012, REQ-TRI-011 | Before: `.lock` + `.reclaim` O_EXCL polling, separate `.claim`. After: after register/resolve/beginProcessing/commit/rollback/crash simulation, store dir contains zero `*.lock`/`*.reclaim`/`*.claim`; source contains no lock/reclaim/claim helpers and no check-then-rename CAS; concurrent `beginProcessing` on one request yields exactly one `ok:true` and others `already_processing`; lease lives in revision record (`lease_id`, `lease_expires_at`). |
| AC-4 | REQ-TRI-016, REQ-TRI-005 | Before: records only in v1 `hitl-requests.json`; constructor/read may write. After: pure reads (`new`, `get`, `list`, `getStatus`, `--status`, `get_decision_status`) perform zero disk writes — no `<store>.d/`, no markers, no import, no compaction; write path or `migrate()` imports each legacy record once to rev 1 with `execution:null`, preserves fields, is idempotent, and legacy file content/inode/mtime is unchanged; corrupt legacy fails closed before any overwrite. |
| AC-5 | REQ-TRI-011, REQ-TRI-013 | Before: single-writer base64url/existing file check. After: case-folding pair `aaa` vs `aaG` (and `req_abc` vs `req_abC`) map to distinct sha256 hex files; a revision file whose `record.request_id` does not hash to its filename prefix is rejected as `corrupt` with zero writes; no rename-over-revision path. |
| AC-6 | REQ-TRI-014 | Before: supersede scans one shared map with `>=` ambiguity. After: subject generation files `s-<sha256_hex(subject_id)>.g<6digit>.json` allocated atomically; concurrent same-subject sends behind a process barrier get `G1 < G2`, `G2` stays pending, `G1` is invalidated (`subject_generation < Gmax` only); resolved/applied/failed/cancelled/invalidated/expired untouched; crash-mid-scan retries converge with no loss/duplication; zero mutual invalidation. |
| AC-7 | REQ-TRI-015 | Before: compaction trims single file at 2000 with no re-verification. After: >2000 terminal records (with >60s age) trim oldest terminal to 2000 on write paths; candidates updated/changed/terminal-state-invalidated between selection and unlink are re-verified and skipped; pending/processing/within-grace/recently-updated never deleted; orphan temp cleanup only on write paths; legacy untouched. |
| AC-8 | REQ-TRI-012, REQ-TRI-014 | Before: shared lock serializes writes. After: concurrent children updating different ids lose zero updates; barrier concurrent `beginProcessing` on same id → exactly one winner; barrier concurrent `applied` vs `failed` → exactly one terminal winner, loser `conflict`/`already_*`/`execution_conflict`; zero partial/corrupt files. |
| AC-9 | REQ-TRI-001, REQ-TRI-003 | Before: status set has 6 values and no receipt. After: `resolved → applied` and `resolved → failed` succeed; reports from `pending`/`processing`/`expired`/`invalidated`/`cancelled` return `not_resolved`; unknown id returns `not_found`; full 9-state × method matrix rejects terminal states before evaluating `expires_at`/lease (including `applied` past `expires_at`), zero writes. |
| AC-10 | REQ-TRI-004, REQ-TRI-002 | After: repeat same outcome + equal `execution_id` (both `null` equals) → `{ok:true,idempotent:true,already:true}` with no revision bump; same outcome + unequal `execution_id` (incl. `null` vs `"exec-1"`) → `execution_conflict`; opposite outcome → `already_applied`/`already_failed`; `resolution` bytes unchanged; `execution_id` not treated as fencing/auth. |
| AC-11 | REQ-TRI-002, REQ-TRI-005, REQ-TRI-019 | After: legacy record without `execution` reads as `execution:null` and supports receipt report; `isDecisionResolved` true only for `resolved`/`applied`/`failed`; `getStatus` pure projection with no credentials/network/writes; all 480 baseline behaviors remain green (only intentional layout/tool-count test updates). |
| AC-12 | REQ-TRI-006, REQ-TRI-007 | After: `renderAppliedDecisionCard` / `renderFailedDecisionCard` return locked Card 2.0 with title prefixes, `✅ 已执行`/`⚠️ 执行失败`, escaped choice/summary, truncation; Markdown/HTML injection and control chars escaped/rejected; no buttons/forms and no stack traces. |
| AC-13 | REQ-TRI-006, REQ-TRI-007 | After: successful mark patches card once; patch network failure keeps committed receipt, returns `patched:false` + scrubbed one-line `patch_error`, records `card_patch_error`; idempotent retry with prior patch failure repatches and records `card_patched_at`; secrets appear only as `[REDACTED]`. |
| AC-14 | REQ-TRI-008 | After: CLI parses/validates new flags and mutual exclusions; `--apply`/`--fail` live JSON/exit codes cover success/idempotent/conflict (`EXECUTION_CONFLICT`)/not-found/not-resolved; `--dry-run` previews with zero store mutation/credentials; `--status` pure-read never loads env/SDK and writes nothing; usage includes new flags; invalid inputs exit 2. |
| AC-15 | REQ-TRI-009 | After: MCP `tools/list` exposes 9 tools with the 3 new names and strict schemas; mark success/idempotent/conflict/not-found/not-resolved envelopes match CLI vocabulary; `dry_run:true` needs no credentials; `get_decision_status` pure-read with no credentials/network/disk writes; existing 6 tool contracts unchanged. |
| AC-16 | REQ-TRI-010 | After: clicking a card already `applied`/`failed` returns matching locked card+toast with no store write/webhook forward/dedupe entry; late background `commitResolved` refusal renders receipt card; existing callback tests unchanged. |
| AC-17 | REQ-TRI-007, REQ-TRI-011, REQ-TRI-012, REQ-TRI-013 | After: path traversal/invalid `request_id` cannot escape store dir; sha256 hex path round-trip and case-folding safety; files `0600`/dir `0700`; scrub-before-validate tests at store and service layer cover `summary`/`reported_by`/`patch_error` through store, CLI, MCP, logs, and card; corrupt records fail closed. |
| AC-18 | REQ-TRI-019 | After: `agent_hitl_v1` and legacy `orca_hitl_v1` callback payloads parse identically; forwarded webhook payload and `hitl:<request_id>` idempotency key unchanged; reply/table/image/reaction/card send contracts unchanged. |
| AC-19 | REQ-TRI-020, REQ-TRI-017, REQ-TRI-018 | After: `docs/protocol.md`, `README.md`, `CHANGELOG.md`, `skills/agent-lark-ui/SKILL.md` document immutable revision layout, sha256 filenames, subject generations, pure-read path, clean cutover (stop/drain legacy writers; no concurrent-writer claim), rollback caveat, receipt/CLI/MCP/scrub; `test/skill-drift.test.mjs` green. |
| AC-20 | REQ-TRI-021 | After: zero new dependencies; `npm pack --dry-run --json` lists 52 files with zero `specs/` entries; Phase 0 diff touches only `specs/features/tri-state-receipt-and-per-request-store/` (no `src/`, `bin/`, `test/`, `package.json`, `skills/`, `README.md`). |
| AC-21 | REQ-TRI-022 | After: `npm run check:leaks` reports 0 findings on base and each slice; no absolute home paths, private identifiers, or banned operational terms in capsule/docs. |
| AC-22 | REQ-TRI-022 | After: `npm test` passes; `loopx-flow doctor` exits 0; `loopx-flow pre-review --l0-only --json` exits 0 with 0 violations; `~/.loopx/registry.global.json` SHA-256 is byte-identical before/after Phase 0; Gate 1/Gate 2 remain unapproved. |

## 3. Scope

- **In scope**:
  - Slice 1: immutable per-request revision-file `HitlRequestStore` backend
    (sha256 hex names, kernel-atomic `fs.linkSync` CAS), removal of
    `.lock`/`.reclaim`/claim files, subject-generation supersede, pure-read
    zero-write path, clean-cutover lazy import/`migrate()`, reverified
    compaction/cleanup, store tests, store docs.
  - Slice 2: `resolved → applied | failed` lifecycle, `execution` receipt,
    unified terminal guard order, `execution_id` truth table, scrubbing
    boundary/order, `renderAppliedDecisionCard` / `renderFailedDecisionCard`,
    second best-effort card patch, callback receipt handling, CLI
    `--apply`/`--fail`/`--status`/`--summary`/`--execution-id`/`--reported-by`,
    MCP `mark_decision_applied`/`mark_decision_failed`/`get_decision_status`,
    docs/SKILL sync, tests.
  - Phase 0 (this PR): the six spec files in this capsule only.
- **Out of scope**:
  - SQLite/external DB/queue/new dependencies; `flock`/native addons.
  - Rolling coexistence with concurrent v0.6.0 writers or mirroring v2 writes
    back to the legacy file (replaced by Clean Cutover).
  - Breaking changes to `agent_hitl_v1`/`orca_hitl_v1` wire payloads, existing
    forwarding shape, existing CLI/MCP contracts.
  - `failed → applied` in-place retry (requires new `DecisionRequest`).
  - Deleting/modifying legacy store file; mirroring v2 writes into legacy file.
  - `execution_id` as fencing token or authorization boundary.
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
| **Run** | `npm test` (`node --test test/*.test.mjs`); new store/migration/revision/barrier/receipt/card/CLI/MCP tests; `npm run check:leaks`; `npm pack --dry-run --json` |
| **Drive** | Real child-process barrier harness (shared start signal) on temp store directories for concurrent `beginProcessing`, concurrent `applied` vs `failed`, and concurrent same-subject supersede; legacy v1 fixtures; CLI subprocess/in-process `main()` invocations; MCP JSON-RPC loopback with injected fake client/sdk and injected scrubber |
| **Observe** | Exact assertion results per AC matrix in `05-evidence.md`; store directory listings (revision files, zero `.lock`/`.reclaim`/`.claim`, no `.d/` created by pure reads); legacy file inode/mtime unchanged; `[REDACTED]` output; exit codes and JSON envelopes |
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
  adapted); new revision/sha256/barrier/subject-generation/pure-read/migration/
  compaction tests green; zero `.lock`/`.reclaim`/`.claim` artifacts or source
  references; pack still 52 files.
- Slice 2: Slice 1 tests green; new receipt/guard-matrix/CLI/MCP/card/scrub
  tests green; existing 6 MCP tools and wire payloads unchanged; pack still 52
  files.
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

- [ ] 【Slice 1】t1: Immutable revision-file layout, sha256 hex names, case-folding tests, atomic publish (`S1-T1`, `S1-T2`).
- [ ] 【Slice 1】t2: Processing lease via revision CAS without `.lock`/`.reclaim`/`.claim` + barrier tests (`S1-T3`).
- [ ] 【Slice 1】t3: Pure-read zero-write path + clean-cutover lazy import/`migrate()` (`S1-T4`).
- [ ] 【Slice 1】t4: Subject-generation supersede + same-subject barrier test (`S1-T5`).
- [ ] 【Slice 1】t5: Reverified compaction, grace window, cleanup, corruption, permissions (`S1-T6`).
- [ ] 【Slice 1】t6: Multi-process barriers/crash tests; locked `STORE_VERSION = 2`; Slice 1 docs/cutover runbook/verification (`S1-T7`, `S1-T8`).
- [ ] 【Slice 2】t7: Receipt state machine, unified terminal guard 9×method matrix, `execution_id` truth table (`S2-T1`).
- [ ] 【Slice 2】t8: Applied/failed cards + callback receipt handling (`S2-T2`, `S2-T3`).
- [ ] 【Slice 2】t9: Service layer, scrub-before-validate, CLI, MCP tools (`S2-T4`, `S2-T5`, `S2-T6`).
- [ ] 【Slice 2】t10: Docs/SKILL sync and final verification (`S2-T7`, `S2-T8`).
- [ ] 【Phase 0】t0: Spec capsule authored and Round 1 findings F1–F10 closed; human Gate 1 review pending (this PR).
