# 02 — Technical Design

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: DRAFT (design for Slice 1 + Slice 2, pending Gate 1 approval; Round 1 F1–F10, Round 2 R2-F1..R2-F5, and Round 3 edges — post-link highest-revision re-scan; duplicate-unbound-`r000001` race + no generation pruning — applied)
- **Anchors**: `REQ-TRI-001..022`, ADR-TRI-001..010

## 1. Architecture overview

```
Send path (agent-lark-send / MCP send_decision_card) — WRITE PATH
  └─ registerAndSupersede(request)
       ├─ lazy import legacy records if missing (read-only legacy source)
       ├─ publish request rev1 r-<req_sha>.r000001.json FIRST (pending, subject_generation:null)
       │    └─ EEXIST → no new generation; if existing bound, reconcile strictly older; idempotent return
       ├─ allocate subject generation G (atomic linkSync s-<subject_sha>.g<G>.json)
       ├─ bind rev2 r-<req_sha>.r000002.json (linkSync, subject_generation:G)
       │    └─ duplicate unbound rev1 race: exactly one r000002 publisher binds G_winner;
       │       loser EEXIST re-reads r000002, adopts G_winner; loser's s-* stays inert orphan (never pruned)
       └─ bound-only Gmax: self-supersede if Gmax>G; invalidate pending/processing with bound gen < Gmax

Click path (bridge card.action.trigger, fast ACK) — WRITE PATH
  └─ beginProcessing(request_id)
       └─ immutable CAS rev k+1: status=processing + lease_id + lease_expires_at
            ├─ loser EEXIST → re-read → already_processing
            └─ background webhook forward (idempotency key hitl:<request_id>)
                 ├─ failure → rollbackPending (CAS rev k+2 → pending)
                 └─ success → commitResolved (CAS rev k+2 → resolved, execution=null)
                      └─ im.message.patch renderResolvedDecisionCard (existing)

Execution receipt path (agent / supervisor) — WRITE PATH
  └─ agent-lark-send --apply|--fail (or MCP mark_decision_applied|mark_decision_failed)
       └─ recordExecution(request_id, {outcome, summary, execution_id, reported_by})
            ├─ scrub free text (service + store) BEFORE length/control-char validation
            ├─ resolved → applied | failed (immutable CAS rev k+1)
            ├─ repeat rules per execution_id truth table (idempotent / execution_conflict / already_*)
            └─ best-effort im.message.patch renderApplied/FailedDecisionCard
                 └─ recordExecutionPatch (metadata-only, non-fatal)

Compaction (write paths only, after a publish) — ATOMIC TOMBSTONE FENCE
  └─ terminalCount > 2000 → rank oldest eligible terminal candidates
       └─ tombstone r-<hash>.r<k+1>.json {status:'compacted', compacted_at} via linkSync FIRST
            ├─ EEXIST → abort candidate (concurrent receipt/patch wins, zero lost receipts)
            └─ success → post-link re-scan, then unlink exact enumerated r000001..r<k> (never wildcard; keep tombstone)

Every revision publish (all write paths) — POST-LINK HIGHEST-REVISION RE-SCAN (Round 3)
  └─ after fs.linkSync(tmp, r-<hash>.r<target>.json) succeeds: re-scan r-<hash>.r*.json
       ├─ max_rev === target and no compacted tombstone at > target → ok:true
       └─ max_rev > target → NEVER ok:true: highest is compacted tombstone → reason 'compacted';
            higher active rev → reason 'revision_conflict'; dominating revision left intact

Pure-read path — ZERO DISK WRITES
  └─ HitlRequestStore constructor / get / list / getStatus
  └─ agent-lark-send --status / MCP get_decision_status
       └─ merge highest valid r-<hash>.rNNNNNN.json + legacy hitl-requests.json in memory only
          (never create dirs, never import, never write markers, never compact; compacted = absent)
```

## 2. Module responsibilities

| Module | Slice | Changes |
|---|---|---|
| `src/hitl-store.mjs` | 1 + 2 | Immutable revision-file engine (`linkSync` CAS), sha256 hex filenames, subject generation files, lease-in-record (no claim file), pure-read path vs write-path lazy import, explicit `migrate()`, reverified compaction, `STORE_VERSION = 2`, `recordExecution`, `recordExecutionPatch`, `getStatus`, `isDecisionResolved`, unified guard order |
| `src/hitl-card.mjs` | 2 | `renderAppliedDecisionCard`, `renderFailedDecisionCard` |
| `src/hitl-callback.mjs` | 2 | Treat `applied`/`failed` as resolved terminals on duplicate clicks; return matching locked card; never re-forward webhook |
| `src/decision-send.mjs` | 2 | `updateDecisionExecution`, `getDecisionStatus`, CLI flags/usage/parsing/main, scrub-before-validate pipeline, `EXECUTION_CONFLICT` mapping |
| `src/mcp-server.mjs` | 2 | New tool schemas/handlers, dry-run + scrub + error envelopes, pure-read status tool, instructions text |
| `src/index.mjs` | 1 + 2 | Export `STORE_VERSION` (2), `isDecisionResolved`, new store helpers/renderers/constants |
| `src/bridge.mjs` | 1 (verify only) | Constructor/API contract unchanged; patch wiring unchanged |
| `bin/agent-lark-send.mjs` | 2 (verify only) | Thin wrapper; no change expected beyond usage passthrough |
| `docs/protocol.md`, `README.md`, `CHANGELOG.md`, `skills/agent-lark-ui/SKILL.md` | 1 + 2 | Store layout/cutover (Slice 1); tri-state, CLI, MCP, Skill routes (Slice 2) |
| `test/*` | 1 + 2 | New/updated tests per `03-tasks.md` |

No new runtime dependency; Node.js ≥ 22 built-ins only (`node:fs`,
`node:path`, `node:crypto`).

## 3. Data model

### 3.1 Status enum

```ts
type DecisionStatus =
  | 'pending'      // registered, interactive card live
  | 'processing'   // callback accepted, webhook delivery in flight
  | 'resolved'     // operator chose + webhook returned 2xx
  | 'applied'      // execution receipt success
  | 'failed'       // execution receipt failure
  | 'expired'
  | 'invalidated'
  | 'cancelled';

const TERMINAL_STATUSES = new Set([
  'resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled',
]);
const RESOLVED_TERMINAL_STATUSES = new Set(['resolved', 'applied', 'failed']);
const isDecisionResolved = (record) =>
  Boolean(record) && RESOLVED_TERMINAL_STATUSES.has(record.status);

// Internal-only tombstone status (compaction revision): never exposed in
// DecisionStatus projections; pure reads treat a compacted request as absent
// and writes fail closed with reason 'compacted'.
const COMPACTED_STATUS = 'compacted';
```

### 3.2 Record (public shape, unchanged + additive fields)

