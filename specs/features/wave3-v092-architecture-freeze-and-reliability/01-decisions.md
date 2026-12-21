# 01 — Architecture Decision Records

Feature: `wave3-v092-architecture-freeze-and-reliability` (Wave 3, Slice 1 +
Slice 2). Every decision below is frozen for implementation after Gate 1
approval unless the coordinator reopens the contract. Decisions marked
"locked" restate the Phase 0 task constraints and are not negotiable inside a
slice.

---

## ADR-W3-001 — Two implementation slices, frozen version/dependencies, six-file Phase 0

**Status**: Accepted (locked)

**Context**: The work spans two different risk classes: (a) P0 reliability,
security, durability, and concurrency defects in inbound delivery and the
request store; and (b) Card 2.0 adaptive layout, inbound contract freeze, L4
pipeline unification, and MCP behavior. Phase 0 must produce only the contract
capsule.

**Decision**:
- Phase 0 adds exactly six files under
  `specs/features/wave3-v092-architecture-freeze-and-reliability/`; nothing else
  in the repository changes in Phase 0.
- Deliver **Slice 1** (Block A: Bugs 1, 2, 3, 4, 6, 7, including the consumer
  Pull/Ack interface) and **Slice 2** (Block B: Bug 5 / `UX-007`, inbound
  contract freeze, L4 unification, MCP alignment) as two stacked implementation
  PRs in that order.
- **Rollout priority (locked)**: after Slice 1 merges, perform a priority hot
  upgrade of the online resident bridge service (managed by the host system
  service manager; operational identifiers/commands are intentionally not
  recorded in this repository to satisfy `check:leaks`) to stop the bleeding,
  then proceed with Slice 2.
- `package.json#version` remains `0.9.1` in Phase 0, Slice 1, and Slice 2.
  `dependencies` remains exactly `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`;
  no `devDependencies` are introduced.
- Phase 0 PR against `main` is Ready (non-draft) and is never self-merged.

**Rejected**:
- *One combined implementation PR* — couples P0 security/durability review with
  layout and schema-contract review; two slices keep each write scope closed.
- *Bump the version to `0.9.2` inside these slices* — version changes belong to
  release preparation and are explicitly forbidden in Phase 0.
- *Introduce parser/schema helper dependencies* — all validation and layout
  logic is deterministic with Node built-ins and existing modules.

**Consequence**: Reviewers can verify each implementation diff against its own
closed allowed write scope; any version/dependency edit fails the contract gate.

---

## ADR-W3-002 — Whitelist error redaction is the only error logging shape

**Status**: Accepted

**Context**: `src/bridge.mjs` and `src/bridge-cli.mjs` log raw `{ error }`
objects at several catch sites, including `runInboundSweep`, forward/merge
errors, startup sweep, tick, and WebSocket `onError`. `AxiosError`-shaped
objects carry enumerable `config.headers.Authorization: "Bearer ..."`, request
and response data. `src/logger.mjs` converts `Error` instances but does not
guarantee a closed whitelist or header stripping.

**Decision**:
- Add `src/error-redact.mjs` exporting `sanitizeError(error, { secrets } = {})`
  and `sanitizeLogFields(fields, { secrets })`. Output is a plain object
  containing only whitelisted scalar fields: `name`, `message`, `status`,
  `code`, `feishu_code` (undefined fields omitted). Never read or serialize
  `config`, `request`, `response.config`, `headers`, `Authorization`, `token`,
  `stack`, `cause`, or arbitrary enumerable properties.
- `message` is truncated to 500 characters and scrubbed of configured secrets
  plus credential-shaped substrings (`Bearer <token>`, `Authorization: ...`,
  `app_secret=...`, `access_token=...`). `status`/`feishu_code` are included
  only when finite integers; `code`/`feishu_code` only when safe short strings.
- `logger.mjs` `safeJson` delegates any `Error` or Axios-like object to the same
  whitelist; `createLogger({ secrets })` passes its configured secrets into the
  sanitizer. Every bridge, bridge-cli, and webhook adapter error log call site
  uses `sanitizeError` before calling the logger, including non-fatal warnings.
- Primitive values remain loggable as-is; already-sanitized objects are
  idempotent under repeated sanitization.

**Rejected**:
- *Recursively stripping only keys named `authorization`* — misses nested
  response bodies, cookies, query-string secrets, and future error shapes.
- *Relying only on `logger.safeJson`* — direct sinks/tests and non-logger
  boundaries can receive raw errors; call-site sanitization plus logger defense
  is defense in depth.
- *Logging `error.stack`* — contains paths/headers and is not needed for
  operations.

**Consequence**: Bug 3 is eliminated structurally: no log event can contain an
Authorization header, bearer token, app secret, or raw error config.

---

## ADR-W3-003 — Gateway is a Doorbell only; no key rotation; consumer Pull/Ack closes idempotency

**Status**: Accepted (supersedes the earlier draft gateway-key-rotation proposal, which is deleted)

**Context**: `src/bridge.mjs:344-397` sends
`idempotencyKey: batchId ? \`inbound:${batchId}\` : undefined` from the claimed
inbox membership. When a downstream miss only the ACK (execution happened), a
gateway-layer blind retry with a changed `Idempotency-Key` or rotated
`batch_id` would let the receiver execute the same business command (for
example an approval or merge) twice. That approach is a fatal idempotency risk
and is explicitly forbidden. Conversely, keeping only best-effort Webhook
delivery risks a busy-period drop. `v0.9.1` `src/inbound-inbox.mjs` already
provides immutable revisions, exists-only CAS leases, and `ackInboundMessages`,
but consumers have no first-class Pull/Ack interface to drain pending records
locally.

**Decision**:
- **Delete/forbid**: any gateway-layer attempt-scoped key derivation, key
  rotation, or `batch_id` rotation for un-ACK retry. No attempt-key helper is
  added. `dispatchChat` keeps the existing `v0.9.1` identity
  policy exactly (`inbound:${batchId}` built from the current claimed batch id;
  same key reused across transport retries inside one `forwardWebhook` call;
  existing `requeueUnacked`/partial-ACK batch-id derivation and
  `test/bridge.test.mjs:1421-1472` behavior unchanged).
- **Gateway role**: Webhook is only an asynchronous doorbell (Doorbell). It
  wakes consumers; it is not the durability guarantee. No change to Webhook
  dispatch identity, retry count, or dead-letter thresholds.
- **Consumer role (brought forward from v1.2.0+ into Wave 3 Slice 1)**: close
  loss-free / duplicate-free consumption through **Doorbell + consumer-side
  Pull/Ack drain** on the existing CAS state machine. Agent turns call local
  Pull/Ack at turn end and drain before finishing; even when a doorbell
  notification is missed in a busy period, the durable inbox record is pulled,
  claimed with a lease, consumed, and ACKed by `message_id` without duplicate
  execution.
