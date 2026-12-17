# 02 — Technical Design

- **Feature**: `tri-state-receipt-and-per-request-store`
- **Status**: DRAFT (design for Slice 1 + Slice 2, pending Gate 1 approval)
- **Anchors**: `REQ-TRI-001..022`, ADR-TRI-001..010

## 1. Architecture overview

```
Send path (agent-lark-send / MCP send_decision_card)
  └─ registerAndSupersede(request)        ── per-request file r-<b64>.json (atomic temp+rename)
       └─ optional supersede scan          ── invalidate older pending subject files individually

Click path (bridge card.action.trigger, fast ACK)
  └─ beginProcessing(request_id)          ── per-request atomic claim + lease_id
       └─ background webhook forward      ── idempotency key hitl:<request_id>
            ├─ failure → rollbackPending ── status back to pending, retry card patch
            └─ success → commitResolved ── status=resolved + execution=null
                 └─ im.message.patch     ── renderResolvedDecisionCard (existing)

Execution receipt path (agent / supervisor)
  └─ agent-lark-send --apply|--fail (or MCP mark_decision_applied|mark_decision_failed)
       └─ recordExecution(request_id, {outcome, summary, execution_id, ...})
            ├─ resolved → applied | failed (CAS on per-request revision)
            ├─ idempotent same outcome → no status write
            └─ best-effort im.message.patch renderApplied/FailedDecisionCard
                 └─ recordExecutionPatch (metadata only, non-fatal)

Read path
  └─ agent-lark-send --status / MCP get_decision_status
       └─ getStatus → record projection (no network, no credentials, no mutation)
```

## 2. Module responsibilities

| Module | Slice | Changes |
|---|---|---|
| `src/hitl-store.mjs` | 1 + 2 | Per-request file engine, CAS, claims, migration, supersede scan, compaction, `recordExecution`, `recordExecutionPatch`, `getStatus`, `isDecisionResolved`, extended terminal set |
| `src/hitl-card.mjs` | 2 | `renderAppliedDecisionCard`, `renderFailedDecisionCard` |
| `src/hitl-callback.mjs` | 2 | Treat `applied`/`failed` as resolved on duplicate clicks; return the matching locked card; never re-forward webhook |
| `src/decision-send.mjs` | 2 | `updateDecisionExecution`, `getDecisionStatus`, CLI flags/usage/parsing/main branches, scrub helpers |
| `src/mcp-server.mjs` | 2 | New tool schemas, `MCP_TOOLS` entries, handlers, dry-run + scrub + error envelopes, instructions text |
| `src/index.mjs` | 1 + 2 | Export new store helpers/renderers/methods constants |
| `src/bridge.mjs` | 1 (verify only) | Constructor/API contract unchanged; ensure patch splice keeps working with new store |
| `bin/agent-lark-send.mjs` | 2 (verify only) | Thin wrapper over `main`; no change expected beyond usage passthrough |
| `docs/protocol.md`, `README.md`, `CHANGELOG.md`, `skills/agent-lark-ui/SKILL.md` | 1 + 2 | Store section (Slice 1); tri-state, CLI, MCP, Skill routes (Slice 2) |
| `test/*` | 1 + 2 | New/updated tests per matrix in `03-tasks.md` |

No new runtime dependency; Node.js ≥ 22 built-ins only (`node:fs`, `node:path`,
`node:crypto`).

## 3. Data model

### 3.1 Status enum

```ts
type DecisionStatus =
  | 'pending'      // registered, interactive card live
  | 'processing'   // callback accepted, webhook delivery in flight
  | 'resolved'     // operator chose + webhook returned 2xx
  | 'applied'      // NEW: execution receipt success
  | 'failed'       // NEW: execution receipt failure
  | 'expired'
  | 'invalidated'
  | 'cancelled';

const TERMINAL_STATUSES = new Set([
  'resolved', 'applied', 'failed', 'expired', 'invalidated', 'cancelled',
]);
const RESOLVED_TERMINAL_STATUSES = new Set(['resolved', 'applied', 'failed']);
```

`isDecisionResolved(record)` returns `true` iff `record.status` is one of
`resolved`, `applied`, `failed`.

### 3.2 Record (public shape, unchanged + additive `execution`)