```json
{
  "request_id": "req_example_approval_001",
  "status": "applied",
  "processing": null,
  "last_error": null,
  "request": { "protocol": "agent_hitl_v1", "...": "DecisionRequest snapshot" },
  "message_id": "om_example_msg_001",
  "chat_id": "oc_example_chat_001",
  "subject_id": "pr:repo#42",
  "subject_revision": "abc1234",
  "subject_generation": 2,
  "created_at": "2026-12-17T06:00:00.000Z",
  "expires_at": "2026-12-18T00:00:00.000Z",
  "resolution": {
    "choice_id": "approve_merge",
    "choice_label": "✅ 批准合入",
    "input_text": "",
    "operator_id": "ou_example_user_001",
    "resolved_at": "2026-12-17T08:00:00.000Z",
    "event_id": "evt_example_001"
  },
  "execution": {
    "outcome": "applied",
    "summary": "Merged PR #42 at abc1234",
    "execution_id": "exec_pr42_abc1234",
    "reported_by": "worker:pr-review",
    "reported_at": "2026-12-17T08:15:00.000Z",
    "card_patched_at": "2026-12-17T08:15:01.000Z",
    "card_patch_error": null
  },
  "updated_at": "2026-12-17T08:15:01.000Z"
}
```

Rules:
- `execution` is `null` before a receipt is reported; legacy imports get
  `execution: null` in memory/persisted v2 envelope.
- `summary`, `execution_id`, `reported_by` are `null` when omitted.
- `subject_generation` is `null` on the register-first rev 1 and an integer
  ≥ 1 once bound at rev 2 (or the next revision after a crash) for v2
  subject-bound requests; legacy/records without it behave as generation 0
  for supersede ordering. `Gmax` counts only generation files whose
  referenced request has a matching bound `subject_generation === G`.
- `processing` (while active):
  `{lease_id, operator_id, event_id, choice_id, choice_label, input_text,
  started_at, lease_expires_at}`. `lease_expires_at` is
  `started_at + processingLeaseMs`; legacy records missing it derive from
  `started_at + processingLeaseMs`.
- `execution` is immutable once set except `card_patched_at` /
  `card_patch_error` written by `recordExecutionPatch`.
- `record.resolution` is never modified by receipt transitions.

### 3.3 Free-text rewriting & validation order (F9)

All free-text fields are scrubbed BEFORE length/control-char validation:

```
raw input (summary | reported_by | patch_error)
  1. type check (string | null/undefined -> normalized null; non-string -> invalid)
  2. service-layer scrub with active secrets (CLI/MCP)              [service]
  3. store built-in token/URL redaction + optional injected scrubber [store]
  4. length limit: summary/patch_error <= 500 code units; reported_by <= 128
  5. control-char reject: /[\u0000-\u001f\u007f-\u009f]/ (includes CR/LF)
  6. accept scrubbed value
```

- Store built-in redaction patterns: `Bearer\s+\S+`, key/value assignments
  `(?i)(token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+`, and
  `https?://[^\s]+` URLs → `[REDACTED]`.
- Service layer additionally scrubs configured secrets (`LARK_APP_SECRET`,
  `FEISHU_APP_SECRET`, `LARK_APP_ID`, `FEISHU_APP_ID`, `AGENT_WEBHOOK_URL`,
  config `appSecret`/`appId`/`webhookUrl`, percent-encoded variants).
- Multi-line error objects: service extracts the first line as wire
  normalization before submitting, then scrubs; the store still rejects any
  input containing CR/LF/control chars after scrubbing. Direct store callers
  passing newlines get `invalid_execution`/validation error, never persistence.
- `execution_id` / `request_id` are identifiers (not free text): validated
  against `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, max 128.

### 3.4 Immutable revision files & subject generation files (F1/F2/F4/F10)

Store directory:
`<dirname(filePath)>/<basename(filePath)>.d/` (default
`.runtime/hitl-requests.json.d/`).

Request revision filename:
`r-<sha256_hex(request_id)>.r<revision padded to 6 digits>.json`
- `sha256_hex` = 64 lowercase hex chars of SHA-256(UTF-8 request_id).
- Example: `r-7f83...e2.r000001.json`, `r-7f83...e2.r000002.json`.
- Regex: `^r-[0-9a-f]{64}\.r\d{6}\.json$` (80 chars total; case-folding-safe).

Revision envelope (immutable):
```json
{
  "store_version": 2,
  "revision": 2,
  "write_id": "b3f1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "record": { "request_id": "req_example_approval_001", "...": "..." }
}
```
Validation on read:
- regex filename match; parse JSON; `store_version === 2`;
  `envelope.revision === filenameRevision`;
  `sha256(record.request_id) === filenameHash`; `write_id` non-empty string.
- Any violation/corrupt content → `HitlStoreError` containing `corrupt`
  (fail closed; never fall back to a lower revision for that request).

Subject generation filename:
`s-<sha256_hex(subject_id)>.g<generation padded to 6 digits>.json`
Regex `^s-[0-9a-f]{64}\.g\d{6}\.json$` (80 chars).
Envelope:
```json
{
  "store_version": 2,
  "generation": 2,
  "subject_id": "pr:repo#42",
  "request_id": "req_example_approval_001",
  "subject_revision": "abc1234",
  "created_at": "2026-12-17T08:00:00.000Z"
}
```
Validation: `store_version === 2`, `generation === filenameGeneration`,
`sha256(subject_id) === filenameHash`. A generation file counts toward the
supersede bound `Gmax` ONLY when its referenced `request_id` record exists and
its current highest revision has a matching bound `subject_generation ===
generation`; orphan/unreferenced generation files from a mid-crash are ignored
(R2-F2). Generation files are **NEVER deleted or pruned** (no generation
pruning path exists; Round 3), so generation numbers can never be reused;
unreferenced generation files from a mid-crash or a lost duplicate race remain
permanently inert and are ignored by bound-only `Gmax`.

Temp files: `.tmp-<pid>-<uuid>` in store directory (`wx`, mode `0600`),
removed after link (best-effort). Orphan `.tmp-*` older than 10 minutes are
removed only on write-path cleanup. No `.claim`, `.lock`, `.reclaim` files
exist.

**Revision retention (R2-F1)**: every published revision file
`r000001..r(k)` stays intact for the whole active lifecycle of the request
(roughly 3–6 small ~1 KB files per request). Normal transitions NEVER unlink
or recycle an existing revision slot; a lagging writer targeting any slot
`≤ k` is guaranteed to get `EEXIST`, and readers never hit `ENOENT` on an
active request. Only write-path compaction (using the tombstone fence below)
may unlink old revisions `r000001..r<k>` after publishing `r<k+1>`.

**Tombstone revision (R2-F3)**: compaction publishes one immutable final
revision `r-<sha256_hex(request_id)>.r<k+1>.json` with:
```json
{
  "store_version": 2,
  "revision": 3,
  "write_id": "b3f1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
  "record": {
    "request_id": "req_example_approval_001",
    "status": "compacted",
    "compacted_at": "2026-12-17T09:00:00.000Z"
  }
}
```
Validation follows the same revision-envelope rules (version 2, revision
matches filename, `sha256(record.request_id)` matches prefix, `write_id`
non-empty). A highest valid revision with `status:'compacted'` is an internal
tombstone: pure reads treat the request as absent (`get` → `null`, `getStatus`
`found:false`, omitted from `list`); writes fail closed with `compacted`; no
older revision is ever read or resurrected. The tombstone is retained (never
unlinked by cleanup/compaction).

**Post-link highest-revision re-scan (Round 3)**: after ANY mutation succeeds
at `fs.linkSync(tmp, r-<hash>.r<target>.json)` (every write method and the
compaction tombstone publish), the writer MUST immediately re-scan
`r-<hash>.r*.json` and verify that `<target>` is strictly the highest revision
(`max_rev === target` and no `compacted` tombstone exists at `> target`). If a
higher revision `> target` or a `compacted` tombstone exists at `> target`
(e.g. a lagging writer recreated a lower slot `≤ k` after compaction published
`r<k+1>` `compacted` and unlinked `r1..rk`), the writer MUST NOT report
`ok:true`: it returns `{ok:false, reason:'compacted'}` when the highest
revision is a `compacted` tombstone, or `{ok:false, reason:'revision_conflict'}`
for a higher active revision, and leaves the dominating revision/tombstone
intact. The writer MAY unlink ONLY its own just-linked `r<target>` file after
verifying `max_rev > target`, or leave it dominated because readers strictly
pick `max_rev`. It never unlinks any higher revision or tombstone. Generation
file publishes (`s-*.gG.json`) have no revision ordering and are not re-scanned.

## 4. State machine

### 4.1 Transitions

```
                    ┌─────────────── rollback / stale lease reclaim ──────────────┐
                    ▼                                                             │
 pending ──beginProcessing──► processing ──commitResolved──► resolved ──report──► applied
   │  │                          │                                │        └────► failed
   │  └─cancel──► cancelled      └─(webhook failure)──────────────┘
   ├─invalidate──► invalidated
   ├─markExpired──► expired
   └─resolve direct syscall──► resolved