- `src/inbound-inbox.mjs` CAS remains the single source of truth; consumer
  interfaces use `ackInboundMessages` and `claimBatch` rather than inventing a
  second ledger. Legacy non-inbox forwarding (`im.message.receive_v1:<message_id>`)
  is untouched.

**Rejected** (explicitly, because they were considered and are now forbidden):
- *Attempt-scoped key (`inbound:<batchId>:a<attempt>`) on un-ACK retries* —
  re-wakes business commands when only the ACK was lost; fatal duplicate
  execution risk.
- *Rotate `batch_id` on retry* — same duplicate-execution risk and breaks batch
  identity/audit invariants.
- *Random UUID per retry* — loses idempotency entirely.
- *Treat HTTP 2xx as unconditional success* — downstream may not have persisted;
  the durable local inbox plus consumer ACK is the closure.
- *Change transport retry keys inside `forwardWebhook`* — breaks the existing
  one-logical-call retry contract (`test/webhook.test.mjs:595-616`).

**Consequence**: Bug 1 closes with zero gateway behavior change (safe for hot
upgrade) and a consumer-side local drain (`<50ms`, zero duplicate execution,
zero lost messages) layered on existing `inbound-inbox.mjs`.

---

## ADR-W3-004 — Sweep API parameter uses Unix seconds; cursor stays milliseconds

**Status**: Accepted

**Context**: `runInboundSweep` computes `startTime` from cursor (epoch ms) or
`nowValue - bootstrapMs` (ms) and passes it as `params.start_time` to
`client.im.message.list` (`src/bridge.mjs:830,847`). The Feishu API rejects
13-digit millisecond values with HTTP 400 `code: 230001`. Existing tests
(`test/bridge-inbox.test.mjs:137,477`) lock the current wrong unit, and sweep
cursors (`watermarks/*.json`) intentionally store ms.

**Decision**:
- Compute the request parameter as
  `startTimeSeconds = Math.max(0, Math.floor(startTimeMs / 1000))` (integer
  Unix seconds) and pass it as `params.start_time`.
- Keep the stored cursor (`inbox.sweepCursor`) and `startTime` calculations in
  epoch milliseconds unchanged. Only the outbound API parameter is converted.
- Update the two existing boundary assertions to expect
  `Math.floor((nowMs - 86_400_000) / 1000)` and `Math.floor(nowMs / 1000)`;
  add a non-whole-millisecond boundary test proving floor truncation and cursor
  retention.

**Rejected**:
- *Store cursor in seconds* — changes persisted watermark semantics and breaks
  existing cursor/dedupe tests without benefit.
- *Pass a string seconds value* — the SDK accepts numeric query params; keeping
  an integer avoids serialization ambiguity and matches existing tests' types.

**Consequence**: Bug 2 closes with minimal surface; sweep cursors remain
backward compatible.

---

## ADR-W3-005 — Inbox structured logs and bounded, lease-safe revision GC

**Status**: Accepted

**Context**: Inbox revisions are immutable files
`i-<sha256(message_id)>.rNNNNNN.json`, published via wx temp + fsync + linkSync
CAS. `gc({ at })` currently only removes old `.tmp-*` and whole groups after
retention. Twenty messages accumulated 322 revision files because every
transition publishes a new revision and nothing prunes old revisions. Inbox
mode also lacks structured dispatch/dead-letter observability.

**Decision**:
- **Structured logs** (all error fields pass through `sanitizeError`):
  - Every `dispatchChat` attempt emits one structured info/warn event:
    `logger.info('Inbound dispatch attempted', { event: 'inbound_dispatch', outcome: 'succeeded' | 'failed_retry', chat_id, batch_id, attempt, message_count, message_ids, http_status })`
    where `attempt` is the observed claim attempt count (durable
    `record.attempts`, observability only; never a key), and on failure includes
    `error: sanitizeError(error)`.
  - Exhausted or ACK-timeout dead letters emit:
    `logger.error('Inbound message batch dead-lettered', { event: 'inbound_dead_letter', reason: 'dispatch_failed' | 'ack_timeout', chat_id, batch_id, attempt, message_count, message_ids, max_retries, error: sanitizeError(...) })`.
  - Logs never include payload text, raw content, headers, or secrets.
- **Revision GC**:
  - Add `DEFAULT_MAX_REVISIONS_PER_RECORD = 2` and inbox option
    `maxRevisionsPerRecord` (integer `1..100`, default `2`). `gc({ at })` keeps
    the newest `maxRevisionsPerRecord` revision files per message group.
  - Never delete the highest readable revision of any record at any time.
  - If a record is `in_flight` with `lease_expires_at > at` (active delivery
    lease), defer pruning all revisions of that record until a later `gc`.
  - If any revision in a message group is corrupt (or `readHighest` reports
    corruption), skip pruning that entire group (fail closed, preserve forensic
    evidence).
  - Prune oldest revisions first using `unlinkSync`, only after re-reading the
    directory/revision set; races that publish a new revision only increase the
    highest revision, so unlink of lower revisions cannot invalidate CAS.
  - `gc` returns `{ removed, prunedRevisions }`: `removed` remains the total
    removed count (backward compatible); `prunedRevisions` counts only revisions
    pruned by the new step. Existing whole-group retention and orphan temp
    cleanup behavior remain.
- CAS publish, `readHighest`, `publish` post-link re-scan, and transitions are
  unchanged.

**Rejected**:
- *Prune on every transition* — adds write amplification and extra race surface
  inside state transitions; GC belongs in explicit `gc`.
- *Keep only the newest revision (K=1)* — loses immediately previous state for
  diagnostics and makes concurrent stale-writer reasoning harder; K=2 bounds
  growth while retaining the prior revision.
- *Delete entire groups while active* — would break in-flight retries and
  lease recovery.

**Consequence**: Bug 4 closes with bounded storage (2 revisions per record),
observable dispatch/dead-letter events, and preserved CAS guarantees.

---

## ADR-W3-006 — Dynamic webhook User-Agent derived from package version

**Status**: Accepted

**Context**: `src/adapters/webhook.mjs:406` hard-codes
`'user-agent': 'agent-lark-ui/0.2.0'`. `src/cli-meta.mjs` already provides
`readPackageVersion({ packageRoot })` used by Wave 2 bins.

**Decision**:
- `forwardWebhook` computes
  `user-agent: \`agent-lark-ui/${readPackageVersion({ packageRoot })}\`` at
  request time (no cached module literal). It accepts an optional
  `packageRoot` injection for tests.
- No `agent-lark-ui/0.x.y` literal remains in `src/adapters/webhook.mjs`.
- Update `test/webhook.test.mjs:162` to compare against
  `agent-lark-ui/${readPackageVersion()}`; add a fixture-package test proving a
  different `package.json#version` changes the header and a source assertion
  that the hard-coded literal is gone.