```json
{
  "request_id": "req_example_approval_001",
  "status": "applied",
  "processing": null,
  "last_error": null,
  "request": { "protocol": "agent_hitl_v1", "...": "DecisionRequest snapshot" },
  "message_id": "om_example_msg_001",
  "chat_id": "oc_example_chat_001",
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
- `execution` is `null` before a receipt is reported. Legacy records loaded
  from `hitl-requests.json` get `execution: null` in memory/persisted v2
  envelope.
- `execution.summary`, `execution_id`, `reported_by` are `null` when omitted.
- `execution` is immutable once set except for `card_patched_at` /
  `card_patch_error` written by `recordExecutionPatch`.
- `record.resolution` is never modified by receipt transitions.
- `request_id` regex `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` unchanged.

### 3.3 Execution receipt validation

| Field | Type | Limit | Rule |
|---|---|---|---|
| `outcome` | string | — | `'applied'` \| `'failed'` only (`markApplied`/`markFailed` fix it) |
| `summary` | string \| null | ≤ 500 code units | optional; trimmed; non-empty if provided; no `[\u0000-\u001f\u007f-\u009f]` |
| `execution_id` | string \| null | ≤ 128 chars | optional; same regex as `request_id` |
| `reported_by` | string \| null | ≤ 128 chars | optional; trimmed; no control chars |
| `card_patched_at` | ISO string \| null | — | set only by `recordExecutionPatch` |
| `card_patch_error` | string \| null | ≤ 500 code units | single-line, scrubbed, no control chars |

Validation failure: `recordExecution` returns
`{ ok: false, reason: 'invalid_execution', record }` (no write) for recoverable
input issues, or throws `HitlStoreError` when the record itself cannot be read
(corrupt file / IO failure). CLI/MCP map the former to a validation error with
exit code `2` / tool `INVALID_ARGUMENTS`-style envelope (exact code listed in
§7).

### 3.4 Store file envelope (v2)

Per-request file path:
`<dirname(filePath)>/<basename(filePath)>.d/r-<base64url(request_id)>.json`

Example for default `filePath = .runtime/hitl-requests.json`:
`.runtime/hitl-requests.json.d/r-cmVxX2V4YW1wbGVfYXBwcm92YWxfMDAx.json`

```json
{
  "store_version": 2,
  "revision": 4,
  "record": { "...record object from §3.2..." }
}
```

- `revision` starts at 1 on create/import and increments on every write of
  that request (status changes, supersede invalidation, metadata patch, migration
  reconciliation).
- A file with missing/mismatched `store_version` or malformed `record` fails
  closed with `HitlStoreError`.
- Legacy v1 file format (`{version:1, updated_at, requests:{...}}`) stays
  read-only under its original path; no v2 writer writes v1 format.

## 4. State machine

### 4.1 Transitions

```
                    ┌─────────────── rollback / stale reclaim ───────────────┐
                    ▼                                                        │
 pending ──beginProcessing──► processing ──commitResolved──► resolved ──report──► applied
   │  │                          │                                │       └────► failed
   │  └─cancel──► cancelled      └─(webhook failure)──────────────┘
   ├─invalidate──► invalidated
   ├─markExpired──► expired
   └─(resolve direct syscall)──► resolved