```

`applied` and `failed` are reachable ONLY via `recordExecution` from
`resolved`. Every transition writes one new immutable revision file.

### 4.2 Unified terminal guard order (F6/R2-F4)

Every mutation method (`resolve`, `beginProcessing`, `commitResolved`,
`rollbackPending`, `markExpired`, `invalidate`, `cancel`, `recordExecution`,
`recordExecutionPatch`, and each record in `reclaimStaleProcessing`) MUST
evaluate guards in this order:

1. **Existence**: missing → `not_found`. A current highest revision with
   `status:'compacted'` fails closed with `compacted` (zero writes).
2. **Terminal status guard FIRST** (before `expires_at`, `lease_id`, revision,
   or method-specific input checks). **Default: reject ALL terminal statuses
   with zero writes.** There are **ONLY THREE explicit exceptions** that can
   succeed with a change:
   - **(a)** `recordExecution` transitioning `resolved → applied | failed`;
   - **(b)** `recordExecution` idempotent replay matching `(status,
     execution_id)` (both `null` equal) → `{ok:true, idempotent:true,
     already:true}`, zero writes;
   - **(c)** `recordExecutionPatch` updating patch metadata
     (`card_patched_at` / `card_patch_error`) only on `applied`/`failed`.
   Exact expected reason codes per method:
   | Method | `resolved` | `applied` | `failed` | `expired` | `invalidated` | `cancelled` |
   |---|---|---|---|---|---|---|
   | `resolve` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
   | `beginProcessing` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
   | `commitResolved` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
   | `rollbackPending` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
   | `markExpired` | `already_resolved` | `already_applied` | `already_failed` | `already_expired` | `invalidated` | `cancelled` |
   | `invalidate` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `{ok:true}` existing no-op, zero writes | `cancelled` |
   | `cancel` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `{ok:true}` existing no-op, zero writes |
   | `recordExecution` | exception (a): transition `applied`/`failed` | exception (b) truth table; else `already_applied`/`execution_conflict` | exception (b) truth table; else `already_failed`/`execution_conflict` | `not_resolved` | `not_resolved` | `not_resolved` |
   | `recordExecutionPatch` | `not_resolved` | exception (c): metadata-only update allowed | exception (c): metadata-only update allowed | `not_resolved` | `not_resolved` | `not_resolved` |
   | `reclaimStaleProcessing` | skip, zero writes | skip, zero writes | skip, zero writes | skip, zero writes | skip, zero writes | skip, zero writes |
   The two existing same-target no-ops (`invalidate` on `invalidated`,
   `cancel` on `cancelled`) are read-only idempotent responses, not
   transitions; no terminal record is ever mutated except exceptions (a)–(c).
   `pending`/`processing` receipt reports return `not_resolved`.
3. **Non-terminal (`pending`/`processing`) method-specific checks** (only
   reached when the terminal guard above did not reject):
   - `resolve`: `isExpired` → CAS to `expired` + return `expired`; else
     transition to `resolved`.
   - `beginProcessing`: `isExpired` → CAS to `expired` + return `expired`;
     `processing` with active lease → `already_processing`; `processing` with
     stale lease → CAS rev `k+1` to new `processing` with fresh lease;
     `pending` → CAS rev `k+1` to `processing`.
   - `commitResolved`: must be `processing` (else `not_processing`), lease must
     match (else `lease_mismatch`), then CAS rev `k+1` to `resolved`.
   - `rollbackPending`: must be `processing` (else `not_processing`), lease must
     match (else `lease_mismatch`), then CAS rev `k+1` to `pending`.
   - `reclaimStaleProcessing`: only stale `processing` records; CAS rev `k+1` to
     `pending` with `processing:null`.
   - `markExpired`: terminal guard, then CAS rev `k+1` to `expired`.
   - `invalidate` / `cancel`: terminal guard, then target-status idempotent or
     CAS rev `k+1` to `invalidated` / `cancelled`.
   - `recordExecution`: terminal guard handled by §4.3; non-terminal
     (`pending`/`processing`/`expired`/`invalidated`/`cancelled`) → `not_resolved`.
   - `recordExecutionPatch`: exception (c) on `applied`/`failed`; every other
     status → `not_resolved` with zero writes.

Invariant test: an `applied` (or `failed`) record with `expires_at` in the past
returns `already_applied` / `already_failed` for all non-exempt methods and is
never converted to `expired` or returned as `expired`. Required full 9-status
× method matrix test, including the explicit (a)–(c) exceptions and exact
reason codes above.

### 4.3 `recordExecution` repeat/conflict truth table (F8)

`execution_id` is a receipt **deduplication / correlation ID** only (not
fencing/authorization). Let `same = existing.execution_id === incoming.execution_id`
(two `null`s are equal; `null` vs `"exec-1"` is NOT equal).

| Current status | Report | Condition | Result |
|---|---|---|---|
| `resolved` | `applied` | n/a | transition; `{ok:true, changed:true, record}` |
| `resolved` | `failed` | n/a | transition; `{ok:true, changed:true, record}` |
| `applied` | `applied` | `same` | `{ok:true, idempotent:true, already:true}` (no write, no rev bump) |
| `applied` | `applied` | `!same` | `{ok:false, reason:'execution_conflict'}` (no write) |
| `failed` | `failed` | `same` | `{ok:true, idempotent:true, already:true}` (no write) |
| `failed` | `failed` | `!same` | `{ok:false, reason:'execution_conflict'}` (no write) |
| `applied` | `failed` | any | `{ok:false, reason:'already_applied'}` (no write) |
| `failed` | `applied` | any | `{ok:false, reason:'already_failed'}` (no write) |
| `pending`/`processing`/`expired`/`invalidated`/`cancelled` | either | any | `{ok:false, reason:'not_resolved'}` (no write) |
| missing | either | any | `{ok:false, reason:'not_found', record:null}` |

All conflict/idempotent paths write nothing and do not patch cards. Service
layer patches the card only when `changed:true`, or when `idempotent:true` and
`record.execution.card_patched_at == null` (repairing a prior patch failure).

### 4.4 Callback handler behaviour for terminal receipt states

- `record.status === 'resolved'` → existing `resolvedResponse` (toast
  `该决策已处理`, card `renderResolvedDecisionCard`).
- `record.status === 'applied'` → toast `该决策已执行`; card
  `renderAppliedDecisionCard(record.request, record.execution)`; no webhook
  forward, no store write.
- `record.status === 'failed'` → toast `该决策执行失败`; card
  `renderFailedDecisionCard(record.request, record.execution)`; no webhook
  forward, no store write.
- Late background `commitResolved` refusal: if current record is
  `applied`/`failed`, render matching receipt card; never render resolved.

## 5. Card rendering design (Slice 2)

New exported functions in `src/hitl-card.mjs`:

```ts
export function renderAppliedDecisionCard(request, info = {})
export function renderFailedDecisionCard(request, info = {})
```

`info`:
```ts
{
  outcome?: 'applied' | 'failed',
  summary?: string | null,
  choice_label?: string | null,
  reported_by?: string | null,
  at?: string,            // ISO timestamp; injectable for tests
  execution?: ExecutionReceipt | null,
}
```

- **Applied card**: title prefix `[已执行 · ${source_bot}] `; green header
  template; locked (no buttons/forms/inputs); markdown:
  `**✅ 已执行**`, optional `选择：<escaped choice_label>`, optional
  `结果：<escaped summary>`, `回执时间：<formatted clock>`.
- **Failed card**: title prefix `[执行失败 · ${source_bot}] `; red/danger
  header template; locked; markdown: `**⚠️ 执行失败**`, optional choice,
  `原因：<escaped summary>` or fallback
  `执行未成功完成，请联系发起方确认。`, timestamp.
- Renderer defensively truncates summary/choice to ≤500 chars before wrapping,
  strips CR/LF, and applies `escapeMarkdownText`; card JSON deterministic for
  identical inputs given fixed `info.at`. No stacks/raw errors/secrets.

Patch flow (`updateDecisionExecution`):
1. On `changed:true` or idempotent repair, render receipt card.
2. `dry_run`: return `{ok:true, dry_run:true, action, request_id, status,
   card, execution, ...}` without credentials, store mutation, or Feishu.
3. Else if client and `record.message_id`: call existing `patchDecisionCard`;
   errors caught, first-line normalized, scrubbed, ≤500, no control chars.
4. `store.recordExecutionPatch(request_id, {ok, error, now})`; failure is
   non-fatal (logged warning, state remains committed).
5. Output:
   `{ok:true, action:'apply'|'fail', request_id, status, message_id,
   patched:boolean, execution, ...(idempotent?{idempotent:true,already:true}:{}),
   ...(patch_error?{patch_error}:{})}`.

## 6. Store API (Slice 1 + 2)

Constructor and existing methods keep signatures; constructor and read methods
perform ZERO disk writes (F7):

```ts
export const STORE_VERSION = 2;  // locked (F10)