**Rejected**:
- *Bump the literal to `0.9.1`* — repeats drift on the next version change.
- *Pass the version from every caller* — every existing call site would need
  changes; the adapter can read package metadata centrally.

**Consequence**: Bug 7 closes and future version bumps cannot drift from the
package metadata.

---

## ADR-W3-007 — Preserve the binding candidate in same-subject store races

**Status**: Accepted

**Context**: In `src/hitl-store.mjs`, `registerAndSupersede` publishes rev1
with `subject_generation: null`, allocates a subject generation envelope, then
publishes a later revision binding the generation. `#invalidateOlderGenerations`
currently treats unbound pending records as bound generation `0` and invalidates
any pending/processing record with `bound < gmax`. When a lower-generation
process invalidates a higher-generation concurrent candidate before that
candidate's bind publish, the candidate's bind path re-reads the now-invalidated
record and publishes the binding while keeping `status: "invalidated"`. After
bind, `#computeBoundGmax` sees the higher generation, does not self-invalidate,
and invalidates the lower record; both end invalidated and `pending.length === 0`
(observed flake at `test/hitl-store-v2.test.mjs:1142`).

**Decision**:
- **Invariant**: after any `registerAndSupersede` set converges, for every
  subject either exactly one `pending`/`processing` record exists at the maximum
  allocated bound generation, or all records are non-pending because an explicit
  terminal transition occurred; a record holding the maximum allocated
  generation may never remain invalidated because of a lower generation.
- **Rule A (invalidation guard)**: `#invalidateOlderGenerations` (disk and
  memory variants) skips an unbound (`subject_generation` null/undefined)
  pending/processing record when that request has an allocated subject-generation
  envelope with `generation >= gmax`. It continues to invalidate legacy unbound
  records with no qualifying allocation (preserves CP3: `req_old3` stays
  invalidated against bound `req_cp3`).
- **Rule B (bind normalization)**: when the binding loop re-reads a record whose
  `subject_generation` is still unbound and whose status is `pending` or
  `invalidated`, it publishes the binding revision with `status: "pending"`,
  `processing: null`, and clears `invalidated_at`, `invalidated_reason`,
  `superseded_by` before recomputing `#computeBoundGmax`. If a concurrent
  non-invalidation terminal state appeared (`resolved`, `cancelled`, `expired`,
  `applied`, `failed`), it aborts/adopts without overwriting that terminal
  state.
- After binding, if `Gmax > chosenGeneration`, the existing self-invalidation
  path runs; if `chosenGeneration` is maximal, the record remains pending and
  `#invalidateOlderGenerations` invalidates only strictly lower bound
  generations.
- No lock files are introduced (`assertNoLockArtifacts` remains true); CAS
  revisions are the coordination mechanism.
- Existing `S1-T5.1` assertions are never loosened or skipped; add a
  deterministic regression test that pre-invalidates an unbound candidate at a
  lower threshold and asserts the higher-generation binder restores pending and
  converges to one winner, plus repeated barrier runs across time zones.

**Rejected**:
- *Loosen `pending.length === 1` or retry/skip the flaky test* — hides a real
  durability bug and violates the brief.
- *Serialize all same-subject writers with a filesystem lock* — adds lock
  artifacts/contention and conflicts with the existing CAS/no-lock design.
- *Invalidate all unbound records unconditionally* — the root cause of this
  race; a concurrent candidate must get its chance to bind its allocation.

**Consequence**: Bug 6 closes deterministically; generation monotonicity and
terminal-state safety are preserved.

---

## ADR-W3-008 — `UX-007` table adaptive policy

**Status**: Accepted

**Context**: `TABLE_ROW_HEIGHTS = ['low', 'medium', 'high']`, default `'low'`;
columns accept only explicit string widths; `resolveNormalizedMode` degrades to
`kv_cards` on any newline or any cell >32 visual units
(`native_table_max_cell_visual_width = 32`). Card 2.0 native tables support
`row_height: "auto"`, `row_max_height`, and percentage column widths.

**Decision**:
- Extend valid `row_height` to `low|medium|high|auto`; default becomes `auto`.
- Add optional `row_max_height` string matching `/^[1-9]\d{0,2}px$/`, default
  `120px` when `row_height === 'auto'`; explicitly providing `row_max_height`
  with non-auto `row_height` is a validation error (`INVALID_ROW_MAX_HEIGHT`).
  The native table builder emits `row_max_height` only for `row_height: "auto"`.
- For columns without explicit `width`, compute per-column
  `maxVisualWidth = max(measureVisualWidth(display_name), max over rows of
  measureVisualWidth(cellPlainText))`, clamp weight to at least 1, and allocate
  integer percentage widths via largest-remainder rounding in `[1%, 100%]`.
  Explicit `width` is preserved verbatim and excluded from allocation; if any
  explicit percentages exist and their sum `R < 100`, auto columns share
  `100 - R`; otherwise auto columns share 100. Emit `width: "<n>%"`.
