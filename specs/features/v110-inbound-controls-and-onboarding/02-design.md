# 02 — Implementation Design

- **Feature**: `v110-inbound-controls-and-onboarding`
- **Status**: Phase 0 DRAFT — design for implementation after human Gate 1 approval.
- **Base**: `bf64d3dadf525ce43821f3de8126fede5e9e41fe` (`v1.0.0`)
- **Scope**: Wave 3.6 (`INB-001/002/003`) + v1.1 S2 + Layer ② send/ACK + Feishu onboarding research. S1/S3/`--reply-to` are out of scope.

## 1. Architecture overview

```text
Feishu WS long connection (existing WSClient, bridge.mjs)
  events:
    im.message.receive_v1  → existing gates → inbox.enqueue → schedule(delivery_intent)
    im.message.recalled_v1 → NEW recall handler → inbox CAS recall transition/annotation
    card.action.trigger    → existing HITL card callback path (unchanged)
  dispatch:
    queue intent → coalesce window (baseline) ; steer intent + EARLY_FLUSH → scheduleNow
    single-flight notify(chat) → dispatchChat → claimBatch(priority rank, all-or-nothing lease)
      → buildBatchPayload (+ append_of) → webhook POST (Idempotency-Key unchanged)
      → markDispatched / recall-aware skip
Durable inbox (inbound-inbox.mjs):
  received → in_flight → dispatched → acked
       ↘          ↘            ↘
        recalled (terminal; annotation on acked/dead_letter)
Layer ②:
  agent-lark-send --ack-message-id [--ack-lease-id] / MCP send_decision_card ack_message_id
      preflight (fail-closed) → send card + store readback → inbox ACK → reaction cleanup
      (shared src/inbound-ack.mjs; reply auto-ack uses same helper + bounded race wait)
Onboarding (Phase 1):
  agent-lark-ui onboard → registerApp(addons=manifest prefill, preset:false)
      → QR/URL confirmation → 0600 env write → residual console checklist
```

All new fields are additive. Existing inbound order, security gates, batch identity formula, lease fencing, webhook retry/queue semantics, and MCP 14-tool surface stay intact.

## 2. INB-001 — Message recall (inbound handling + outbound recall)

### 2.1 Event subscription and handler

- Register `im.message.recalled_v1` in the bridge's `EventDispatcher.register` map next to the existing two handlers (`src/bridge.mjs:1032-1044`). Handler lives in bridge or a small exported helper (`src/recall.mjs`) wired into `createIncomingHandler`.
- Handler input shape (SDK types): `{event_id?, message_id?, chat_id?, recall_time?, recall_type?, ...}`. Validation: require `message_id` string, trimmed non-empty, ≤ 256 chars, no C0/C1 control chars; normalize `recall_type` to allowed `message_owner|group_owner|group_manager|enterprise_manager` else `null`; parse `recall_time` (string ms) to finite non-negative epoch ms, fallback to injected `nowMs()`; ignore malformed payloads with sanitized log `{event:'inbound_recall_ignored', reason}` and no write/throw. Never log raw payload.
- Gates: the handler does not use webhook/forward logic; it first checks `inboundDisabled` (same local-hitl+no-webhook guard) and `inbox == null` → returns `{status:'skipped_no_inbox'}` with zero writes. With inbox configured, it looks up `inbox.recordFor(message_id)`:
  - `INBOX_RECORD_NOT_FOUND` → `{status:'unknown_message'}` no write;
  - corrupt/io error → sanitized `logger.warn`, return `{status:'error'}`; never crash bridge.
- It does not require sender/chat allowlist because it carries no content and only affects a record already admitted through those gates; it also never creates a record. Optional consistency check: if payload `chat_id` is non-empty and differs from stored `chat_id`, treat as mismatch (`status:'ignored_chat_mismatch'`) and do not transition — defense against cross-chat event confusion.

### 2.2 Inbox state transitions for recall

New terminal state `recalled`; new validation in record reader must accept it. New optional record fields (defaults when absent): `recalled_at: null`, `recall_type: null`, `recalled_after_dispatch: false`, `recall_source: null`. New inbox method `markRecalled(messageId, {at, recallType, source, chatId})` returning an outcome object:

| Current state | New state | Fields | Outcome | Notes |
| --- | --- | --- | --- | --- |
| `received` | `recalled` | `recalled_at=at`, `recall_type`, `recall_source`, `state_version+1` | `recalled` | Pending claim excludes it; enrichment transitions check live state and no-op on `recalled` (no state change). |
| `in_flight` (owner holding lease, pre-forward, via `markRecalled` with `leaseId`) | `recalled` | same + `lease_id=null`, `lease_expires_at=null` | `recalled` | Owner checks each claimed record for `recalled_at`/state before forward; if an annotation arrived after claim, it transitions its own members and releases the rest (see below). |
| `in_flight` (recall event handler, no lease) | `in_flight` | `recalled_at=at`, `recall_type`, `recall_source`, `state_version+1` (no lease change) | `annotated_in_flight` | Idempotent if `recalled_at` already set → `already_recalled` no revision; CAS loop verifies state did not change. |
| `dispatched` | `recalled` | same + `recalled_after_dispatch=true`, `lease_id=null` | `recalled` | Prevents ACK timeout retry; late ack returns `recalled` bucket. |
| `acked` | `acked` | `recalled_at`, `recall_type`, `recall_source`, `state_version+1` | `annotated_acked` | At most one annotation revision; repeated event → `already_recalled` no write. |
| `dead_letter` | `dead_letter` | one annotation max | `annotated_dead_letter` | Never resurrect. |
| `recalled` | `recalled` | none | `already_recalled` | No revision (respects `maxRevisionsPerRecord=2`). |