new HitlRequestStore({
  filePath?: string | null,       // null = in-memory; no disk writes ever
  now?: () => Date | string | number,
  processingLeaseMs?: number,
  scrubber?: (text: string) => string, // optional extra free-text scrubber (F9)
})

// Pure-read methods (ZERO writes: no mkdir, no import, no marker, no cleanup):
get(requestId): Record | null
list(): Record[]
getStatus(requestId): DecisionStatusProjection
// isExpired/isProcessingStale: pure helpers

// Write-path migration:
migrate(): { ok: true, imported: number, skipped: number, legacy_found: boolean }

// Existing write methods (write-path lazy import first; immutable CAS publish):
register(request, meta?, options?): { ok, created, record }
registerAndSupersede(request, meta?, options?): { ok, created, record, superseded }
resolve(requestId, resolution, now?): { ok, reason?, record }
beginProcessing(requestId, processing?, now?): { ok, reason?, record }
commitResolved(requestId, resolution, options?): { ok, reason?, record }
rollbackPending(requestId, options?, extra?): { ok, reason?, record }
markExpired(requestId, reason?, now?): { ok, reason?, record }
invalidate(requestId, options?): { ok, reason?, record }
cancel(requestId, options?): { ok, reason?, record }
reclaimStaleProcessing(now?, { leaseMs? }?): string[]

// New receipt methods:
recordExecution(requestId, {
  outcome: 'applied' | 'failed',
  summary?: string | null,
  execution_id?: string | null,
  reported_by?: string | null,
  now?: Date | string | number,
}): { ok, reason?, idempotent?, changed?, record }
markApplied(requestId, execution?, options?): result
markFailed(requestId, execution?, options?): result
recordExecutionPatch(requestId, { ok, error?, now? }): { ok, reason?, record }
```

In-memory mode (`filePath: null`) keeps `Map<requestId, {revision, record}>`
with the same state machine and lease semantics; no file IO.

Reasons: `not_found`, `not_resolved`, `already_applied`, `already_failed`,
`execution_conflict`, `invalid_execution`, `conflict`, `already_resolved`,
`not_processing`, `lease_mismatch`, `expired`, `already_expired`,
`invalidated`, `cancelled`, `compacted`, `revision_conflict`. Thrown
`HitlStoreError` for corrupt
files, IO errors, permission errors.

## 7. CLI and MCP contracts

### 7.1 CLI (`agent-lark-send` / `src/decision-send.mjs`)

Usage additions:
```
Execution receipt options:
  --apply <request_id>      Report resolved choice executed successfully (applied)
  --fail <request_id>       Report resolved choice execution failed (failed)
  --status <request_id>     Read-only: print decision status + execution receipt
  --summary <text>          Optional concise summary for --apply / --fail (<= 500 chars)
  --execution-id <id>       Optional receipt deduplication/correlation id
  --reported-by <label>     Optional reporter label for --apply / --fail