- Auto layout mode (`resolveNormalizedMode`): `> profile.native_table_max_columns`
  (default 5) still returns `wide_fallback`; otherwise return `kv_cards` only
  when a cell has visual width `> 120`, contains a fenced code block
  (```` ``` ````), or has `> 4` lines (`text.split('\n').length > 4`); otherwise
  `native_table`. Explicit `mode` still overrides.
- `row_height`/`row_max_height`/`width` schema entries in `src/blocks.mjs`
  (`tableSpec`) are updated additively; existing `validateTableSpec` remains
  fail-closed on unknown fields.

**Rejected**:
- *Keep 32-unit/newline degradation* — causes unnecessary kv cards for normal
  wrapped cells and blocks native adaptive layout.
- *Remove `wide_fallback`* — wide tables with more than 5 columns still need
  the mobile summary / optional wide-image path.
- *Let Feishu auto-fit columns without explicit widths* — requirement mandates
  deterministic weighted percentages respecting explicit widths.

**Consequence**: Normal multi-line/content tables stay native and readable;
only genuinely unreadable cells degrade; tests at old 32/newline boundaries are
updated to the new contract.

---

## ADR-W3-009 — Card 2.0 native `width_mode: "fill"` and `scale_type`

**Status**: Accepted

**Context**: `reply.mjs:1308`, `hitl-card.mjs:636`, `table-card.mjs:1046`
emit `{ wide_screen_mode: true, update_multi: true }`; `image-send.mjs:300`
emits `{ wide_screen_mode: true }`. Card 2.0 uses
`config.width_mode: "fill"`; images use native `scale_type`.

**Decision**:
- Replace legacy `wide_screen_mode` with `width_mode: "fill"` in:
  - `src/reply.mjs` `buildCardContent` → `{ width_mode: 'fill', update_multi: true }`
  - `src/hitl-card.mjs` `baseCard` → `{ width_mode: 'fill', update_multi: true }`
  - `src/image-send.mjs` `buildImageCard` → `{ width_mode: 'fill', update_multi: true }`
  - `src/table-card.mjs` `renderTableCard` → `{ width_mode: 'fill', update_multi: true }`
- `buildImageElement` accepts optional `scale_type = 'fit_horizontal'` and
  returns it on the `img` element; keep `mode` with the same default for
  backward compatibility with existing card consumers/tests. Invalid
  `scale_type` fails closed with a `RangeError` matching the existing `mode`
  validation rule (`/^[A-Za-z0-9_-]+$/`). All image callers inherit
  `scale_type: "fit_horizontal"` by default.

**Rejected**:
- *Emit both `wide_screen_mode` and `width_mode`* — legacy field conflicts with
  native Card 2.0 config semantics and retains deprecated output.
- *Remove `mode` from `img`* — breaks existing tests/consumers expecting the
  historical property; additive `scale_type` satisfies native rendering without
  a breaking deletion.

**Consequence**: Wide-screen cards use native fill width and images no longer
crop wide content; snapshot tests update to the new config and image shape.

---

## ADR-W3-010 — `metric_row` uses weighted responsive columns

**Status**: Accepted

**Context**: `src/blocks.mjs:711-759` renders `metric_row` as a `column_set`
with `flex_mode: "flow"` and columns of `width: "auto"`.

**Decision**:
- Keep validation bounds (2–4 items), long-value markdown fallback threshold,
  delta, and tone rendering unchanged.
- Emit `column_set.flex_mode = 'bisect'` when `items.length === 2`, and
  `'trisect'` when `items.length` is 3 or 4. Each column uses
  `{ width: 'weighted', weight: 1, vertical_align: 'center', elements: [...] }`.
- Keep `horizontal_align: 'left'` and `horizontal_spacing: '8px'`.

**Rejected**:
- *Keep `flow` with auto widths* — no equal responsive distribution.
- *Use `weight` different per item* — no requirement or data basis; equal
  weights preserve existing semantics.

**Consequence**: `metric_row` is evenly responsive across device widths; tests
update the expected flex mode and column width/weight fields.

---

## ADR-W3-011 — Long replies fold before byte-budget card splitting

**Status**: Accepted

**Context**: `buildReplyPayloads` normalizes markdown, folds blocks over
`profile.max_block_markdown` (20,000 chars), then calls
`chunkText(effectiveText, maxChars = MAX_MESSAGE_CHARS)` with 8,000 characters,
creating multiple cards purely on character count even when a single card is far
below the 28,672-byte Card 2.0 limit. Long fenced code blocks and appendix
sections stay inline until the 20,000-char threshold.

**Decision**:
- Keep `MAX_MESSAGE_CHARS = 8000` and text-format chunking unchanged.
- For `format: 'card'`:
  1. Normalize via `normalizeMarkdownForCard`.
  2. Pre-fold long reply blocks in a deterministic pass in
     `src/markdown-normalize.mjs` (exported helper used by `reply.mjs`): any
     fenced code block (opening/closing ```` ``` ````) or appendix section
     (heading matching `/^#{1,6}\s+(附录|appendix)\b/i` through the next heading
     of same or higher level or end of text) whose UTF-8 byte length exceeds
     `REPLY_FOLD_MIN_BYTES = 2048` is replaced by a folded placeholder and
     rendered as a collapsed `collapsible_panel` (`expanded: false`) via the
     existing `folded[]` mechanism. This pass emits warning
     `LONG_REPLY_BLOCK_FOLDED` with `{ code, bytes, chars, kind: 'code' | 'appendix' }`.
  3. Assemble candidate card payloads and split by serialized UTF-8 byte size
     against `CARD_PAYLOAD_BYTE_LIMIT = FEISHU_CARD_V2_PROFILE.card_byte_limit`
     (28,672 bytes): greedily add markdown segments/lines to the current card
     while `Buffer.byteLength(JSON.stringify(card), 'utf8') <= 28672`; only
     when a single segment/line itself exceeds the budget, split at safe
     Unicode/UTF-8 boundaries so each resulting card is `<= 28672` bytes.
  4. The default card path no longer applies an 8,000-character split. If a
     caller explicitly passes `maxChars`, it acts as an additional upper bound
     for deterministic tests/backward compatibility; omitted/undefined means
     byte-budget only.
  5. Preserve placeholders unique per folded entry before splitting, per-chunk
     panel substitution, multi-chunk title suffix `(i/N)`, and `warnings`
     propagation.
- If folding + splitting cannot produce a card within the limit (pathological
  interactive-only content), never throw; fall back to a minimal safe card
  containing the payload text truncated on a safe boundary plus warning
  `CARD_PAYLOAD_OVER_BUDGET` (never blocks delivery).

**Rejected**:
- *Raise `MAX_MESSAGE_CHARS`* — still ignores UTF-8 byte size (CJK costs 3
  bytes) and card overhead; folding is required by `UX-007`.
- *Always fold all content into panels* — hides short/medium replies that fit
  natively in one card.
- *Split by bytes without folding first* — produces avoidable multi-card spam
  for long code blocks/appendices.

**Consequence**: Reasonable long replies (for example 9,000 ASCII characters)
stay one card; large code/appendices become collapsed panels; splitting happens
only near the true card byte limit.

---

## ADR-W3-012 — Deterministic `context_hint` inbound contract

**Status**: Accepted

**Context**: Inbound payloads carry `message_id`, `chat_id`, `root_id`,
`parent_id`, `text`, attachments, and message-level `mentions` in inbox
records, but there is no contract for mention/thread/related-request metadata.
MCP/agents need deterministic context without network or model calls.

**Decision**:
- New `src/context-hint.mjs` exports
  `deriveContextHint({ message, store } = {})` returning exactly
  `{ has_explicit_mention: boolean, thread_root_id: string, related_request_id: string | null }`.
- `has_explicit_mention` uses existing `hasBotMention(message)` semantics:
  true iff `Array.isArray(message.mentions) && message.mentions.length > 0` OR
  `typeof message.content === 'string' && /@_all\b/.test(message.content)`.
  Note: event `message.content` is the raw JSON string; message-level
  `mentions` array is the primary signal as in sweep normalization.
- `thread_root_id` is `typeof message.root_id === 'string' ? message.root_id.trim() : ''`
  (no fallback to `parent_id`); control-character/overlong root ids normalize
  to `''` when invalid.
- `related_request_id`: `null` unless `store` is provided and exposes `list()`;
  candidate message ids are `[thread_root_id, trimmed parent_id]` (root first,
  deduplicated, non-empty). Look up records from `store.list()` whose
  `message_id` equals a candidate; return the matching `request_id` choosing the
  lexicographically smallest `request_id` among matches (deterministic), or
  `null`. No network, no clock, no randomness, no throwing: any malformed input
  or store error returns `{ has_explicit_mention: false, thread_root_id: '', related_request_id: null }`
  (for malformed message) or keeps valid mention/root with `related_request_id: null`
  (for store failure).