```

Legend for existing paths: `resolve` allows direct `pending/processing →
resolved` (kept for backward compatibility). `applied` and `failed` are
reachable **only** via `recordExecution` from `resolved`.

### 4.2 Transition matrix (store methods)

| Method | Allowed from | Resulting status | Notes |
|---|---|---|---|
| `register` / `registerAndSupersede` | absent | `pending` | idempotent on existing id; no overwrite |
| `resolve` | `pending`, `processing` (not expired) | `resolved` | existing |
| `commitResolved` | `processing` + lease match | `resolved` | existing; clears `processing` |
| `rollbackPending` | `processing` + lease match | `pending` | existing; clears `processing` |
| `reclaimStaleProcessing` | stale `processing` | `pending` | existing |
| `invalidate` / `cancel` | `pending`, `processing` (does not overwrite resolved-like) | `invalidated` / `cancelled` | `applied`/`failed` treated as resolved (`already_resolved`) |
| `markExpired` | `pending`, `processing` | `expired` | `applied`/`failed` treated as resolved |
| `recordExecution` (`markApplied` / `markFailed`) | `resolved` or same terminal same outcome (idempotent) | `applied` / `failed` | new; see conflict table |
| `recordExecutionPatch` | `applied`, `failed` | unchanged | metadata only |

### 4.3 Duplicate / conflict matrix for `recordExecution`

| Current status | Report | Same `execution_id`? | Result |
|---|---|---|---|
| `resolved` | `applied` | n/a | transition; `{ok:true, changed:true, record}` |
| `resolved` | `failed` | n/a | transition; `{ok:true, changed:true, record}` |
| `applied` | `applied` | same or both null | `{ok:true, idempotent:true, already:true, record}` (no revision bump) |
| `applied` | `applied` | different | `{ok:false, reason:'already_applied', record}` |
| `applied` | `failed` | any | `{ok:false, reason:'already_applied', record}` |
| `failed` | `failed` | same or both null | `{ok:true, idempotent:true, already:true, record}` |
| `failed` | `failed` | different | `{ok:false, reason:'already_failed', record}` |
| `failed` | `applied` | any | `{ok:false, reason:'already_failed', record}` |
| `pending`/`processing`/`expired`/`invalidated`/`cancelled` | either | any | `{ok:false, reason:'not_resolved', record}` |
| missing | either | any | `{ok:false, reason:'not_found', record:null}` |

All conflict/idempotent paths write nothing (no revision bump, no card patch).
The service layer only patches the card when `changed:true` **or** when
`idempotent:true` and `record.execution.card_patched_at == null` (repairing a
prior patch failure).

### 4.4 Callback handler behaviour for terminal receipt states

In `src/hitl-callback.mjs` `runCardAction`:
- `record.status === 'resolved'` → existing `resolvedResponse` (toast
  `该决策已处理`, card `renderResolvedDecisionCard`).
- `record.status === 'applied'` → toast `该决策已执行`; card
  `renderAppliedDecisionCard(record.request, record.execution)`; **no webhook
  forward, no store write**.
- `record.status === 'failed'` → toast `该决策执行失败`; card
  `renderFailedDecisionCard(record.request, record.execution)`; **no webhook
  forward, no store write**.
- Revision mismatch / expired / invalidated / cancelled paths unchanged.
- `deliverInBackground` commit refusal: treat `applied`/`failed` as resolved
  branch (render the matching receipt card instead of resolved card) so a
  late background delivery cannot downgrade the card.

## 5. Card rendering design (Slice 2)

New exported functions in `src/hitl-card.mjs`:

```ts
export function renderAppliedDecisionCard(request, info = {})
export function renderFailedDecisionCard(request, info = {})
```

`info` shape:
```ts
{
  outcome?: 'applied' | 'failed',
  summary?: string | null,
  choice_label?: string | null,
  reported_by?: string | null,
  at?: string,            // ISO timestamp; fallback to now
  execution?: ExecutionReceipt | null,
}
```

- **Applied card**:
  - `titlePrefix`: `[已执行 · ${source_bot}] `
  - header template: existing green/success template used by resolved card family
    (`HEADER_TEMPLATES` key selected to match resolved styling).
  - locked/non-interactive: identical locked base-card construction to
    `renderResolvedDecisionCard` (no buttons/forms).
  - markdown body lines:
    - `**✅ 已执行**`
    - `选择：<escaped choice_label>` (when present)
    - `结果：<escaped summary>` (when present)
    - `回执时间：<formatted clock>` (uses `infoStamp`)
- **Failed card**:
  - `titlePrefix`: `[执行失败 · ${source_bot}] `
  - header template: existing red/danger template.
  - markdown body:
    - `**⚠️ 执行失败**`
    - `选择：<escaped choice_label>` (when present)
    - `原因：<escaped summary>` (when present; normalized fallback
      `执行未成功完成，请联系发起方确认。`)
    - `回执时间：<formatted clock>`
- Escaping/limits: summary comes from store already validated/scrubbed;
  renderer still applies `escapeMarkdownText`, replaces newlines defensively
  (should already be none), and truncates to 500 characters before wrapping so
  Card 2.0 element limits are safe.
- No stack traces, no raw Error JSON, no secrets. Card JSON is deterministic
  for identical inputs except timestamp (injectable via `info.at` for tests).

Patch execution (service layer):
1. On transition `changed:true` (or idempotent repair), render card.
2. If `dry_run`: return `{ok:true, dry_run:true, action, request_id, status,
   card, execution, ...}` without calling Feishu and without writing.
3. Else if a client and `record.message_id` exist: call existing
   `patchDecisionCard(client, message_id, card)`; catch errors and scrub.
4. Call `store.recordExecutionPatch(request_id, {ok: patched, error: patchError,
   now})`; failure of this metadata write is logged as non-fatal warning and
   does not revert the receipt.
5. Output: `{ok:true, action:'apply'|'fail', request_id, status,
   message_id, patched: boolean, execution, ...(idempotent?{idempotent:true,
   already:true}: {}) , ...(patch_error?{patch_error} : {})}`.

## 6. Store API (Slice 1 + 2)

Constructor and existing methods keep their signatures:

```ts
new HitlRequestStore({
  filePath?: string | null,       // null = in-memory (no disk)
  now?: () => Date | string | number,
  processingLeaseMs?: number,
})