CAS behavior: read current, build next revision, `publish(..., expected state_version)`; on CAS conflict retry a bounded number (e.g. 3) reading fresh state; if still conflict return `{outcome:'conflict'}` sanitized log (event idempotent; Feishu may redeliver; no crash). All writes scrub the whole envelope as baseline.

Integration with existing paths:
- `claimBatch` filters `isDispatchable` (state `received` + enrichment done/failed); `recalled` is not dispatchable; `recalled_at` annotation on `in_flight` won't be re-claimed.
- `reclaimExpiredLease`: if record has `recalled_at` set when lease expires, transition `in_flight → recalled` (`recalled_after_dispatch=false`, never dispatched) instead of `received`; otherwise baseline.
- `requeueUnacked` / ACK timeout tick: skip `recalled` (state not dispatched); if `dispatched` with `recalled_at` (never since dispatched→recalled, but defensive) transition to `recalled` not received.
- `ackInboundMessages`: checks `recalled` before `in_flight`/`dispatched`; adds additive `recalled` bucket; `ok` is unaffected by recalled (terminal no-op like `dead_letter`). Late `ackClaimed`/`ack` on a recalled record throws `INBOX_INVALID_TRANSITION`; the bulk wrapper maps it to the `recalled` bucket, not `errors`.
- `markDispatched`: if any member is recalled (`state === 'recalled'` or `recalled_at != null`), throw `INBOX_RECALLED` (fail closed); the bridge catches per-batch and does not report sent. After `claimBatch`, before forwarding, the bridge re-reads each claimed record live. If any member is recalled, the **entire claim aborts without a webhook call**: recalled members transition to `recalled` (lease-fenced via `markRecalled` with lease), non-recalled members are released `in_flight → received` via the existing lease-fenced release path, and the next claim derives fresh membership/batch id (never sent, so no idempotency breach). A pending batch not yet claimed simply excludes recalled members before batch-id derivation.
- `peekUnacked`/`status`: include recalled count; pending previews exclude `recalled`; `recordFor` exposes new fields.
- GC: `gc` treats `recalled` retention like `acked` (existing retention window); no new knob.
- Sweep (`runInboundSweep`): recovered list messages go through the same gates + inbox enqueue. Sweep normalization skips items with `deleted === true` (SDK list item boolean); if a local record is already `recalled`, `enqueue` is idempotent and returns the existing record without resetting state (never resurrects). If a message is recalled after the sweep read, the later recall event applies the recall transition as usual.
- Enrichment: on a `recalled` record, `claimEnrichment` skips it; `completeEnrichment`/`failEnrichment` re-read live state and return a sanitized no-op (no state/revision change, no throw) when the record became recalled; never reverts state. In-flight enrichment may finish writing metadata only if it cannot change `state`; contract locks `recalled` as terminal for state.

### 2.3 Outbound recall wrapper and CLI

- `src/recall.mjs`:
  - `validateOutboundMessageId(value)` — exact rule: string, trimmed non-empty, ≤ 256 chars, no C0/C1 control chars. No strict `om_` regex (docs use `om_...` convention; tests/fixtures may use other formats).
  - `recallOutboundMessage({ client, messageId })` calls `client.im.message.delete({ path: { message_id: messageId } })` inside try/catch; treat response `code === 0` or no numeric code as success (existing SDK style); nonzero or missing API → `{ok:false, error:{code:'FEISHU_API_ERROR', message: 'Feishu API rejected the recall: code=... msg=...'}}`; thrown error → sanitized message; no secrets (client secrets not in module).
  - Never call `im.message.update`; never attempt batch recall.
- CLI: `agent-lark-ui recall --message-id <id> [--json] [--env-file <path>] [--help|-h]`. Uses `loadConfig` (credentials required, webhook not required); missing credentials → exit 2 config error with sanitized message; missing `--message-id`/extra args/unknown flags → exit 2 usage before Feishu. Live result JSON `{ok:true, message_id}` exit 0; failure JSON (when `--json`) `{ok:false, code:'FEISHU_API_ERROR', message_id, message}` exit 1; non-JSON prints one sanitized line to stderr. No new bin; add `recall` to `src/cli.mjs` commands/help and `ENV_FILE_COMMANDS`/`HELP_TARGETS` (existing set pattern). `agent-lark-ui --version` still works.
- No MCP tool in v1.1.0; no HitlRequestStore mutation.

### 2.4 Permission/event documentation changes (Phase 1)

- Full bridge needs `im.message.recalled_v1` added to console event subscription (long connection). Scope permission per official docs: any of `im:message` / `im:message:readonly`; full-bridge template already includes `im:message:readonly`, so no scope JSON change needed. Minimal-send template lacks read scope and events; recall handling only applies to bridge/inbox deployments which use full-bridge; docs state minimal-send does not include recall event permission. Outbound recall via `im.message.delete` covered by `im:message:send_as_bot` already in both templates; note alternative `im:message:recall` in docs only if least-privilege desired; do not add it by default to avoid breaking minimal permissions.
- `docs/QUICKSTART.md` event step lists `im.message.recalled_v1` when using v1.1+ full bridge; `docs/INTEGRATIONS.md`/`docs/protocol.md` document recall state/bucket/fields later in Phase 1.

## 3. INB-002 — Message append/merge (no edit event)

### 3.1 Contract boundary