- Payload integration:
  - `buildIncomingMessagePayload({ ..., contextHint })` adds top-level
    `context_hint` only when `contextHint` is provided (object), normalized to
    the exact three fields. With no `contextHint`, returned payload keys are
    byte-identical to today (`test/webhook.test.mjs:46` stays green).
  - `bridge.mjs` legacy path derives `contextHint` with the message and local
    `HitlRequestStore` if available and passes it to the builder. Inbox records
    persist `context_hint` at enqueue (derived from the raw event and optional
    store); `buildBatchPayload` adds top-level `context_hint` when the first
    ordered record has one (or derives deterministically from stored
    root/parent/mentions/raw_content without store when absent, keeping
    `related_request_id: null`). If no hint exists (legacy record), omit field.
  - `context_hint` is scrubbed by existing envelope scrubbing like all record
    strings.

**Rejected**:
- *Infer mentions from extracted plain text* — Feishu strips mention
  placeholders; `mentions` array / `@_all` is the contract.
- *Call MCP/HITL lookup over network inside bridge* — nondeterministic and
  unavailable in local mode; optional local `HitlRequestStore.list()` is enough.
- *Always add `context_hint` even when unavailable* — would change legacy
  payload shape and break strict backward compatibility.

**Consequence**: Inbound contract is frozen and additive; consumers can opt into
`context_hint` without breaking existing webhook payload assertions.

---

## ADR-W3-013 — Opt-in `(chat_id, root_id)` topic batching

**Status**: Accepted

**Context**: `claimBatch(chatId)` claims existing `batch_id` groups first, then
all fresh records of the chat in one coalesced batch. `requeueUnacked` re-derives
`deriveBatchId(chatId, members)` by chat. There is no topic isolation; messages
from different threads in a group chat can be merged.

**Decision**:
- Config: `AGENT_LARK_INBOUND_BATCH_BY_ROOT` parsed through existing
  `parseBoolean` semantics when inbox mode is enabled; default `false`.
  Exposed as `config.inboundBatchByRoot` and `describeConfig` field
  `inbound_batch_by_root` (boolean).
- `createInboundInbox({ ..., batchByRoot = false })`; expose
  `topicBatchIdFor(chatId, rootId, ids)` and export
  `deriveTopicBatchId(chatId, rootId, ids) = sha256Hex(canonicalTuple([chatId, 'root', rootId, ...ids.slice().sort()]))`
  (64-char hex, deterministic, membership-order independent).
- When `batchByRoot === false`: behavior, batch ids, keys, claim order, peek
  grouping, and requeue identity are exactly unchanged.
- When `batchByRoot === true`:
  - Existing non-null `batch_id` groups are claimed first in ascending
    `batch_id` order, unchanged as a group.
  - Fresh records are partitioned by `trimmed root_id`: each non-empty root is
    its own group per chat (cross-chat roots never mix); records with empty
    root form one chat-level fallback group per chat, never mixed with topic
    groups. Groups are claimed in deterministic order: non-empty roots sorted
    ascending, then the empty-root fallback group.
  - Group batch id = `deriveTopicBatchId(chatId, rootId, ids)` for non-empty
    root; `deriveBatchId(chatId, ids)` for empty root.
  - `dispatchChat` loops claiming and dispatching successive groups of the chat
    until no group remains, stopping the loop immediately on a failed dispatch
    (retry remains tick/lease driven) with a bounded iteration guard.
  - `requeueUnacked` partitions requeued ids by `(chat_id, trimmed root_id)`
    using the same rule: non-empty roots via `deriveTopicBatchId`, empty root
    via `deriveBatchId`, so a requeued topic group is never merged with another
    topic or chat-level group.
  - Consumer `inbox pull` / MCP `peek_inbound_inbox` preview and
    `claim_inbound_batch` use the same `inbound-inbox.mjs` grouping
    (`peekUnacked`/`claimBatch`), so topic partitioning is reflected
    automatically in Pull/Ack drain previews/claims.
  - Per-chat `sweepCursor`/watermark and per-message ACK semantics stay
    unchanged.

**Rejected**:
- *Default topic batching on* — changes existing grouping/keys and breaks
  backward compatibility for existing deployments/tests.
- *Partition include parent_id* — requirement explicitly defines `(chat_id,
  root_id)`; rootless replies use chat-level fallback.
- *Change ACK/watermark to per-topic* — out of scope and would break sweep
  cursor consistency.

**Consequence**: Topic isolation is available behind an explicit switch with
zero default behavior change and preserved ACK/watermark semantics.

---

## ADR-W3-014 — One L4 render pipeline for all templates, external, and raw blocks

**Status**: Accepted

**Context**: `renderBlocksToElementsGuarded` already validates blocks, normalizes
markdown, substitutes folded panels, and applies `degradeCardBudget`; but only
`pr-review` and `external-template` use it. Other built-ins call plain
`renderBlocksToElements` and drop warnings. `ui-composer` only composes
`pr-review` prepared evidence, and profile allowlist/limits are not consistently
enforced on every path.

**Decision**:
- Add `src/l4-pipeline.mjs` as the single L4 back-flow for:
  - all eight built-in templates (`contract-change`, `execution-blocked`,
    `info-request`, `pr-review`, `release-approval`, `resource-coordination`,
    `risk-authorization`, `tech-decision`),
  - the external declarative template path,
  - raw `blocks[]` surfaces (`renderRawL4Surface` / `runL4Pipeline`).
- Pipeline stages (in order):
  1. Validate/normalize input blocks via `validateBlocks`; on invalid blocks
     apply fallback warning and safe markdown fallback element (never throw to
     the sender).
  2. Deterministic block composition through `ui-composer` generic block-surface
     helper (cap at `MAX_BLOCKS`, filter by `profile.allowed_block_types`, limit
     markdown to `profile.max_block_markdown`). Optional adapter seam races
     against the clamped timeout, validates adapter output against
     `validateBlocks` + profile allowlist, and on failure keeps deterministic
     blocks plus `COMPOSER_ADAPTER_FALLBACK` warning.
  3. Render + markdown normalize/fold + budget guard via
     `renderBlocksToElementsGuarded` with the active `profile` (from
     `im-capability.mjs`) so byte/element/table limits and `degradeCardBudget`
     apply to every path.
  4. Build card envelope with caller header/config when supplied; if any stage
     throws, return fallback valid Card 2.0 elements with
     `{ code: 'L4_PIPELINE_FALLBACK', stage: 'validate'|'compose'|'render'|'budget' }`.
- `warnings[]`: returned on every pipeline result; templates attach sanitized
  warnings to successful compile results when non-empty (existing pr-review and
  external-template shapes preserved). Warning mapping keeps allowed sanitized
  keys (`code`, `message`, `suggestion`, `reason`, `adapter`, `bytes_over`,
  `elements_over`, `bytes`, `chars`, `kind`).