// Existing (semantics preserved, per-request backend):
get(requestId): Record | null
list(): Record[]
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
isExpired(record, now?): boolean
isProcessingStale(record, now?, leaseMs?): boolean
invalidateSuperseded? / existing supersede entry points preserved
// New (Slice 2):
recordExecution(requestId, execution: {
  outcome: 'applied' | 'failed',
  summary?: string | null,
  execution_id?: string | null,
  reported_by?: string | null,
  now?: Date | string | number,
}): { ok, reason?, idempotent?, changed?, record }
markApplied(requestId, execution?, options?): result
markFailed(requestId, execution?, options?): result
recordExecutionPatch(requestId, { ok, error?, now? }): { ok, reason?, record }
getStatus(requestId): {
  found: boolean, request_id, status, decision_resolved,
  resolution, execution, message_id, chat_id,
  created_at, expires_at, updated_at
}
// New helper export:
isDecisionResolved(record): boolean
```

In-memory mode (`filePath: null`): operates on an internal `Map<requestId,
{revision, record}>` with the same state machine and claim semantics; no file
IO. Existing in-memory tests must still pass.

Error codes (`reason` or thrown `HitlStoreError`):
- `not_found`, `not_resolved`, `already_applied`, `already_failed`,
  `invalid_execution`, `conflict` (CAS retry exhausted), `already_resolved`,
  `not_processing`, `lease_mismatch`, `expired`, `invalidated`, `cancelled`.
- Store constructor throws `HitlStoreError` on corrupt legacy file or
  unreadable/permission-denied store directory; corrupt per-request file throws
  on read/reconcile with message containing `corrupt`.

## 7. CLI and MCP contracts

### 7.1 CLI (`agent-lark-send` / `src/decision-send.mjs`)

`DECISION_SEND_USAGE` additions:
```
Execution receipt options:
  --apply <request_id>      Report the resolved choice executed successfully (applied)
  --fail <request_id>       Report the resolved choice execution failed (failed)
  --status <request_id>     Read-only: print decision status + execution receipt
  --summary <text>          Optional concise summary for --apply / --fail (<= 500 chars)
  --execution-id <id>       Optional idempotency/fencing id for --apply / --fail
  --reported-by <label>     Optional reporter label for --apply / --fail