- **Not supported / never claimed**: Feishu edit events. Official SDK event map has no message-updated event; `im.message.update` is outbound-only for bot's own text/post messages (max 20 edits). Do not subscribe to undocumented `im.message.updated_v1`; do not patch stored records on external edits.
- **Supported**:
  1. Pending merge: baseline coalescing of unclaimed `received` records into one batch is locked as INB-002 merge behavior (deterministic ordering). `batchByRoot=true` keeps per-thread grouping for fresh records; without it fresh records in a chat merge chat-wide.
  2. Append linkage: after a batch has been dispatched/acked, a follow-up in the same non-empty thread root gets `append_of` relation computed at claim, persisted on records and emitted on batch payloads/preview.

### 3.2 `append_of` computation

New inbox helper (internal, exported for tests/consumers) `resolveAppendOf({ chatId, records, excludeMessageIds, at })`:
- Enabled only when `appendMerge` option is true (`AGENT_LARK_INBOUND_APPEND_MERGE`, default true; internal constructor option `appendMerge = true`).
- Candidate batch is eligible only if every member has identical non-empty trimmed `root_id` (`root_id.trim() !== ''`) and same `chat_id`. If roots differ/empty → `append_of = null`.
- Scan live records in same chat with same trimmed root, state in `in_flight|dispatched|acked`, not in current member ids, and not recalled (`recalled_at == null`, state not recalled). Choose latest prior batch:
  - group candidates by `batch_id` (ignore null `batch_id`);
  - each batch's sort key = `max(dispatched_at ?? 0, acked_at ?? 0, received_at ?? 0)`, tie-break `batch_id` ascending; choose maximum sort key group; within group `message_ids` sorted ascending;
  - result `{batch_id, message_ids, root_id}`; if none, null.
- `claimBatch` computes `append_of` once for the selected group before publishing members and stores the same object (or null) on each claimed member (`append_of` field). It is also included in `peek_inbound_inbox`/`claim_inbound_batch` batch objects (from first record; `null` if absent) additively. `requeueUnacked` preserves `append_of` only when every requeued member carries the identical non-null object (from the original claim); otherwise clears it to `null`. At the next claim, an existing `batch_id` group keeps members' stored `append_of` (no recomputation); a fresh group computes it as above.
- Bridge `buildBatchPayload(records)` adds top-level `append_of` (object or null) from first record (all members share computed value) — additive field; orca-inbound adapter passes it through (`formatted.append_of = payload.append_of` when present) so pull/webhook adapters see it. Existing fields unchanged.
- Recall interplay: recalled records are never dispatchable, so they never appear in claims/payload/messages. If a follow-up thread's previous batch is `recalled`, it is not a valid append target (state excluded).
- If a batch has a recalled member during pre-forward check and aborts (see §2.2), no `append_of` is delivered; next attempt fresh.

## 4. INB-003 + S2 — `delivery_intent`, Early Flush, priority dequeue

### 4.1 `context_hint.delivery_intent`

`src/context-hint.mjs`:
- `defaultHint()` returns 4 fields: `{has_explicit_mention:false, thread_root_id:'', related_request_id:null, delivery_intent:'queue'}`.
- `normalizeDeliveryIntent(value)`: `value === 'steer' ? 'steer' : 'queue'`.
- `normalizeContextHint(hint)` returns exactly the four normalized fields (same sanitization for the existing three; missing/unknown/non-string `delivery_intent` → `'queue'`).
- `deriveContextHint({message, text, store})` computes `delivery_intent` deterministically (first match wins):
  1. `has_explicit_mention === true` → `'steer'`;
  2. `related_request_id !== null` → `'steer'`;
  3. message text (optional `text` argument; when absent, the existing pure `extractMessageText`-style extraction from `message.content`/`message_type`/`mentions`; safe fallback `''`) after trimming leading whitespace: contains any C0/C1 control character → no prefix match; otherwise case-sensitive prefix tokens `/steer`, `!steer`, or `/stop`, each matched only when followed by end-of-string or whitespace (`/stop` and `/steer now` match; `/steerx` and `/stopping` do not) → `'steer'`;
  4. otherwise `'queue'`.
  The prefix list is a frozen module constant; no IO, clock, random, or throwing.
- `deriveContextHintFromRecord(record)` emits the four normalized fields from stored fields and `record.text` (legacy records normalize to `'queue'` when no rule matches); `related_request_id` remains `null` as baseline.

### 4.2 Early Flush (`src/bridge.mjs`, `src/config.mjs`)

- Config: when `inboundEnabled`: `inboundEarlyFlush = parseBoolean(raw('AGENT_LARK_INBOUND_EARLY_FLUSH'), true)` and `inboundAppendMerge = parseBoolean(raw('AGENT_LARK_INBOUND_APPEND_MERGE'), true)`; when inbox disabled both are `false`. Config status adds sanitized booleans `inbound_early_flush` and `inbound_append_merge` (`config.<field> === true`).
- `schedule(record)`:
  ```
  const intent = normalizeContextHint(record.context_hint).delivery_intent;
  if (intent === 'steer' && earlyFlush) return scheduleNow(record);
  // existing coalesce window path
  ```
  `scheduleNow` tracks enrichment then `notify(chatId)` (existing `startEnrichment`/`enrichWithRetries` path); the single-flight chain ensures no concurrent dispatch and enrichment is still awaited before notify.