- `im-capability.mjs` profile remains the sole limit source (no hard-coded
  limit fallbacks in pipeline); `card-budget.mjs` continues to own degradation
  mechanics and warnings.
- Backward compatibility: successful outputs for valid blocks retain element
  ordering/semantics from current renderers (aside from the `UX-007` changes);
  existing result keys are preserved, `warnings` is additive and omitted when
  empty where existing tests require exact keys; `renderBlocksToElements` stays
  exported for low-level callers and is not removed.
- Sync built-in/external compiles use deterministic core pipeline; async
  adapter use remains available through `runL4Pipeline` and the existing
  `pr-review` async compile path; MCP raw blocks pass through the same
  pipeline.

**Rejected**:
- *Patch each template separately with ad-hoc guarded calls* — duplicates
  warning mapping and drifts from profile/card-budget behavior.
- *Replace `renderBlocksToElementsGuarded`* — many existing tests and
  `external-template`/`pr-review` depend on its frozen return shape; pipeline
  wraps it.
- *Make render failures throw and block sends* — violates never-block
  delivery principle and existing template diagnostics behavior.

**Consequence**: Every L4 card path validates, composes, budgets, degrades, and
reports warnings uniformly; raw blocks gain the same guarantees.

---

## ADR-W3-015 — Opt-in MCP feed-dedup and subtraction-default parity

**Status**: Accepted

**Context**: CLI `agent-lark-send` supports optional feed-dedup:
`createFeedDedup` with `FEED_SUPPRESSED` / `FEED_COALESCED` warnings and no
message send/persistence on suppression. MCP `send_decision_card` schema is
locked to nine properties and has no feed-dedup; MCP calls
`channel.sendDecisionCard` which only accepts `request, chatId, storePath, card,
now`. Templates/protocol already default `allow_input: false` and default
options highlight recommended choices via `style: "primary"`, but there is no
cross-path test locking MCP parity.

**Decision**:
- Add exactly one optional property `feed_dedup` to
  `SEND_DECISION_CARD_SCHEMA` (and matching handler validation/tests):
  ```
  feed_dedup: {
    type: 'object',
    additionalProperties: false,
    required: ['file_path'],
    properties: {
      file_path: { type: 'string', minLength: 1, maxLength: 4096 },
      dedup_key: { type: 'string', minLength: 1, maxLength: 256 },
      cooldown_ms: { type: 'integer', minimum: 0, maximum: 86400000 },
      burst_window_ms: { type: 'integer', minimum: 0, maximum: 604800000 },
      burst_cap_per_window: { type: 'integer', minimum: 1, maximum: 1000 }
    }
  }
  ```
  Validation fails closed (`INVALID_TOOL_ARGUMENTS`, path
  `arguments.feed_dedup...`) before compile/channel side effects; control
  characters/blank paths rejected; `burst_window_ms >= cooldown_ms` after
  defaults (`cooldown_ms` default 30000, `burst_window_ms` default 300000,
  `burst_cap_per_window` default 5 from `src/feed-dedup.mjs`).
- `feed_dedup` is forbidden when `dry_run: true` (invalid tool arguments, zero
  disk writes). When absent, MCP behavior, disk writes, and response shape are
  unchanged; MCP does not silently enable feed-dedup from environment.
- Live path only: after request/card/channel are prepared, construct
  `createFeedDedup({ filePath: path.resolve(cwd, file_path), now: clock,
  cooldownMs, burstWindowMs, burstCapPerWindow })` and pass optional feed
  context through `channels/feishu.mjs` allowed keys to `sendDecisionRequest`:
  `feedDedup`, `feedChatId: chatId`, `feedDedupKey`,
  `feedPriority`, `feedUrgency`, `feedSubjectId`, `feedEventType`.
  Defaults: `feedDedupKey = dedup_key?.trim() || \`mcp:${subject_id ?? 'none'}:${request_id}:${kind ?? 'decision'}\`\``;
  `feedPriority = kind === 'approval' ? 'approval' : 'normal'`;
  `feedUrgency = request.urgency ?? 'normal'`;
  `feedSubjectId = subject_id ?? null`;
  `feedEventType = kind === 'approval' ? 'approval' : null`.
- Suppression/coalescing: `sendDecisionRequest` returns before Feishu send and
  before HITL store persistence. Channel forwards the result; MCP returns
  `{ ok: true, dry_run: false, template, request_id, card_schema: '2.0',
  warnings: [{ code: 'FEED_SUPPRESSED' | 'FEED_COALESCED', reason,
  suppressed_count, next_allowed_at }] }` (no `message_id`), deterministic for
  the same window; normal send keeps the existing response shape.
- Subtraction parity: MCP handler never overrides template/protocol
  normalization: omitted `allow_input` resolves to `false` for all eight
  built-ins, external templates, and raw requests (protocol line 714); default
  recommendation highlighting (`style: "primary"` on the recommended/default
  approval option, e.g., execution-blocked retry, tech-decision approve, default
  approve/reject) is preserved byte-for-byte; raw request options are not
  downgraded or reordered; no default input controls are added. Tests assert
  these invariants across MCP dry-run/live paths and compare with CLI/template
  parity.
- Tool count note: Slice 1 adds exactly three inbox tools (14 total); Slice 2
  adds no new MCP tool and only the one additive `feed_dedup` property.

**Rejected**:
- *Always-on MCP feed-dedup from `AGENT_LARK_FEED_DEDUP_PATH`* — changes default
  behavior/writes and breaks "opt-in" requirement.
- *Return `ok: false` on suppression* — CLI treats suppression as a successful
  guard outcome with warnings; suppression is not a transport error.
- *Add a second schema property or nested top-level flags* — contract requires
  one additive optional property.

**Consequence**: MCP gains opt-in anti-disruption parity with CLI without
changing any default call; subtraction defaults are locked by tests.

---

## ADR-W3-016 — Verification, contract hash, and PR evidence discipline

**Status**: Accepted (locked)

**Context**: This is a Phase 0 documentation-only PR; reviewers must verify that
the capsule is internally consistent, source-grounded, leak-free, and that no
non-document file changed.

**Decision**:
- Run and record actual outputs for: `TZ=UTC npm test`,
  `TZ=Asia/Shanghai npm test`, `npm run check:docs-onboarding`,
  `npm run check:leaks`, `npm pack --dry-run --json`,
  `git diff --name-only origin/main...HEAD`, restricted-vocabulary scan across
  the six capsule files, LoopX contract verifier
  (`verify --contract .../04-contract.md --json`), and global registry hash
  comparison.
- Record the SHA-256 of `04-contract.md` in `05-evidence.md`; keep
  `package.json#version` at `0.9.1`; confirm zero dependency changes and zero
  `specs/` entries in the packed tarball.
- Open a Ready (non-draft) PR against `main` on `JustinIanAI/agent-lark-ui`;
  never self-merge; report once via the task's `worker_done` channel with
  branch, PR URL, exact HEAD SHA, six capsule paths, and gate summaries.