```

Validation/conflict rules:
- Exactly one of `--request`, `--invalidate`, `--cancel`, `--apply`, `--fail`,
  `--status`, `--schema`, `--blocks-schema` modes (help/version excluded).
- `--request <path|->` still required for send mode only.
- `--summary`, `--execution-id`, `--reported-by` are legal only with `--apply`
  or `--fail`; empty/whitespace/over-limit/control-char values → usage error
  exit 2 (no store read/write).
- `--dry-run` with `--apply`/`--fail` returns preview result + rendered card
  with no store mutation and no credential load; with `--status` it is accepted
  and has no effect (query is always read-only).
- `--status` never loads `.env`/SDK/client and never patches cards.

JSON outputs (single line):
- Mark success (live):
  ```json
  {"ok":true,"action":"apply","request_id":"req_1","status":"applied",
   "message_id":"om_1","patched":true,"idempotent":false,
   "execution":{"outcome":"applied","summary":"done","execution_id":null,
   "reported_by":null,"reported_at":"...","card_patched_at":"...",
   "card_patch_error":null}}
  ```
  (`idempotent:true, already:true` when repeat; `patched:false` without client.)
- Mark dry-run:
  ```json
  {"ok":true,"dry_run":true,"action":"fail","request_id":"req_1",
   "status":"failed","message_id":"om_1","card":{...Card 2.0...},
   "execution":{...}}
  ```
- Conflict:
  ```json
  {"ok":false,"code":"ALREADY_APPLIED","action":"fail",
   "request_id":"req_1","status":"applied","message":"...","record":{...}?}
  ```
  Mapping: `not_found`→`NOT_FOUND` (exit 1); `not_resolved`→`NOT_RESOLVED`
  (exit 1); `already_applied`→`ALREADY_APPLIED` (exit 1);
  `already_failed`→`ALREADY_FAILED` (exit 1); `invalid_execution`/usage →
  exit 2; `conflict`/store IO → `STORE_ERROR` (exit 1).
- Status:
  ```json
  {"ok":true,"found":true,"request_id":"req_1","status":"applied",
   "decision_resolved":true,"resolution":{...},"execution":{...},
   "message_id":"om_1","chat_id":"oc_1","created_at":"...",
   "expires_at":"...","updated_at":"..."}
  ```
  Not found: `{"ok":false,"code":"NOT_FOUND","found":false,"request_id":"req_1",
  "message":"..."}` exit 1.
- Human-readable outputs (non-`--json`) print a single concise status line
  (and card JSON in dry-run mode consistent with existing lifecycle previews).

### 7.2 MCP tools (`src/mcp-server.mjs`)

Additions to `MCP_TOOLS` (order: after `cancel_decision_card`):
| Tool | Description | Input schema |
|---|---|---|
| `mark_decision_applied` | Record that a resolved decision was executed successfully; optionally patch card. | `request_id` required (pattern/length as lifecycle), `summary` ≤500 optional, `execution_id` ≤128 pattern optional, `reported_by` ≤128 optional, `store_path` ≤1024 optional, `dry_run` boolean default false |
| `mark_decision_failed` | Record that a resolved decision failed execution; optionally patch card. | same |
| `get_decision_status` | Read-only decision + execution status query; needs no credentials. | `request_id` required, `store_path` ≤1024 optional |

All schemas `additionalProperties: false`. Handlers:
- Reuse `runLifecycleTool`-style envelope; scrubbing via `activeSecrets()` /
  `scrubText`; messages single-line.
- `get_decision_status` never calls `loadConfig`, `loadSdk`, or
  `createFeishuClient`; no secrets collection required.
- `mark_*` with `dry_run:true` returns preview card and would-be execution
  without credentials or mutation; live with `dry_run:false` performs the same
  service call as CLI.
- Error envelope: `{ ok:false, code, tool, request_id, message }` where `code`
  uses the same `NOT_FOUND` / `NOT_RESOLVED` / `ALREADY_APPLIED` /
  `ALREADY_FAILED` / `INVALID_ARGUMENTS` / `CONFIG_ERROR` / `CHANNEL_INIT_ERROR`
  / `STORE_ERROR` vocabulary.
- `initialize` instructions and README/SKILL updated to mention receipt tools
  and that `resolved` is not execution success.

## 8. Per-request store algorithms

### 8.1 Path derivation and file naming

```
function encodeRequestFile(requestId):
  assert REQUEST_ID_RE.test(requestId)
  token = base64url(Buffer.from(requestId, 'utf8'))   // Node Buffer supports 'base64url'
  return path.join(storeDir, `r-${token}.json`)

storeDir = path.join(path.dirname(filePath), `${path.basename(filePath)}.d`)
```

Directory listing decode:
```
for name in readdirSync(storeDir):
  if not /^r-[A-Za-z0-9_-]+\.json$/.test(name): continue (cleanup handles temp/claim)
  token = name.slice(2, -5)
  requestId = Buffer.from(token, 'base64url').toString('utf8')
  if (!REQUEST_ID_RE.test(requestId)) continue
  if (base64url(Buffer.from(requestId, 'utf8')) !== token) continue  // canonical only
  accept(requestId)
```
Temp files: `path.join(storeDir, `.tmp-${process.pid}-${randomUUID()}`)`, opened
`fs.openSync(path, 'wx', 0o600)`, write + fsync optional, close, then
`renameSync`.

### 8.2 Read / cache / hot-sync

State per store instance:
- `#filePath` (legacy path or null)
- `#storeDir` (null when in-memory)
- `#cache: Map<requestId, { record, revision, fingerprint }>`
- `#legacyFingerprint: string | null`
- `#legacyRecords: Map<requestId, record>` (last parsed legacy snapshot)

`#loadRecord(requestId)`:
1. Resolve path from id. If file absent → `null`.
2. `statSync`; if cache fingerprint matches → return cached record.
3. Parse envelope; validate `store_version === 2` and `record.request_id ===
   requestId`; on corruption throw `HitlStoreError` containing `corrupt`.