- No changes to the coalesce window for queue: an open queue window remains and fires on its existing timer. A steer Early Flush triggers an additional serialized `notify(chatId)`. Because a fresh chat-wide group (`batchByRoot=false`) is one group, a queue record already `received` alongside a fresh steer record rides with the steer group (priority group semantics; splitting would change batch identity). With `batchByRoot=true`, queue and steer records in different roots form separate fresh groups and rank 1 (steer) is claimed first while the queue group stays `received` until its own notify. Prior existing `batch_id` groups are not merged.
- Early Flush flag false: all intents use coalesce window (but priority ordering still applies when claim happens).

### 4.3 Priority dequeue (`src/inbound-inbox.mjs`, `src/inbox-consumer.mjs`)

- Implement helper `listClaimCandidates(chatId)` returning candidate groups with `rank`, `kind` (`existing`|`fresh`), `key` (batch_id / root / chat), `members` sorted. `claimBatch` selects candidate `sort(compareCandidate)` first, then builds batchId same formulas:
  - existing batch groups: rank 0 if any member `delivery_intent==='steer'` else rank 2; sort key `batch_id` lexicographic asc; members sorted `compareClaimOrder`.
  - fresh: group by root if `batchByRoot` (root string; empty root group); else single fresh group. rank 1 if any steer else rank 3; within fresh, compare key: if `batchByRoot`, non-empty root sorted first lexicographic then empty; if not, only one fresh group.
  - If an existing group contains steer and a fresh steer also exists, existing rank 0 wins; fresh steer rank 1 wins over existing queue rank 2, so a steer interrupt precedes pending queue retries. Locked rank order: 0 existing steer, 1 fresh steer, 2 existing queue, 3 fresh queue.
- `peekUnacked` preview groups pending records using the same group definitions and orders them with the shared comparator (claim-consistent); preview stays pure read-only and excludes `recalled` records. Phase 1 refactors preview grouping to call the same candidate-listing helper as `claimBatch`.
- `inbox-consumer.mjs` `peekInboundQueue`/`claimInboundQueue`: claim loops chats and relies on inbox `claimBatch`; peek sorts batches with the shared exported comparator. MCP `claim_inbound_batch`/`peek_inbound_inbox` return batches in this order.
- Batch payload top-level `context_hint` from first record (baseline); add `delivery_intent` there naturally via normalize 4 fields.

## 5. Layer ② — one-step decision card + reaction cleanup + inbox ACK

### 5.1 Shared module `src/inbound-ack.mjs`

Exports (names locked in contract):
- `preflightInboundAck({ inbox, messageId, leaseId, now })` → `{ ok, action?, status?, code?, message? }` (read-only):
  - validate `messageId` shape → `{ok:false, code:'INBOX_INVALID_MESSAGE_ID'}`; validate `leaseId` shape when present → `{ok:false, code:'INBOX_INVALID_LEASE_ID'}`;
  - no inbox → `{ok:false, code:'INBOX_NOT_CONFIGURED'}`;
  - record not found → `{ok:false, code:'INBOX_ACK_TARGET_UNKNOWN'}`;
  - `state === 'recalled'` or `recalled_at != null` → `{ok:false, code:'INBOX_RECALLED'}`;
  - `received` → `{ok:false, code:'INBOX_INVALID_TRANSITION'}`;
  - `dead_letter` → `{ok:true, action:'none', status:'dead_letter'}`;
  - `acked` → `{ok:true, action:'none', status:'already_acked'}`;
  - `dispatched` → `{ok:true, action:'ack'}` (lease is ignored/not required);
  - `in_flight`: leaseId missing → `{ok:false, code:'INBOX_LEASE_REQUIRED'}`; `record.lease_id !== leaseId` → `{ok:false, code:'INBOX_LEASE_MISMATCH'}`; `record.lease_expires_at <= now` → `{ok:false, code:'INBOX_LEASE_EXPIRED'}`; else `{ok:true, action:'ackClaimed'}`.
- `commitInboundAck({ inbox, messageId, leaseId, now })` → `{ ok, status:'acked'|'already_acked'|'dead_letter'|'recalled'|'failed', message_id, code?, message? }` (atomic, re-reads live state):
  - `dispatched` → `inbox.ack(messageId, {at: now})`; `in_flight` → require leaseId and `inbox.ackClaimed(messageId, {leaseId, at: now})`; map lease errors (`INBOX_LEASE_REQUIRED`/`INBOX_LEASE_MISMATCH`/`INBOX_LEASE_EXPIRED`) to `{ok:false, code}`;
  - terminal `acked` → `{ok:true, status:'already_acked'}`; `dead_letter` → `{ok:true, status:'dead_letter'}`; `recalled` / `recalled_at != null` → `{ok:true, status:'recalled'}` (terminal no-op, never writes);
  - `received` → `{ok:false, code:'INBOX_INVALID_TRANSITION'}`;
  - if the CAS loses a race to recall or ack, re-read and map to `recalled`/`already_acked`; any other error returns `{ok:false, status:'failed', code, message}` sanitized, never throws.
- `waitForDispatchedAck({ inbox, messageId, leaseId, timeoutMs = DEFAULT_ACK_DISPATCH_WAIT_MS, pollMs = ACK_DISPATCH_POLL_MS, sleep, now })`: for reply auto-ack only. With `leaseId` present, call `commitInboundAck` directly. Without a lease: read; if `in_flight`, poll via injected `sleep` (default `setTimeout`) and `now` up to `timeoutMs` until state leaves `in_flight`; then `commitInboundAck`. If still `in_flight` at timeout → `{ok:false, code:'INBOX_LEASE_REQUIRED', status:'in_flight', message_id}`. `received` → `{ok:false, code:'INBOX_INVALID_TRANSITION'}`; terminal states (`recalled`/`acked`/`dead_letter`) → terminal result; `dispatched` → commit. Constants `DEFAULT_ACK_DISPATCH_WAIT_MS = 2000`, `ACK_DISPATCH_POLL_MS = 50` (no new env var).
- Sanitize all codes/messages; never include secrets or raw SDK errors.