**Rejected**:
- *Summarize gate results from memory* — evidence must contain actual measured
  outputs.
- *Open a draft PR* — explicitly requires Ready (non-draft).

**Consequence**: Phase 0 is auditable end-to-end and safe for Gate 1 review.

---

## ADR-W3-017 — Unified CLI `agent-lark-ui inbox pull|ack`

**Status**: Accepted

**Context**: `bin/agent-lark-ui.mjs` delegates to `src/cli.mjs`; existing
commands are `init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`,
`help`. `reply --ack-message-id` and reply auto-ACK already use
`ackInboundMessages`, but there is no standalone queue pull/ack. The unified
CLI is the single `agent-lark-ui` entrypoint (another executable is not added).

**Decision**:
- Add module `src/cli-inbox.mjs` implementing
  `runInboxCli(argv, io)` and register command `inbox` in `src/cli.mjs`
  (`TOP_USAGE`, `ENV_FILE_COMMANDS`, `HELP_TARGETS`, dispatch). `bin/agent-lark-ui.mjs`
  stays a thin delegate.
- Shared consumer logic lives in new `src/inbox-consumer.mjs` so CLI and MCP
  have identical semantics:
  - `peekInboundQueue({ inbox, chatId, limit })` pure preview (zero writes, no
    mkdir, no lease, no state changes; missing directory yields an empty
    queue).
  - `claimInboundQueue({ inbox, chatId, limit, at })` claims up to `limit`
    dispatchable groups through exists-only CAS `claimBatch`, returning leases
    with `lease_id`, `lease_expires_at`, `attempts`, `chat_id`, `batch_id`.
    Stops on first no-claim; never claims `dispatched` records awaiting ACK.
  - `ackInboundQueue({ inbox, messageIds, at })` wraps `ackInboundMessages`
    (message-id idempotent; already `acked` → `already_acked`; `dead_letter`
    no-op; unknown/wrong-state reported in buckets).
  - `createConfiguredInbox(config, { now, scrubber, ensure = true })` rejects
    missing `inboundInboxDir` with `INBOX_NOT_CONFIGURED`; uses config options
    (`maxRetries`, `ackTimeoutMs`, `coalesceMs`, `retentionMs`,
    `batchByRoot` in Slice 2) and `scrubConfiguredSecrets` over
    `[webhookUrl, appSecret, appId]`.
- CLI grammar:
  - `agent-lark-ui inbox pull [--chat-id <id>] [--peek | --claim]
    [--limit <n>] [--json] [--env-file <path>]`
    - `--peek` and `--claim` are mutually exclusive; default mode is `--peek`
      (read-only). `--claim` is the only write mode.
    - `--limit` default `50`, integer `1..500`: bounds the number of batches
      returned/claimed.
    - `--chat-id` optional filter (`oc_...`-safe string, max 128); omitted scans
      all chats with pending records in deterministic order.
    - `--json` prints one JSON object; without it prints a deterministic
      human-readable summary.
    - Requires `AGENT_LARK_INBOUND_INBOX_DIR` (or injected config); otherwise
      stderr `INBOX_NOT_CONFIGURED` exit 2 (same code style as existing
      `reply --ack-message-id`).
  - `agent-lark-ui inbox ack --message-id <id> [--message-id <id>]...
    [--message-ids <id,id,...>] [--json] [--env-file <path>]`
    - At least one id required; repeatable `--message-id` and optional
      comma-separated `--message-ids` are merged/deduplicated in order;
      trimmed non-empty valid message ids (1..256, no control chars); invalid
      args exit 2 without writes.
    - Calls `ackInboundMessages`; repeats are naturally idempotent; prints
      envelope JSON in `--json` mode; exit 0 when `envelope.ok`, else 1.
- `--peek` preview shape:
  `{ ok: true, mode: 'peek', batches: [{ chat_id, batch_id, state,
  message_ids, message_count, records: [...] }], total_batches, truncated }`.
  Batches ordered by chat id ascending, then state rank (`in_flight` 0,
  `dispatched` 1, `received` 2), then `batch_id` ascending. Pending states are
  `received`, `in_flight`, `dispatched` (not `acked`/`dead_letter`); each group
  uses the same grouping as `claimBatch` (existing batch groups first, fresh
  grouping) so preview matches claim membership. Records expose only scrubbed
  durable fields (`message_id`, `chat_id`, `chat_type`, `state`, `batch_id`,
  `attempts`, `text`, `root_id`, `parent_id`, `raw_content`, `mentions`,
  `received_at`, `dispatched_at`, `lease_id`, `lease_expires_at`). Secrets
  are scrubbed already by inbox writes; output still passes the tool/CLI
  scrub boundary.
- `--claim` result shape:
  `{ ok: true, mode: 'claim', batches: [{ chat_id, batch_id, records: [...
  with lease fields] }], claimed_count }`; no group claimed yields `batches: []`,
  `claimed_count: 0`, exit 0.
- `--ack` result shape: `{ ...ackInboundMessagesEnvelope, mode: 'ack' }` keys
  `ok, acked, already_acked, received, dead_letter, unknown, errors`.
- No `--peek` side effect guarantee: construction for peek uses
  `ensure: false` and `peekUnacked` performs only reads (`readdir`/`readFile`);
  no mkdir/chmod/temp/unlink/publish/lease.
- Performance: local single-pass preview/claim over filesystem is designed to
  complete well under 50ms for typical per-turn queues (no network, no
  credentials load beyond existing env-file parse); no timers/blocking sleeps.

**Rejected**:
- *Add `agent-lark-inbox` binary* — unified `agent-lark-ui` entrypoint is
  mandated; avoid expanding package bins.
- *Make `pull` default to claim* — surprise filesystem mutation; read-only
  default is safe and preview is explicitly `--peek`.
- *ACK by batch_id only* — requirement mandates `message_id` idempotent ack;
  batch-id acks would be ambiguous after partial ACK/requeue.
- *Return raw record files without scrubbing* — violates existing inbox secret
  boundary; only scrubbed records are exposed.
- *Call Feishu/network to pull messages* — consumer interface is local
  filesystem only; sweep handles upstream catch-up separately.

**Consequence**: Agents and operators can drain locally at turn end via one
unified CLI; preview is provably read-only; claim/ack inherit all CAS
guarantees.

---

## ADR-W3-018 — MCP inbox consumer tools (`peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages`)

**Status**: Accepted

**Context**: `src/mcp-server.mjs` currently registers 11 tools. Agents using
MCP need the same local Pull/Ack drain as CLI without shelling out. There is no
inbox directory resolver in MCP (only HITL store/template/file options) and tool
count is asserted in tests.

**Decision**:
- Add exactly three MCP tools to `MCP_TOOLS` and `toolHandlers`, reusing
  `src/inbox-consumer.mjs`; total tools becomes **14** (11 existing + 3). No
  other tool is removed/renamed; `MCP_SERVER_VERSION` remains `0.9.1` in Wave 3
  slices.