```

Validation/rules:
- Exactly one mode of `--request`, `--invalidate`, `--cancel`, `--apply`,
  `--fail`, `--status`, `--schema`, `--blocks-schema` (help/version excluded).
- `--summary`, `--execution-id`, `--reported-by` legal only with `--apply` /
  `--fail`.
- Scrubbing (F9) happens before length/control-char validation; invalid input
  → usage error exit 2 with no store read/write.
- `--dry-run` with `--apply`/`--fail` returns preview + rendered card with no
  store mutation and no credential load; with `--status` it has no effect.
- `--status` uses the pure-read path: never loads `.env`/SDK/client, never
  creates directories, never writes markers/imports/compacts.

JSON outputs (single line):
- Mark live: `{ok:true, action:'apply'|'fail', request_id, status,
  message_id, patched, idempotent, execution, ...(patch_error?)}`. Idempotent
  adds `idempotent:true, already:true`; patch failure adds scrubbed
  `patch_error` and `patched:false`.
- Mark dry-run: `{ok:true, dry_run:true, action, request_id, status,
  message_id, card, execution}`.
- Conflict: `{ok:false, code, action, request_id, status, message}` with codes:
  `NOT_FOUND` (exit 1), `NOT_RESOLVED` (exit 1), `ALREADY_APPLIED` (exit 1),
  `ALREADY_FAILED` (exit 1), `EXECUTION_CONFLICT` (exit 1),
  `INVALID_ARGUMENTS`/usage (exit 2), `STORE_ERROR` (exit 1).
- Status found: `{ok:true, found:true, request_id, status, decision_resolved,
  resolution, execution, message_id, chat_id, created_at, expires_at,
  updated_at}`. Not found: `{ok:false, code:'NOT_FOUND', found:false,
  request_id, message}`, exit 1.

### 7.2 MCP tools (`src/mcp-server.mjs`)

Additive `MCP_TOOLS` entries (6 → 9; existing 6 byte-compatible):
| Tool | Input schema |
|---|---|
| `mark_decision_applied` | `request_id` required (pattern/length as lifecycle), `summary` ≤500 optional, `execution_id` ≤128 pattern optional, `reported_by` ≤128 optional, `store_path` ≤1024 optional, `dry_run` boolean default false |
| `mark_decision_failed` | same |
| `get_decision_status` | `request_id` required, `store_path` ≤1024 optional |

All `additionalProperties:false`. `get_decision_status` is the pure-read path:
no `loadConfig`, no `loadSdk`, no network, no disk writes. Mark tools honor
`dry_run:true` without credentials; error envelopes
`{ok:false, code, tool, request_id, message}` with single-line scrubbed
messages and codes including `EXECUTION_CONFLICT`. `initialize` instructions
and README/SKILL mention receipt tools and that `resolved` is not execution
success.

## 8. Store algorithms

### 8.1 Path derivation and naming (F2)

```
storeDir = path.join(path.dirname(filePath), `${path.basename(filePath)}.d`)
requestHash(id) = sha256HexLowercase(utf8(id))            // 64 chars
requestRevPath(id, rev) =
  path.join(storeDir, `r-${requestHash(id)}.r${String(rev).padStart(6,'0')}.json`)
subjectHash(subjectId) = sha256HexLowercase(utf8(subjectId))
subjectGenPath(subjectId, gen) =
  path.join(storeDir, `s-${subjectHash(subjectId)}.g${String(gen).padStart(6,'0')}.json`)
```

- Validate `request_id` with `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` before
  hashing. On read of any `r-*` file, verify parsed `record.request_id` hashes
  to the 64-hex prefix and matches the requested id; on `s-*` verify parsed
  `subject_id` hashes to prefix and `generation` matches filename.
- Case-folding test pair: `aaa` and `aaG`,
  `req_abc` and `req_abC` produce distinct sha256 prefixes/files.

### 8.2 Pure-read path (F7) — zero disk writes

`constructor`, `get`, `list`, `getStatus`, `isExpired`,
`isProcessingStale`, CLI `--status`, MCP `get_decision_status`:
- Never call `mkdirSync`, `writeFileSync`, `openSync`, `linkSync`, `renameSync`,
  `unlinkSync`, or `migrate()`.
- `get(id)`: locate files matching `r-<sha(id)>.r*.json` in `storeDir`
  (if dir missing → no files). Parse all matching valid revision envelopes,
  pick highest valid `revision`. A corrupt matching revision throws
  `HitlStoreError('corrupt')`. If the highest valid revision is a tombstone
  (`record.status === 'compacted'`), the request is treated as absent (`null`);
  never fall back to a lower revision. Also read legacy `filePath` (if exists,
  read-only) for same id: if revision file exists it is authoritative; else
  return legacy record with `execution: legacy.execution ?? null`.
- `list()`: readdir (if exists) + legacy read (if exists); build map by
  request_id choosing highest valid revision; skip tombstones
  (`status:'compacted'`); legacy-only ids added read-only (a re-created
  request_id with tombstone is still authoritative/absent); legacy corrupt
  throws; directory/read errors throw `HitlStoreError`. No cache writes to
  disk; process-local cache allowed.
- `getStatus(id)`: pure projection from the same merged record; compacted /
  absent → `found:false`; no write.

### 8.3 Immutable CAS publish (F1/F3)

```
publishRevision(requestId, expectedRev k, nextRecord, writeId):
  1. target = requestRevPath(requestId, k + 1)
  2. temp = path.join(storeDir, `.tmp-${process.pid}-${uuid}`)
  3. write full envelope {store_version:2, revision:k+1, write_id:writeId,
     record: nextRecord} to temp via openSync(temp,'wx',0o600) + writeFileSync
     semantics (synchronous full write + close).
  4. try fs.linkSync(temp, target)               // kernel-atomic, fails EEXIST
     catch error:
       unlink temp (best-effort)
       if error.code === 'EEXIST': return { ok:false, conflict:true }
       throw error
  5. unlink temp (best-effort)
  6. **Post-link re-scan (Round 3)**: re-scan `r-<hash>.r*.json` and compute
     `max_rev` (highest valid revision; fail closed on corrupt).
     - `max_rev === k+1` and no `compacted` tombstone at `> k+1`:
       return { ok:true, revision:k+1, path:target }
     - `max_rev > k+1`: NEVER return ok:true. If the highest revision is a
       `compacted` tombstone return
       { ok:false, dominated:true, reason:'compacted' }; otherwise return
       { ok:false, dominated:true, reason:'revision_conflict' }. Leave the
       dominating higher revision/tombstone intact. MAY unlink ONLY its own
       just-linked `r<target>` file after verifying max_rev > target, or
       leave it dominated (readers strictly pick max_rev); never unlink a
       higher revision/tombstone.