### 5.2 `agent-lark-send` CLI changes

Flags added in `VALUE_FLAGS`: `--ack-message-id`, `--ack-lease-id`; `BOOLEAN_FLAGS`: `--no-reaction`. Usage additions:
```text
  --ack-message-id <om_...>  After successful live send + store readback, ACK this inbound inbox record and complete its reaction (requires AGENT_LARK_INBOUND_INBOX_DIR). Not valid with --dry-run or non-send modes.
  --ack-lease-id <lease_id>  Lease id required when --ack-message-id targets an in_flight record (e.g. from claim_inbound_batch). Only valid with --ack-message-id.
  --no-reaction              With --ack-message-id, skip removing the working reaction / adding DONE.
```
Argument validation (parse time, before any filesystem or Feishu access):
- `--ack-lease-id` without `--ack-message-id` → UsageError exit 2; `--no-reaction` without `--ack-message-id` → UsageError exit 2.
- `--ack-message-id` with `--dry-run` or any lifecycle/no-send mode (`--invalidate`, `--cancel`, `--apply`, `--fail`, `--status`, `--outbox-status`, `--outbox-drain`, `--metrics`, `--schema`, `--list-templates`, `--blocks-schema`) → UsageError exit 2. `--request`/`--template` for a live send remains required as baseline.
- Shape validation: `--ack-message-id` string trimmed non-empty, ≤ 256 chars, no C0/C1 control chars (`INVALID_MESSAGE_ID` exit 2); `--ack-lease-id` same shape (`INVALID_LEASE_ID` exit 2). Optional IDs are never treated as card text.
- Preflight order: after config load and request/template compile validation, before any SDK/Feishu send or store/inbox write, when `--ack-message-id` is present: construct inbox from `config.inboundInboxDir` with the existing secret scrubber and injectable `now`; run `preflightInboundAck`. Missing inbox → `INBOX_NOT_CONFIGURED`; preflight failures → one sanitized stderr line `agent-lark-send: <CODE>: <message>` and exit 2, no stdout JSON even with `--json`, no card sent, no store or inbox mutation.
- After `sendDecisionRequest` (an `ack` field is added only when `--ack-message-id` was supplied; invocations without it keep byte-identical envelopes and output):
  - `result.ok !== true` (send failure, persist failure, orphan): no ACK, no reaction; return the existing failure envelope fields unchanged plus `ack: {ok:false, skipped:true, reason:'send_failed'}`.
  - `result.ok === true` and no `message_id` (feed suppressed/coalesced): no ACK, no reaction; keep the existing `ok:true`/`warnings` and return `ack: {ok:false, skipped:true, reason:'feed_suppressed'}` (no extra warning).
  - `result.ok === true` with `message_id`: call `commitInboundAck({inbox, messageId: target, leaseId, now})`. On success set `result.ack = {ok:true, message_id: target, status: outcome.status}`; on failure set `result.ack = {ok:false, message_id: target, code: outcome.code}` and append warning `{code:'INBOUND_ACK_FAILED', message_id: target, ack_code: outcome.code}`. Then, unless `--no-reaction`, call `completeMessageReaction({client, messageId: target, workingEmoji: config.ackEmoji ?? DEFAULT_ACK_EMOJI, doneEmoji: config.doneEmoji ?? DEFAULT_DONE_EMOJI, logger})` best-effort and set `result.reaction` to its sanitized outcome (same shape used by `agent-lark-reply`; omitted when `--no-reaction`).
  - Exit 0 whenever send + persist succeeded, even if post-send ACK failed; preflight/usage/config failures exit 2. `--json` prints the augmented result; non-JSON prints the baseline line plus `Inbound ACK: <status>` on success or a sanitized `warning: INBOUND_ACK_FAILED` on stderr on failure.
- Template mode: the existing `sanitizeTemplatePayload` continues to sanitize outward output (including additive `ack`/`reaction`); no secret or raw SDK error may appear.

### 5.3 MCP `send_decision_card`

- Closed `SEND_DECISION_CARD_SCHEMA` adds only two optional properties:
  - `ack_message_id: { type:'string', minLength:1, maxLength:256, description:'...' }`
  - `ack_lease_id: { type:'string', minLength:1, maxLength:256, description:'...' }`
  `additionalProperties:false`, `oneOf input/request`, and all existing properties stay unchanged. Control chars and length are validated in the handler; schema does not embed an `om_` regex.
- Handler validation before any network/fs write: `ack_lease_id` without `ack_message_id` → `INVALID_TOOL_ARGUMENTS`; `dry_run:true` with `ack_message_id` → `INVALID_TOOL_ARGUMENTS`; invalid shape (`trimmed empty`, `>256`, control chars) → `INVALID_TOOL_ARGUMENTS` in the existing argument-error shape.
- Live path with `ack_message_id`: after existing config/card compile, run `preflightInboundAck` using the resolved inbox path and scrubber BEFORE `channel.sendDecisionCard`; errors return the existing structured tool error shape `{ok:false, code:'<INBOX_...>', tool:'send_decision_card', message}` (`isError:true` as existing tool errors) with zero Feishu calls. On success, call existing `channel.sendDecisionCard` unchanged, then apply the exact §5.2 outcomes:
  - failure/feed-suppressed → existing envelope fields unchanged plus additive `ack` skipped object; no ACK/reaction;
  - success + `message_id` → `commitInboundAck`; set `ack` (`ok:true` with `status`, or `ok:false` with `code` plus warning `{code:'INBOUND_ACK_FAILED', message_id, ack_code}`); then always run `completeMessageReaction` best-effort with the live client and configured emojis (MCP has no opt-out flag in v1.1.0), adding `reaction`.