- Schemas (all `type: 'object'`, `additionalProperties: false`):
  1. `peek_inbound_inbox`:
     - optional `chat_id`: string minLength 1 maxLength 128, no control chars
       (safe `oc_` chat id; same generic pattern style as lifecycle schemas
       `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`).
     - optional `limit`: integer minimum 1 maximum 500 default 50.
     - pure local read-only preview, zero side effects, zero credentials/network;
       missing inbox config returns `INBOX_NOT_CONFIGURED`; missing inbox dir
       returns empty queue; identical `batches/total_batches/truncated` shape as
       CLI `--peek` plus `ok:true, configured:true`.
  2. `claim_inbound_batch`:
     - optional `chat_id` (same pattern, 1..128).
     - optional `limit`: integer minimum 1 maximum 50 default 1 (number of
       batches to claim).
     - optional `lease_timeout_ms`: integer minimum 1 maximum 600000? Keep
       fixed from config `inboundAckTimeoutMs` to avoid divergent lease semantics;
       do not add this property. Only `chat_id`, `limit` are accepted (closed
       schema).
     - claims via `claimInboundQueue`/`inbound-inbox` CAS; returns
       `{ ok:true, configured:true, claimed_count, batches:[...] }`; zero dir
       creation when nothing to claim (no ensure unless claim writes).
  3. `ack_inbound_messages`:
     - required `message_ids`: array minItems 1 maxItems 500, items string
       minLength 1 maxLength 256, no control chars (validator additionally
       rejects control chars).
     - calls `ackInboundQueue`/`ackInboundMessages`; returns the ACK envelope
       (`ok, acked, already_acked, received, dead_letter, unknown, errors` as
       existing helper) + `configured:true`; `ok:false` maps to `isError:true`
       via existing tool result wrapper; idempotent repeat returns
       `already_acked`.
- Inbox resolution in `createMcpServer`:
  - Add injectable options `inboxNow` (function returning epoch ms, defaults to
    `Date.now`) and `inbox`? Keep config-based resolution: use
    `configuredConfig` or lazy `loadConfig({ env, envFile: serverOptions.envFile,
    requireWebhook: false })` when inbox tools are called; `config.inboundInboxDir`
    must be set else `{ ok:false, code:'INBOX_NOT_CONFIGURED', tool, message }`.
    No absolute inbox path is returned to the model. Scrubber uses existing
    active secrets via `scrubText`/`configuredInboxScrubber`; all tool results
    pass through existing `sanitizeToolPayload`.
  - Tool call order: schema validation already runs in JSON-RPC dispatcher;
    handlers validate again defensively (control chars/limits) before any
    filesystem effect. No secrets/tokens included in any response.
  - MCP instructions string updated to mention the three inbox consumer tools
    and the Doorbell + Pull/Ack drain (no key rotation); existing instruction
    statements remain.
- Tests: new `test/mcp-inbound-inbox.test.mjs`; update
  `test/mcp-server.test.mjs` tool-name list and two tool-count assertions from
  11 to 14 (lines ~124, ~493, ~573); add schema/zero-write/lease/idempotency/
  not-configured/scrub tests. `tools/list` must list 14 tools.
- Slice 2 MCP `feed_dedup` adds no fourth tool and no other inbox tool.

**Rejected**:
- *One combined `pull_inbound_inbox` tool* — requirement names three distinct
  tools (peek/claim/ack) with separate effects and schemas.
- *Shell out to CLI from MCP* — slower, duplicates stdio/credential handling,
  and defeats shared consumer module.
- *Auto-create inbox dir on peek* — violates zero-side-effect preview.
- *Return absolute inbox path/unsanitized records* — leak/sanitization risk.

**Consequence**: MCP agents can drain locally before turn end; tool count and
schemas are frozen at 14 for the rest of Wave 3.

---

## ADR-W3-019 — Doorbell + Pull/Ack drain closure contract and compatibility

**Status**: Accepted

**Context**: The gateway cannot safely solve un-ACK retry by changing keys
(ADR-W3-003). The durable inbox already survives process crashes and missed
webhook delivery. Consumer drainage must be fast, idempotent, and compatible
with Slice 2 topic batching.

**Decision**:
- **Closure model**: every inbound event is persisted to the inbox before the
  Webhook doorbell is scheduled (inbox mode). The Webhook remains an
  asynchronous wake-up signal (best-effort); the consumer's per-turn drain
  (`inbox pull --peek` to inspect, `--claim` to lease, execute, then
  `inbox ack --message-id` or MCP equivalents) is the authoritative completion
  path. A missed doorbell never loses the message; a duplicate doorbell never
  causes double execution because the business turn resolves through inbox
  state/ACK, and gateway retries retain the existing idempotency key policy.
- **Zero double execution**: consumers must claim a batch with a lease and ACK
  by `message_id` only after processing; re-delivery of an already-acked record
  returns `already_acked` and does not re-lease; expiry of a lease returns
  records for re-claim per existing state machine, so the consumer action layer
  should key business effects on durable `message_id`/request id (existing
  HITL/outbox behavior).
- **Zero lost messages**: `received`, `in_flight`, and `dispatched` unacked
  states are all visible to `peek`; only `claim` moves `received` to
  `in_flight` and only `ack` moves `dispatched` to `acked`; `dead_letter`
  remains inspectable via inbox status and is not silently acked.
- **Performance target**: typical local drain batch preview/claim/ack completes
  in `< 50ms` (local filesystem read/CAS atomic link; no network); tests measure
  a representative queue and assert completion under a generous local upper
  bound while documenting the target; no artificial sleeps.
- **Slice 2 integration**: when `AGENT_LARK_INBOUND_BATCH_BY_ROOT` is true,
  `peek_inbound_inbox`/CLI peek grouping and `claim_inbound_batch`/CLI claim
  grouping use the same `(chat_id, root_id)` partitions as `claimBatch`, while
  ACK stays by `message_id` (and watermark stays per-chat). Default false keeps
  behavior unchanged.
- **No gateway behavior change**: this ADR adds no changes to `dispatchChat`
  Webhook call or `Idempotency-Key`; Slice 1's bridge diff remains limited to
  logs/sweep/GC/context-hint-relevant wiring (context hint in Slice 2).

**Rejected**:
- *Gateway-only retry with rotated keys* — forbidden duplicate execution risk.
- *Blocking long-poll inside MCP tool until messages arrive* — drains are
  per-turn local operations; existing `wait_for_decision` is for decisions, not
  inbox transport.
- *ACK before execution* — would lose messages on crash; ACK is post-processing.
- *Delete records on ACK immediately* — retention/GC owns deletion; ACK only
  transitions state.

**Consequence**: Loss-free, duplicate-safe consumption is achieved without
weakening gateway idempotency and stays compatible with topic batching.