```

Every writer:
1. Ensure write-path migration (`ensureMigratedForWrite()`) only when the
   store has a filePath; then read current highest valid revision `k`
   (fail-closed on corrupt).
2. Evaluate the unified guard order on `current` record.
3. If mutation required and allowed: increment `k+1`, build `nextRecord` with
   `updated_at`, build envelope with unique `write_id`, `publishRevision`.
4. If publish returns `conflict` (`EEXIST`): re-read current highest valid
   revision once and re-evaluate guard:
   - state-derived conflict/idempotent result if applicable
     (`already_processing`, `already_resolved`, `already_applied`,
     `already_failed`, `execution_conflict`, `lease_mismatch`,
     `not_processing`, `expired`, etc.);
   - else return `{ok:false, reason:'conflict'}` (fail closed, zero overwrite,
     no retry loop).
5. Only a publishing winner whose post-link re-scan yields `max_rev === target`
   (no `compacted` tombstone above target) returns `ok:true, changed:true` and
   triggers card patch (unless service-level idempotent repair). A dominated
   lower-slot publish (linkSync succeeded but re-scan found `max_rev > target`,
   e.g. a tombstone published/unlinked while this writer was lagging) MUST NOT
   report `ok:true`: it returns `{ok:false, reason:'compacted'}` (highest is
   `compacted`) or `{ok:false, reason:'revision_conflict'}` (higher active
   rev), leaves the dominating revision/tombstone intact, and never patches a
   card. Generation-file publishes (`s-*.gG.json`) are not re-scanned.
6. Retain ALL revision files `r000001..r(k+1)` intact — never unlink or
   recycle an active slot (R2-F1), so a lagging writer targeting any slot
   `≤ k` always gets `EEXIST`. After publish, trigger write-path orphan-temp
   cleanup and (only if `terminalCount > 2000`) reverified tombstone
   compaction (§8.6).

No `renameSync` onto revision paths; no `.lock`/`.reclaim`; no `.claim`.

### 8.4 `beginProcessing` and leases without a claim file (F3)

- Read current highest valid rev `k`; guard terminal states first (§4.2).
- If non-terminal `expired` status or `isExpired` → CAS rev `k+1` `expired`;
  return `expired`.
- If `status === 'processing'` and lease active
  (`now < lease_expires_at`, or legacy derived `started_at + leaseMs`) →
  return `already_processing` (zero write).
- If `status === 'processing'` and lease stale → CAS rev `k+1` with
  `status:'processing'`, new `lease_id`, `processing:{operator_id, event_id,
  choice_id, choice_label, input_text, started_at, lease_expires_at}`.
- If `status === 'pending'` → same CAS rev `k+1` to processing.
- Publish via `linkSync`; loser receives `EEXIST`, re-reads and sees active
  processing → `already_processing`. Exactly one contender wins per rev.
- `commitResolved` / `rollbackPending`: terminal guard first; require
  `status === 'processing'`; require `processing.lease_id` matches requested
  lease id (missing/mismatch → `lease_mismatch`); CAS rev `k+1` to `resolved`
  (clear `processing`) or `pending` (clear `processing`, set `last_error`).
  On `EEXIST`, re-read and re-evaluate guards against the new highest rev.
- `reclaimStaleProcessing`: for each `processing` record with stale lease,
  CAS rev `k+1` to `pending`, `processing:null`, `last_recovered_at`; skip
  if CAS loses or record changed. Returns reclaimed ids.

### 8.5 Subject supersede: register-first + bound-only `Gmax` (F4/R2-F2)

`registerAndSupersede(request, meta, options)`:
1. If request lacks both `subject_id` and `subject_revision`: behave like
   `register` (create rev1 via `linkSync`; `EEXIST` → read existing, return
   `created:false`), no supersede scan.
2. With subject — **register-first**:
   1. Build rev 1 record with `status:'pending'`, `subject_id`,
      `subject_revision`, `subject_generation: null` (unbound), `execution:
      null`, timestamps. Publish `r-<requestHash>.r000001.json` via temp +
      `fs.linkSync` **FIRST**.
      - On `EEXIST`: do **NOT** allocate a new generation. Read existing
        record at its current highest valid revision.
        - If existing has bound `subject_generation === G_existing` (non-null):
          use `G_existing` as the bound, reconcile same-subject
          pending/processing records with bound `subject_generation <
          G_existing` (strictly older bound generations; CAS each), never
          allocate a generation and never modify the existing record; return
          idempotently (`created:false`, existing record, superseded results).
        - If existing has `subject_generation: null` (crash point CP1: rev 1
          created before bind): continue to step 3.
   2. **Allocate generation + bind** (only newly created rev 1 or unbound CP1
      recovery): scan all `s-<subjectHash>.g*.json` filenames; candidate `G` =
      highest generation number among filenames + 1 (so orphan files never
      collide; generation filenames are NEVER deleted/pruned, so generation
      numbers can never be reused). Write temp generation envelope;
      `fs.linkSync` to `s-<subjectHash>.g<G>.json`; on `EEXIST` increment
      candidate and retry (bounded e.g. 8 attempts, then
      `HitlStoreError`/conflict). Then bind `subject_generation: G` by
      publishing the next revision via temp + `fs.linkSync` (`r-...r000002.json`
      at the normal/CP2 crash point; next `k+1` if a higher revision already
      exists at CP3 retry); this publish is subject to the post-link re-scan
      (§8.3). On `EEXIST`, re-read the highest valid revision: if it already
      has a bound `subject_generation` (`G_winner`), adopt that bound and run
      idempotent reconciliation; otherwise fail closed after bounded retry.
      Never overwrite an existing bound revision.
      - **Duplicate unbound `r000001` race (Round 3)**: even if two concurrent
        duplicate `registerAndSupersede` calls both see `r000001` with
        `subject_generation: null` (e.g. CP1 recovery) and allocate distinct
        `s-*.g*` files, **EXACTLY ONE** wins `fs.linkSync` on `r000002.json`,
        binding `G_winner`. The loser receives `EEXIST` on `r000002.json`,
        re-reads `r000002.json`, adopts `G_winner` to run idempotent
        reconciliation, and leaves its unreferenced `g` file as an inert
        orphan (ignored by bound-only `Gmax`, never pruned).
   3. **Bound-only `Gmax`**: scan `s-<subjectHash>.g*.json` and count ONLY
      generation files whose referenced `request_id` record exists and whose
      current highest valid revision has a matching bound
      `subject_generation === G`. Orphan/unreferenced generation files from a
      mid-crash (CP2) or lost duplicate race are ignored and never pruned;
      generation numbers are never reused. `Gmax` = highest such bound generation
      (0 if none).
      - If `Gmax > G` (a newer bound generation was allocated concurrently):
        self-supersede own record via next revision with
        `status:'invalidated'`, `superseded_by:<Gmax.request_id>`,
        `invalidated_reason:'对象版本已更新'`, `invalidated_at`.
      - Scan all records (revision files + legacy in-memory) with same
        `subject_id`, status in `{pending, processing}`, and **bound**
        `subject_generation < Gmax` (legacy/missing/null = 0): CAS each
        record's next rev to `status:'invalidated'`, `superseded_by:
        <Gmax.request_id>`, `invalidated_reason`, `invalidated_at`; collect
        results for caller patch loop. Never invalidate bound
        `subject_generation >= Gmax`; never invalidate the max bound
        generation owner. If a lower-gen record's CAS loses (`EEXIST`),
        re-read and skip if already terminal/invalidated.
3. Convergence invariants:
   - after concurrent distinct `G1 < G2` sends settle, strictly the bound `G2`
     is `pending` and `G1` is `invalidated` (whether `G2`'s scan saw `G1` or
     `G1`'s post-bind re-read saw bound `Gmax = G2`); barrier test asserts
     zero mutual invalidation;
   - concurrent duplicate `request_id` barrier: for an already-bound rev 1,
     exactly one process creates `r000001` and only that creator (or CP1
     recovery) allocates/binds one generation, all duplicate losers return
     idempotently and never allocate new generations; when duplicate callers
     race on an **unbound `r000001`** (`subject_generation: null`), both may
     allocate distinct `s-*.g*` files but **EXACTLY ONE** wins `linkSync` on
     `r000002.json` (binding `G_winner`); the loser receives `EEXIST` on
     `r000002.json`, re-reads `r000002.json`, adopts `G_winner` to run
     idempotent reconciliation, and leaves its unreferenced `g` file as an
     inert orphan (ignored by bound-only `Gmax`, never pruned); no generation
     file is ever deleted/pruned so generation numbers can never be reused;
   - 3 crash points: CP1 crash after rev 1 before generation/bind (retry sees
     unbound rev 1, allocates/binds, reconciles); CP2 crash after
     `s-*.gG.json` before rev 2 bind (orphan ignored by bound-only `Gmax`;
     retry allocates fresh `G` and binds); CP3 crash after rev 2 bind before
     invalidating older pending records (idempotent retry reads bound
     generation and reconciles strictly older pending cards). No loss or
     duplication.

### 8.6 Compaction and cleanup on write paths (F10/R2-F3)

- Threshold `COMPACT_AFTER_RECORDS = 2000` is the **terminal record retention
  threshold**: compaction triggers only when `terminalCount > 2000`, where
  `terminalCount` counts records whose current highest revision status is
  terminal (`resolved`, `applied`, `failed`, `expired`, `invalidated`,
  `cancelled`). A mixed `1500 pending + 1000 terminal` store has
  `terminalCount = 1000` and MUST NOT compact or publish tombstones.
- Grace windows: every candidate must satisfy `now - updated_at >=
  COMPACT_MIN_AGE_MS = 60_000`; `resolved` is NOT eligible unless `now -
  updated_at >= RESOLVED_COMPACT_MIN_AGE_MS = 86_400_000` (24 h).
- Triggered only after write-path publish (never on read):
  1. Build current map of records (highest valid revision per request, skipping
     `compacted` tombstones) and compute `terminalCount`.
  2. If `terminalCount <= 2000`, skip. Else `excess = terminalCount - 2000`;
     eligible truly-final statuses are `applied`, `failed`, `invalidated`,
     `cancelled`, `expired`, plus `resolved` only past
     `RESOLVED_COMPACT_MIN_AGE_MS`. Exclude records with `now - updated_at <
     COMPACT_MIN_AGE_MS`; order oldest `updated_at` first; select at most
     `excess` oldest candidates.
  3. For each candidate — **atomic tombstone fence**:
     - Re-read current highest valid revision `k` for its request id. Verify
       status is still the same eligible terminal, `updated_at` unchanged from
       ranking, and current highest revision/revision set unchanged. If any
       differs → skip (no write; recheck next pass).
     - Build tombstone revision `k+1`:
       `{store_version:2, revision:k+1, write_id, record:{request_id,
       status:'compacted', compacted_at}}`; write temp (`wx`, 0600); publish
       via `fs.linkSync(temp, r-<hash>.r<k+1>.json)` **FIRST**.
       - On `EEXIST` (a concurrent writer published `k+1`, e.g. `applied` or
         `recordExecutionPatch`): abort compaction for that request cleanly
         (zero lost receipts).
       - On success: run the mandatory post-link re-scan (§8.3) before any
         unlink; abort without unlinking if `max_rev > k+1` (higher revision
         exists). Otherwise the tombstone is the atomic fence. Any lagging
         writer targeting `k+1` gets `EEXIST`, re-reads, sees `status ===
         'compacted'`, and fails closed with `compacted` (zero resurrection).
         A lagging writer that recreated a lower slot `≤ k` after the old
         files were unlinked may have won its own `linkSync`, but its
         mandatory post-link re-scan sees `max_rev = k+1` (`compacted`) `>
         target` and returns `{ok:false, reason:'compacted'}` (never
         `ok:true`); the tombstone stays intact; it may unlink only its own
         just-linked `r<target>` after verifying `max_rev > target`, or leave
         it dominated since readers strictly pick `max_rev`.
       - Then unlink ONLY the exact enumerated old files
         `r-<hash>.r000001.json .. r-<hash>.r<k>.json` (computed by revision
         number; best-effort ignore `ENOENT`; never wildcard `r*.json`, never a
         glob), keeping the tiny ~80-byte `r<k+1>` tombstone. Never unlink
         files of non-terminal, recent, or retained records.
     - Crash between tombstone link and old-file unlinks: tombstone is
       authoritative; next write-path cleanup unlinks enumerated revisions
       `< tombstoneRev` and never the tombstone.
  4. Tombstone revisions are retained forever (never deleted by cleanup or
     compaction). Pure reads treat compacted requests as absent (`get` null,
     `getStatus found:false`, omitted from `list`); writes fail closed with
     `compacted`.
  5. **Never delete or prune any `s-<subjectHash>.g*.json` generation file**
     (Round 3): optional orphan-generation pruning is removed completely, so
     generation numbers can NEVER be reused. Unreferenced generations from a
     mid-crash or a lost duplicate unbound-`r000001` race stay inert on disk
     and are ignored by bound-only `Gmax`.
  6. Remove `.tmp-*` older than 10 minutes on write paths. No `.claim` cleanup
     (none exist). Orphan `.tmp-*` cleanup never touches `r-*.json` revision
     files or `s-*.json` generation files.
- Reads never trigger compaction or cleanup.

### 8.7 Clean-cutover migration (write path / explicit `migrate()`) (F5/F7)

Precondition (documented operationally): legacy bridge/CLI/MCP writers
stopped/drained; no concurrent v1 writers.

```
ensureMigratedForWrite():
  if !filePath: return
  if legacy file exists:
    read legacy v1 JSON read-only (corrupt -> throw HitlStoreError('corrupt'))
    for each [id, legacyRecord]:
      if request revision files already exist for id: skip (v2 authoritative)
      envelope = {store_version:2, revision:1, write_id: uuid,
                  record: {...legacyRecord, execution: legacyRecord.execution ?? null}}
      write temp; try linkSync(temp, r-<hash(id)>.r000001.json)
        catch EEXIST -> skip; unlink temp best-effort
    write marker .migration-v2.json atomically via temp+rename (write path only;
      failure non-fatal; non-authoritative)