4. Update cache.

`#syncFromDisk()`:
1. If legacy file exists, stat it; if fingerprint differs from
   `#legacyFingerprint`, parse legacy v1 (`{version:1,requests}`), validate,
   store `#legacyRecords`, update fingerprint. (Corrupt legacy → throw.)
2. Reconcile legacy → per-request: for each legacy record, if no per-request
   file exists, import (temp + `linkSync`, no-clobber). If per-request file
   exists and legacy wins merge rules, publish legacy-merged record via CAS.
   Marker update if full pass succeeded.
3. Scan store directory for canonical files; for each, stat and refresh cache
   only if fingerprint changed; apply merge rules when `#legacyRecords` has same
   id.
4. Compaction/cleanup pass when record count exceeds threshold or cleanup
   interval elapsed (bounded, non-fatal).

`get()` / `list()` call sync (existing semantics: cross-process hot-sync)
then return `structuredClone` records with `execution` normalized to `null` if
absent.

### 8.3 Atomic write & CAS mutation

`#mutateRecord(requestId, mutateFn, { now, create }): { ok, reason?, record,
idempotent?, changed? }`:
```
for attempt in 1..MAX_CAS_ATTEMPTS (default 5):
  sync relevant state (legacy + target file)
  envelope = readEnvelope(requestId)   // null if absent
  currentRevision = envelope?.revision ?? 0
  if (!envelope && !create) return { ok:false, reason:'not_found', record:null }
  work = clone(envelope?.record ?? createRecord())
  result = mutateFn(work, { hasRecord: Boolean(envelope), revision: currentRevision })
  if (result.shortCircuit) return result.result   // conflict/idempotent/no-write
  if (!result.changed) return result.result
  work.updated_at = nowIso(result.at ?? now)
  nextEnvelope = { store_version: 2, revision: currentRevision + 1, record: work }
  temp = writeTemp(nextEnvelope)
  // re-read revision immediately before publish
  freshEnvelope = readEnvelope(requestId)
  freshRevision = freshEnvelope?.revision ?? 0
  if (freshRevision !== currentRevision) { unlink(temp); continue }
  renameSync(temp, targetPath)
  // confirm publish
  confirm = readEnvelope(requestId)
  if (!confirm || confirm.revision < nextEnvelope.revision) continue (bounded)
  update cache; return { ok:true, changed:true, record: structuredClone(work) }
throw HitlStoreError(`Concurrent update conflict for ${requestId}`)
```

`register` / `registerAndSupersede` creation uses a no-clobber publish first:
write temp envelope with revision 1, `linkSync(temp, target)`; on `EEXIST`
read existing and return `{ok:true, created:false, record:existing}` (idempotent,
no overwrite). For subsequent updates use CAS rename. Directories created with
`fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 })`; on POSIX existing
mode is preserved.

`registerAndSupersede` order and supersede:
1. Create new request record (no-clobber).
2. If `subject_id` and `subject_revision` present: scan directory + legacy
   records for same subject, status in `{pending, processing}`, different
   `request_id`; for each, CAS-mutate its own file to
   `status:'invalidated'`, `invalidated_reason = reason`,
   `invalidated_at = atIso`, `superseded_by = newRequestId`. Collect
   `{request_id, message_id, request, record}` for caller patch loop.
3. Crash between 1 and 2 leaves older pending cards temporarily un-invalidated;
   the next `registerAndSupersede`/sync with the same subject retries the scan
   (deterministic and idempotent); no new card is lost and each invalidation is
   individually atomic.
4. Scan errors on one unrelated corrupt file: fail closed (throw) rather than
   silently leaving a possible supersede target pending; the new request file
   remains registered and retry is idempotent.

### 8.4 Processing claim (`beginProcessing`) without shared lockfile

Paths: claim = `<targetPath>.claim`; candidate temp =
`<storeDir>/.tmp-claim-<lease_id>` written with `wx` mode `0600`.