- Result envelope: additive fields sanitized through the existing outward sanitization path; callers omitting the new fields see no change. Tool description mentions optional `ack_message_id` for one-step closure. MCP tool count remains 14; `MCP_SERVER_VERSION` unchanged until Phase 1 release prep.

### 5.4 `agent-lark-reply` race fix

- Add `--lease-id <lease_id>` optional value flag with usage docs. Allowed only with `--message-id` (auto-ack) or standalone `--ack-message-id`; otherwise UsageError exit 2 (`--lease-id requires --message-id or --ack-message-id`). Shape validated as in §5.2 (`INVALID_LEASE_ID` exit 2).
- Standalone `--ack-message-id`: pass `leaseId` into `ackInboundMessages({inbox, messageIds:[id], leaseId})`; with lease it can ACK `in_flight`; without it semantics stay baseline (plus additive `recalled` bucket). Exit semantics unchanged (`0` when envelope ok, nonzero otherwise; missing inbox exit 2).
- Auto-ack after live `--message-id` delivery (target is a message and inbox configured): use shared helper `waitForDispatchedAck({inbox, messageId: target.id, leaseId: opts.leaseId, now})`:
  - with `--lease-id`: `commitInboundAck` immediately (`ackClaimed` when `in_flight` with matching unexpired lease);
  - without lease: bounded poll (2000 ms timeout, 50 ms poll) while `in_flight` for bridge `markDispatched` to make it ackable; if still `in_flight` → `{ok:false, code:'INBOX_LEASE_REQUIRED', status:'in_flight'}`.
  - Store additive `result.ack`: `{ok:true, message_id, status}` or `{ok:false, message_id, code}`. On failure append warning `{code:'INBOUND_ACK_FAILED', message_id: target.id, ack_code: code}` and emit sanitized `logger.warn`. Never throws; reply delivery success remains exit 0. No failure is swallowed as logger-only (the warning is in the result).
  - Existing `dispatched` auto-ack path still works; new tests cover `in_flight` transition to dispatched within wait, timeout, and explicit lease.
- `agent-lark-ui inbox ack`: existing `--lease-id` support unchanged; additive `recalled` bucket.
- `src/inbound-ack.mjs` is exported additively from `src/index.mjs` for embedding/tests.

### 5.5 `--reply-to` evaluation (deferred)

Summary from ADR-V11-010: Feishu `im.message.reply` allows `reply_in_thread` and interactive cards, feasible but changes send transport/store/readback/orphan/supersede/feed semantics and needs live thread verification. Recommendation: defer to post-v1.1; explicit non-goal; Gate 1 D4 confirms. No MCP `reply_to` field.

## 6. Feishu permissions, events, and onboarding-QR research

### 6.1 Verified capability matrix

| Capability | Official evidence (verified 2026-12-22; SDK 1.77.0 lockfile) | Scopes / prerequisites | Boundaries / gotchas |
| --- | --- | --- | --- |
| Recall event `im.message.recalled_v1` | SDK event map `types/index.d.ts:318990-319010`; official event list: triggered when a message in bot's chat is recalled | Event subscription in console (long connection); permission any of `im:message` or `im:message:readonly` (full-bridge already has `im:message:readonly`); bot in chat; recent history visibility settings may suppress recall events in chats hiding history | Payload has `message_id`, `chat_id`, `recall_time`, `recall_type` only, no sender/content; no edit event |
| Outbound recall `im.v1.message.delete` | SDK docstring `types/index.d.ts` ~263660; `LarkChannel.recallMessage`; endpoint `DELETE /open-apis/im/v1/messages/:message_id` | Permission any of `im:message`, `im:message:recall`, `im:message:send_as_bot` (both existing templates include `send_as_bot`); bot capability; p2p user in availability range; bot in group | Bot recalls own messages; group owner can recall group messages; batch-sent messages not supported (use batch recall); admin-configured time limit; bot recalling others' group messages must be group owner/admin/creator and message ≤ 1 year; errors for missing message/permission/limits |
| Edit message `im.v1.message.update` | SDK docstring `types/index.d.ts` ~264300 | Outbound only; only text/post; only bot's own; max 20 edits; permission `im:message:update` (or broader) | No official inbound "edited" event; not used in v1.1 |
| Application config update `PATCH /open-apis/application/v7/applications/:app_id/config` | SDK `application.applicationConfig.patch` types ~10160-10280 | Self-built apps created in developer console only (not bot-assistant/other channels); tenant token only own app; user token must be owner/admin/developer; app cannot be under review; scope permission not verified in repo (likely `application:application:patch`, Gate 1/live verify before use) | Immediate effect only for exempt permissions, event request URL, redirect URLs, IP allowlist, H5 trusted domains, allowed schema whitelist; most config changes need publish + review; security/visibility/contacts/event subscription type included in body |
| QR one-click app create/update `registerApp` | SDK README `node_modules/@larksuiteoapi/node-sdk/README.md:675-870`; implementation `es/index.js:103381-104680`; types ~321940-322050 | OAuth 2.0 Device Authorization Grant (RFC 8628) at `accounts.feishu.cn`/`accounts.larksuite.com`; requires SDK version in lock 1.77.0 (package floor `^1.46.0` is below guarantee; feature-detect or raise floor) | `onQRCodeReady` returns `{url, expireIn}` not an image; `addons` prefills 5 public categories only (`scopes.tenant/user`, `events.items.tenant/user`, `callbacks.items`, `preset`); additive only; SDK shape-checks not names (unknown silently dropped); platform gray-scale required or addons ignored; sensitive config (`events.subscription_type`, `request_url`, `security.*`, encrypt keys) rejected by `encodeAddons`; `createOnly` hides existing-app selection and takes precedence over `appId`; `appId` updates existing app showing diff; result `{client_id, client_secret, user_info?}`; errors `access_denied`, `expired_token`, `abort` |