```

- `migrate()` public method runs the same import and returns
  `{ok:true, imported, skipped, legacy_found}`.
- Pure-read methods never call `ensureMigratedForWrite`; they merge revision
  files + legacy records in memory (revision files win for same id).
- Legacy file is never modified/deleted. Marker is ignored by pure reads.

## 9. Compatibility & cutover matrix (F5)

| Scenario | Behaviour |
|---|---|
| Clean cutover from v0.6.0 | Stop/drain legacy bridge/CLI/MCP; start v2; optional `migrate()` or first write imports missing legacy records; legacy untouched |
| Legacy file only, read before any v2 write | Pure reads merge legacy records in memory; zero files created/written; `getStatus`/`--status` show legacy records with `execution:null` |
| Legacy-only record then v2 write on another card | Write-path import imports all missing legacy records (id = rev1), then performs mutation; no data loss |
| Existing v2 revision + legacy duplicate id | Per-request revision authoritative on reads; import skips existing id |
| Concurrent v1 + v2 writers | Unsupported and forbidden; clean cutover required |
| Downgrade to v0.6.0 | Stop v2 first; legacy file intact; v2-only records invisible until re-upgrade (documented) |
| Old callback payload `orca_hitl_v1` / `agent_hitl_v1` | Unchanged parsing/forwarding; duplicate-click response extended for `applied`/`failed` |
| MCP/CLI existing usage | Existing 6 tools/flags unchanged; new flags/tools additive; `EXECUTION_CONFLICT` added |
| Corrupt legacy file | Fail closed (`corrupt`) on read and write paths, zero writes |
| Corrupt revision file | Fail closed (`corrupt`) for that request/scan, never fall back to lower rev |
| Highest revision is tombstone `compacted` | Pure reads treat request as absent; writes fail closed `compacted`; tombstone retained, zero resurrection |
| Compaction races receipt/patch writer on `k+1` | Compaction tombstone `linkSync` gets `EEXIST` → abort candidate, receipt wins, zero lost receipts |
| Active request revisions | All `r000001..r(k)` retained (no recycling); only tombstone-fenced compaction unlinks exact enumerated old revs |
| Duplicate unbound `r000001` race | Both may allocate distinct `s-*.g*`; exactly one wins `r000002.json` (`G_winner`); loser `EEXIST` re-reads `r000002`, adopts `G_winner` for idempotent reconciliation; loser's `g` stays inert orphan (never pruned, ignored by bound-only `Gmax`) |
| Generation files | `s-*.g*.json` NEVER deleted/pruned (no pruning path); generation numbers never reused; orphan generations ignored by bound-only `Gmax` |
| Lagging writer recreates lower slot `≤ k` after compaction unlinked `r1..rk` | `linkSync` on the lower slot may succeed, but mandatory post-link re-scan sees `max_rev = k+1` `compacted` → `{ok:false, reason:'compacted'}`, never `ok:true`; tombstone intact; optional cleanup of own just-linked file only after verifying `max_rev > target` |
| NPM tarball | `package.json files` unchanged; 52 files, zero `specs/` |

## 10. Security & failure analysis

- **Secrets (F9)**: scrub-before-validate at service and store layers; store
  built-in token/URL redaction + optional injected scrubber; free-text length
  measured after scrubbing; control chars/newlines rejected so stacks cannot
  be persisted verbatim. Tests cover direct store, CLI, MCP, logs, JSON, and
  card patch.
- **Path traversal/case folding (F2)**: regex-validated ids → lowercase sha256
  hex filenames; parsed payload must hash to filename prefix; no filename
  decode trust.
- **Atomicity/crash windows (F1/F3/R2-F1/R2-F3/Round 3)**: crash before
  `linkSync` leaves orphan temp (cleaned later); crash after link leaves
  complete immutable revision; readers pick highest valid rev; losers of
  `EEXIST` never overwrite. Active revision slots `r000001..r(k)` are never
  unlinked/recycled, so a lagging writer targeting an active slot always gets
  `EEXIST` (never `ENOENT`/recreation). **After every successful revision
  `linkSync`, the writer immediately re-scans `r-*.json` and verifies
  `max_rev === target` with no `compacted` tombstone above it; a dominated
  lower-slot publish never reports `ok:true`** — it fails closed with
  `compacted` (or `revision_conflict` for a higher active rev) and leaves the
  dominating revision intact. Compaction publishes the tombstone `r<k+1>`
  with `linkSync` FIRST and re-scans before unlinking; a concurrent
  receipt/patch wins via `EEXIST`, and a lagging writer meets the tombstone
  and fails closed (zero resurrection); a lagging writer that recreates a
  lower slot `≤ k` after compaction unlinked `r1..rk` is caught by its own
  post-link re-scan (`max_rev = k+1` tombstone → `compacted`). Old revisions
  are unlinked only after the tombstone is durable and only by exact
  enumerated filename `r000001..r<k>` (no wildcard).
- **Register-first supersede crash points (R2-F2/Round 3)**: CP1 (rev 1
  unbound) → retry allocates/binds; concurrent duplicate callers at unbound
  `r000001` may both allocate `s-*.g*`, but exactly one wins `linkSync` on
  `r000002.json` (`G_winner`), the loser adopts it on `EEXIST` and leaves its
  `g` as an inert orphan; CP2 (orphan `s-*.gG.json` before rev 2 bind) →
  bound-only `Gmax` ignores orphan and retry binds fresh `G`; CP3 (rev 2 bound
  before older invalidation) → idempotent retry reconciles strictly older
  pending cards. Duplicate `request_id` retries never allocate generations
  once bound, and generation files are never deleted/pruned so generation
  numbers are never reused.
- **Lease fencing**: `commitResolved`/`rollbackPending` match
  `processing.lease_id`; stale lease reclaim and commit races resolve to a
  single published commit. `execution_id` is never auth/fencing (F8).
- **Multi-process contention**: disjoint request hashes never coordinate;
  same request races use kernel linkSync CAS with deterministic loser results;
  no userland locks/sleeps.

## 11. Performance characteristics

| Operation | v0.6.0 shared file | v2 immutable revision files |
|---|---|---|
| `get(id)` | stat + parse whole file | read few files of one hash prefix |
| Card A write concurrent with Card B | serialized lock, full rewrite | disjoint files, no coordination |
| `list()` | stat + parse whole file | readdir + parse highest rev (process cache) |
| `beginProcessing` | lock + rewrite + claim file risk | one `linkSync` CAS |
| `registerAndSupersede` | lock + rewrite + whole-map scan | one generation file + rev1 release + subject scan |
| Lock artifacts | `.lock` + `.reclaim` | none (and no `.claim`) |
| Read-only status | touched store sync | zero disk writes, pure merge |

## 12. Rollout and rollback (clean cutover)

1. **Phase 0 (this PR)**: spec capsule only; no runtime changes/version bump/
   registry mutation.
2. **Gate 1**: human approves `04-contract.md`; owner binds LoopX Goal outside
   Phase 0.
3. **Slice 1 PR**: immutable revision store + clean-cutover migration; docs
   cutover procedure; full regression + multi-process barrier tests; Gate 2
   before merge/release.
4. **Slice 2 PR**: receipt state machine, cards, CLI/MCP, docs/SKILL sync;
   Gate 2 before merge/release.
5. **Cutover runbook**: stop/drain legacy bridge (e.g. macOS `launchctl
   kickstart -k <service>` / bootout after in-flight drain) and confirm no
   legacy CLI/MCP writers → deploy v2 → run `migrate()` or first write →
   verify reads → legacy file retained unchanged as rollback snapshot.
6. **Rollback**: stop v2; restart v0.6.0 against untouched legacy file; v2
   directory preserved on disk for re-upgrade.