Algorithm:
```
sync target
record = read target
if absent -> not_found
if status resolved/applied/failed -> already_resolved (or already_applied/failed)
if status invalidated/cancelled -> that status
if status expired or isExpired -> mark expired (CAS) and return expired
if status processing:
   if lease active (started_at valid and now - started < leaseMs):
       // verify claim still belongs to current lease? record is authority
       return already_processing
   // stale: fall through to claim replacement
candidate = temp file with { lease_id: UUID, request_id, started_at,
                             expires_at: now + leaseMs }
if status != processing (no claim expected):
   try linkSync(candidate, claimPath)   // atomic no-clobber
   catch EEXIST:
      read existing claim:
        if valid && not expired && existing.lease_id is current record.processing.lease_id
            -> unlink candidate; return already_processing
        // stale/orphan claim: replace via rename
        renameSync(candidate, claimPath); read back; verify lease_id === mine
        if mismatch: unlink candidate (if still ours? best-effort); return already_processing
   unlink candidate (after link success, candidate link count remains)
else (stale processing reclaim):
   renameSync(candidate, claimPath)   // atomic replace of stale claim
   read back; if claim.lease_id !== mine -> return already_processing
CAS write target record to status 'processing' with
  processing: { lease_id, operator_id, event_id, choice_id, choice_label,
                input_text, started_at } and clear last_error.
If CAS detects a concurrent processing write with another lease -> return
  already_processing (do not forward).
Return { ok:true, record }.
```

- On `commitResolved`/`rollbackPending`: lease compare against
  `record.processing.lease_id` (existing `#leaseMatches`); after CAS commit,
  best-effort remove claim only if reading it confirms our `lease_id`.
  Unlink failure is ignored.
- On stale processing reclaim (`reclaimStaleProcessing`), CAS each stale record
  to `pending`, clear `processing`, then best-effort remove matching claim.
- Fencing guarantees: only one fresh `linkSync` winner; stale replacement
  verifies read-back; `commitResolved` lease match ensures one persisted
  resolution; upstream `hitl:<request_id>` idempotency key protects against
  duplicate webhook side effects in the narrow stale-replacement race.
- No `.lock` / `.reclaim` file is ever created, read, renamed, or unlinked.

### 8.5 Compaction and cleanup

- Trigger: after a successful write/sync when cached record count >
  `COMPACT_AFTER_RECORDS = 2000`.
- Collect records from directory (+ legacy snapshot) with statuses in
  terminal set (`resolved`, `applied`, `failed`, `expired`, `invalidated`,
  `cancelled`), sort by `updated_at` ascending, unlink all but the newest 2000
  records total. Non-terminal (`pending`, `processing`) are never unlinked.
  Unlink each individually; ENOENT ignored, other errors ignored for the write
  path.
- Orphan temp cleanup: names matching `^\.tmp-` with mtime older than 10 min →
  unlink. Orphan/stale claim files whose record is absent/terminal or whose
  `lease_id` does not match an active `processing` record AND whose mtime is
  older than lease/stale threshold → unlink.
- Cleanup never touches legacy `hitl-requests.json` or `.migration-v2.json`.

### 8.6 Migration algorithm (lazy, idempotent)

```
ensureStoreDir()
if legacy exists:
  legacyStat = stat(legacy)
  if fingerprint(legacyStat) == this.#legacyFingerprint and cache warm: skip
  legacyText = readFile(legacy)
  parse v1 JSON; on error throw HitlStoreError('... corrupt ...')
  for [id, legacyRecord] of entries(requests):
     if !REQUEST_ID_RE.test(id): continue (preserve? fail closed? — skip unknown keys as today's loader does for non-objects)
     target = encodePath(id)
     if !exists(target):
        envelope = { store_version: 2, revision: 1,
                     record: { ...legacyRecord, execution: legacyRecord.execution ?? null } }
        write temp; try linkSync(temp, target) catch EEXIST ignore; unlink temp
     else:
        perReq = readEnvelope(target)
        if legacyWins(legacyRecord, perReq.record):
           CAS publish merged record (revision + 1)
  write marker .migration-v2.json atomically (temp+rename; failure non-fatal)
  this.#legacyFingerprint = fingerprint(legacyStat)
  update #legacyRecords
```

`legacyWins(legacy, perReq)`:
- If perReq status in `{applied, failed}` → false (v2 receipt authority).
- If legacy is terminal and perReq is non-terminal → true.
- If perReq is terminal and legacy is non-terminal → false.
- Compare `updated_at` ms; strictly newer legacy wins; tie → false
  (per-request wins).
- `applied` vs `failed` both terminal → per-request wins.

Old process coexistence: legacy stat fingerprint changes whenever old process
rewrites it; next v2 `sync` re-reads and adopts records using `legacyWins`.
New v2 writes never modify legacy file.