### 6.2 Direct answer: can QR binding prompt required permissions + event subscriptions in one go?

**Partially, with hard platform limits.** Using `registerApp({ addons, ... })`, the single confirmation page shown after scanning the QR/link can pre-fill and present for one-time user confirmation: tenant/user scopes, tenant/user event subscriptions, callbacks, and (optionally) app name/description/avatar. With `appId`, the same flow updates an existing self-built app and shows the diff. However:
- It **cannot** carry sensitive config: event subscription mode (`websocket` vs webhook), request URL, callback config, security settings, encrypt key/verification token, visibility/contacts. Those are rejected/unsupported by `addons` and must be set in console or via the per-app config OpenAPI (with its own app-type/auth/review constraints).
- It is **additive only**; base template permissions/events cannot be removed; unknown names are silently ignored; the extra-config feature depends on platform gray-scale; `preset:false` is required to avoid hidden default-template extras (minimal base bot capability only).
- It **does not replace publishing**: app versions still need creation/publish (and review where applicable) for scopes/events to take effect; long-connection mode still needs the console Events & Callbacks setting in the current product.
- It returns a **URL**, not a QR image; the CLI must render the QR (or print the link).

### 6.3 Minimal-friction Phase 1 design (`agent-lark-ui onboard`)

Command surface and behavior are specified in ADR-V11-012 and `04-contract.md` `REQ-V11-013`. UX flow:
1. `agent-lark-ui onboard` (default `--profile full`, optional `--app-id cli_...`, `--env-file <path>`, `--force`, `--json`, `--dry-run`, `--url-only`, `--help`).
2. `--dry-run` prints planned `addons` JSON + target env path + residual checklist; no network/credentials; exit 0; `--json` includes `{ok:true,dry_run:true,profile,addons,env_file,manual_steps}` (no secrets).
3. Live:
   - verify SDK `registerApp` function exists; else fail closed exit 2 `SDK_UNSUPPORTED` with manual docs pointer before any network; validate `--app-id` shape (`cli_` + allowed chars) if supplied → `INVALID_APP_ID` exit 2; check env file existence (`--force` required when it exists) → `ENV_FILE_EXISTS` exit 2 before any network/QR.
   - build addons from the bundled permission manifests: `preset:false`; `scopes.tenant` exactly the profile list (`full`: the 8 scopes in `docs/permissions/feishu-full-bridge.json`; `minimal`: `['im:message:send_as_bot']`); `events.items.tenant: ['im.message.receive_v1','im.message.recalled_v1']` and `callbacks.items: ['card.action.trigger']` for `full`; `minimal` omits `events` and `callbacks`; `appPreset:{name:'agent-lark-ui', desc:'...'}`.
   - call `registerApp` with `source:'agent-lark-ui'`, optional `onQRCodeReady`, `onStatusChange`, `signal`; when `--app-id` is provided pass `appId` and omit `createOnly`; when absent pass `createOnly:true` (hides the existing-app entry for new-app safety).
   - `onQRCodeReady({url, expireIn})`: print the URL; if stdout is a TTY and neither `--url-only` nor `--json`, render a QR with the zero-dependency encoder; print expiry seconds. Print only; never write the URL to files or logs.
   - onStatusChange: `slow_down`/`domain_switched` produce sanitized stderr status lines; keep polling.
   - on success `{client_id, client_secret, user_info?}`: write env atomically with `LARK_APP_ID`, `LARK_APP_SECRET`; when `user_info.tenant_brand === 'lark'` also `FEISHU_DOMAIN=lark`, otherwise omit (default feishu). Existing env file check happens before `registerApp` (`ENV_FILE_EXISTS` exit 2 unless `--force`), avoiding a wasted scan. If the write fails after credentials are received, exit 1 `ENV_WRITE_FAILED` without echoing the secret; manual recovery note prints the console path.
   - print the residual checklist (long-connection events, callback, publish version, optional doctor). `--json` prints `{ok:true,app_id,env_file,profile,addons_summary:{scopes_count,events,callbacks},manual_steps,env_file_written:true,qr_rendered:boolean,event_subscription_mode:'websocket_required',user_info? safe subset}`; **never** `client_secret` or full env content. Exit 0.
   - Errors: SDK `access_denied`/`expired_token`/`abort` map to `{ok:false, code:'ONBOARD_ACCESS_DENIED'|'ONBOARD_EXPIRED'|'ONBOARD_ABORTED', message}` with sanitized message and exit 1; usage/config/preflight errors exit 2.
4. Residual manual steps are explicit in output/docs; no claim of full one-click. Long-connection configuration could later be automated via `applicationConfig.patch` after live auth/scope verification + Gate 1 revision; not in v1.1.0.

## 7. Race/failure matrix (design-level acceptance targets)