Marker format:
```json
{
  "version": 2,
  "legacy_fingerprint": "ino:size:mtimeMs",
  "imported_count": 12,
  "completed_at": "2026-12-17T08:00:00.000Z"
}
```
Marker missing/corrupt → idempotent re-run; no error surfaced solely from
marker corruption (warn/overwrite).

## 9. Compatibility matrix

| Scenario | Behaviour |
|---|---|
| Existing legacy file only (upgrade) | Constructor/sync imports all records lazily; legacy untouched; reads see all records; writes go to per-request dir |
| Legacy file + new per-request files (rolling upgrade) | Merge rules; legacy re-scan gated by stat fingerprint; new writes not mirrored |
| New binary reads old record without `execution` | Normalizes `execution: null`; all existing methods behave identically |
| Old binary reads new store after downgrade | Sees legacy file only; records created exclusively in v2 dir not visible until re-upgrade (documented caveat) |
| Old callback payload `orca_hitl_v1` / `agent_hitl_v1` | Unchanged parsing/forwarding; applied/failed statuses only change duplicate-click response |
| MCP client unaware of new tools | Existing 6 tools keep schemas and results; new 3 are additive |
| CLI scripts using existing flags | Unchanged behavior/output for send/invalidate/cancel; new flags additive |
| NPM tarball | `package.json files` unchanged; `specs/` excluded (verified 52 files) |
| Corrupt legacy file | Construction/sync throws `HitlStoreError` with `corrupt`, fail-closed, zero writes |
| Corrupt per-request file | Read/mutation of that id throws `corrupt`; list/supersede fail closed; no silent drop |

## 10. Security & failure analysis

- **Secret leakage**: scrub at service boundary and again in card/MCP output;
  store rejects control chars/newlines so stack traces cannot be persisted
  verbatim. Tests inject fake secrets through summary and patch error and
  assert `[REDACTED]` and absence of raw values in state, logs, JSON, card.
- **Path traversal**: only regex-valid ids and canonical base64url round-trips
  are accepted; directory listing cannot escape `storeDir`.
- **Symlink / partial file**: target publish is atomic rename/link of fully
  written temps; readers only parse complete JSON; corrupt content fails
  closed.
- **Crash windows**:
  - Crash before rename: old target intact; orphan temp cleaned later.
  - Crash after rename: new target complete; cache refresh re-reads disk.
  - Crash during migration: imported files exist, missing ones retried; legacy
    intact.
  - Crash holding claim: lease expires; stale reclaim path; commit fencing
    prevents stale writer commit.
- **Multi-process contention**: different request ids never contend; same id
  bounded CAS retries then explicit `HitlStoreError`/`STORE_ERROR`; callback
  busy path keeps existing `系统繁忙，请稍后重试` degradation if a store write
  throws.
- **Disk full / permissions**: write temp failure throws before touching
  target; previous state intact; error scrubbed at CLI/MCP boundary.

## 11. Performance characteristics

| Operation | v0.6.0 shared file | v2 per-request |
|---|---|---|
| `get(id)` | stat + parse whole file on change | stat + parse one small file |
| Card A write concurrent with Card B | serialized via lock, full rewrite | disjoint files, no coordination |
| `list()` | stat + parse whole file | readdir + stat N (parse changed only) |
| `registerAndSupersede` | lock + full rewrite + whole-map scan | one create + scan only for subject sends |
| Compaction | rewrite trimmed whole file | unlink excess terminal files |
| Lock artifacts | `.lock` + `.reclaim` | none |

## 12. Rollout and rollback

1. **Phase 0 (this PR)**: spec capsule only; no runtime changes, no version
   bump, no registry mutation.
2. **Gate 1**: human approves contract (`04-contract.md`); owner registers or
   binds the LoopX Goal outside this Phase 0 work.
3. **Slice 1 PR**: store rewrite + migration; docs for storage; full regression
   + multi-process crash tests; loopx-flow L0 pre-review; human Gate 2 before
   merge/release.
4. **Slice 2 PR**: receipt state machine, cards, CLI/MCP, docs/SKILL sync;
   full regression; Gate 2 before merge/release.
5. **Rollback**: deploy previous `v0.6.0` package; legacy file remains intact;
   v2 per-request dir is ignored by old binary. Records created only in v2
   dir stay on disk for re-upgrade. No schema downgrade is attempted.