| Scenario | Required outcome |
| --- | --- |
| Recall event arrives before claim (state `received`) | CAS → `recalled`; `claimBatch` never includes it; remaining fresh members claim with a batch id derived from the remaining membership (never sent before, so no idempotency conflict). |
| Recall arrives after claim before forward (state `in_flight`) | Recall annotation visible; bridge/consumer aborts forward for that claimed group (no webhook call); recalled members → `recalled`, others → `received` via lease-fenced release; no partial window; next dispatch clean. |
| Recall arrives after dispatch before ACK (state `dispatched`) | CAS → `recalled` (`recalled_after_dispatch=true`); ACK-timeout timer cannot requeue; late ACK returns `recalled` bucket; no resend. |
| Recall repeated / duplicate event | `already_recalled`; no extra revision; revision count bounded ≤ default 2. |
| Recall arrives after `acked` | one annotation revision max; state stays `acked`; `status()` counts remain by state, with an additive `recalled_at` annotation count optional; late duplicate events return `already_recalled` with no revision. |
| Recall event for unknown/other chat | no write; sanitized status; no crash. |
| Steer arrives during open queue coalesce window | Early Flush triggers `notify` via `scheduleNow`; fresh group selection priority rank picks steer group; existing queue batch if already in_flight untouched; no preemption. |
| Steer arrives while batch `in_flight` | `scheduleNow` queues behind single-flight notify chain; priority applies to next `claimBatch`; in-flight webhook finishes; no abort/reorder of claimed batch. |
| Two chats, one steer one queue | Per-chat single flight independent; each chat claims own groups; priority only within chat. |
| Append follow-up after prior batch `dispatched`/`acked` | New batch gets new derived batch_id + new idempotency key; payload `append_of` references prior batch id/message ids/root; prior batch untouched. |
| Follow-up same thread while prior batch still `received` | Same fresh batch (chat-wide or per-root under batchByRoot); no append_of created for same batch; deterministic order. |
| `agent-lark-send --ack-message-id` target `dispatched` | Card sent + persisted/readback → ACK last → reaction done; result `ack.ok=true`, `status=acked`; exit 0. |
| Target `in_flight` with correct unexpired lease | Preflight ok; card sent/persisted → `ackClaimed` with lease → acked; result ok; revoked/expired/mismatched lease fails preflight exit 2 before any Feishu send. |
| Target `received`/`recalled`/unknown / missing inbox | Preflight fails exit 2 before any card send; no writes. |
| Card send fails (Feishu error) or store persist fails/orphan | No ACK, no reaction; existing failure returned; record stays unacked for retry; no card state changed. |
| Feed-dedup suppresses/coalesces card | No message_id; no ACK/reaction; result ok true with existing warning + `ack:{ok:false,skipped:true,reason:'feed_suppressed'}`; inbox record remains unacked. |
| Post-send ACK race (state changed) / ACK failure | Card remains sent/ok true; result `ack:{ok:false,code,...}` + warning `INBOUND_ACK_FAILED`; exit 0 (no card retry duplicate); never swallow. |
| Reply auto-ack on `in_flight` race | Bounded wait until `markDispatched` or timeout; if dispatched then ack; if still in_flight warning+`ack.ok=false` with `INBOX_LEASE_REQUIRED`; reply result exit 0; explicit lease works immediately. |
| Inbox unset / local-hitl no-webhook / malformed recall event | No crash, no writes; existing bridge/inbox behavior preserved; existing v1.0.0 tests green. |
| Onboard addons with invalid name/gray-scale off | SDK shape passes; platform may ignore/drop; CLI docs/JSON marks residual checks; never claims applied; publish/console checklist always shown. |
| Onboard env file exists without `--force` | Fails before network/QR with `ENV_FILE_EXISTS`; no credential leak. |

## 8. Compatibility matrix

| Surface | v1.0.0 | v1.1.0 additive change | Backward behavior |
| --- | --- | --- | --- |
| Inbox record | fixed schema, 5 states | `recalled` state, optional `recalled_at`/`recall_type`/`recalled_after_dispatch`/`recall_source`/`append_of` | Legacy records readable; absent fields default; existing states/transitions unchanged |
| Webhook payload `messages[]` | per-message fields | top-level `append_of`; `context_hint.delivery_intent` | Existing fields/types/order/idempotency unchanged |
| `context_hint` | 3 fields | +`delivery_intent` (default `queue`) | Existing fields unchanged |
| ACK envelope | `ok,acked,already_acked,received,in_flight,dead_letter,unknown,errors` | +`recalled` | Existing buckets semantics unchanged |
| `agent-lark-send` | flags baseline | +`--ack-message-id`, `--ack-lease-id`, `--no-reaction`; result optional `ack`/`reaction` when flag used | No-flag outputs unchanged |
| `agent-lark-reply` | flags baseline | +`--lease-id`; result optional `ack`; warning on auto-ack failure | Existing flags/exit codes/behavior preserved; no-lease dispatched auto-ack still works |
| MCP | 14 tools; closed send schema | `send_decision_card` optional `ack_message_id`, `ack_lease_id`; body passes additive fields | Existing request/response unchanged when fields omitted |
| CLI | 7 bins, commands init/doctor/setup/send/reply/inbox/bridge/mcp | unified `recall`, `onboard` subcommands; no new bin | Existing commands/help tokens preserved |
| Config | inbound envs | `AGENT_LARK_INBOUND_EARLY_FLUSH`, `AGENT_LARK_INBOUND_APPEND_MERGE` (defaults true when inbox on) | Unset inbox unaffected; invalid values fail-safe |
| Permissions | minimal/full JSON | no scope JSON change required; docs add recall event; outbound delete covered by existing scope | Existing templates valid |
