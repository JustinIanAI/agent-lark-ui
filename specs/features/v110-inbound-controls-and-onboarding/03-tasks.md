# 03 — Tasks, TDD Plan & AcceptanceTree Draft

- **Feature**: `v110-inbound-controls-and-onboarding`
- **Status**: Phase 0 DRAFT — no task starts before human Gate 1 approval.
- **Base**: `bf64d3dadf525ce43821f3de8126fede5e9e41fe` (`v1.0.0`)
- **Method**: TDD per task; every requirement/AC maps to a failing test first (or a static guard for docs/schema); Phase 1 ships in dependency order with one atomic release-prep commit for version/docs where noted.
- **Scope condition**: onboarding implementation in T5/T6 is **conditional on Gate 1 D2 explicitly selecting implementation**; default D2 is research-only (AC-29 only, no onboard modules/tests/docs advertising a command).

## 1. Task list

### V11-T1 — Shared helpers: `delivery_intent`, lease-aware ACK module, recall constants

**Requirements:** `REQ-V11-006`, `REQ-V11-009`, `REQ-V11-011`.
**Files (implementation):** `src/context-hint.mjs`, `src/inbound-ack.mjs` (new), `src/index.mjs` (barrel exports additive).
**Files (tests):** `test/context-hint.test.mjs`, `test/inbound-ack.test.mjs` (new).
**Steps (TDD):**
1. Add failing tests for `normalizeContextHint` four-field shape, default `'queue'`, legacy/unknown/malformed normalization, `deriveContextHint`/`deriveContextHintFromRecord` steer rules: explicit mention, `related_request_id`, `/steer now`, `!steer x`, `/stop`, `/stop now`, non-matches `/steerx`, `/stopping`, leading whitespace, control chars, plain queue, missing text fallback. Ensure zero IO/clock/random/throw.
2. Implement `delivery_intent` in `context-hint.mjs` (pure), export `normalizeDeliveryIntent`/constants as needed; keep existing fields/types exact.
3. Add failing tests for `preflightInboundAck`, `commitInboundAck`, `waitForAckablePreflight`, `waitForDispatchedAck`:
   - target missing → `INBOX_ACK_TARGET_UNKNOWN`; recalled/`recalled_at != null` → `INBOX_RECALLED`; received → `INBOX_INVALID_TRANSITION`; `acked` → `{ok:true, action:'none', status:'already_acked'}`; `dead_letter` → `INBOX_TARGET_DEAD_LETTER`; dispatched → action `ack`; in_flight missing lease/mismatch/expired → precise codes without write (lease shape 1–128); in_flight valid unexpired lease → `ackClaimed`; `commitInboundAck` uses `inbox.ack([messageId], {at})` and maps CAS races to fresh terminal state; sanitized errors; validates `ensureDir:false` inbox construction (baseline option name; `createConfiguredInbox` maps `ensure:false`), no mkdir/chmod, and epoch-ms `now`.
   - `waitForAckablePreflight` (read-only): in_flight → dispatched within wait returns refreshed preflight; never transitions → `INBOX_LEASE_REQUIRED` after injected sleep/now timeout; `recalled_at` during wait → `INBOX_RECALLED` immediately; no writes/mkdir in any case.
   - D3-conditional (omit if Gate 1 D3 defers reply auto-ack integration; excluded with REQ-V11-012/AC-27 and reply-auto-ack portion of AC-28): `waitForDispatchedAck`: in_flight → dispatched within wait → acked; never transitions → `INBOX_LEASE_REQUIRED`; `recalled_at`/recalled during wait → immediate terminal `{ok:true, status:'recalled'}`; explicit lease does not wait; received invalid; constants `DEFAULT_ACK_DISPATCH_WAIT_MS=2000`, `ACK_DISPATCH_POLL_MS=50` injectable (no wall-clock sleep in unit tests).
4. Implement `src/inbound-ack.mjs` using inbox methods (`recordFor`, `ack`, `ackClaimed`) with injected `now`, `sleep`, `pollMs`, `timeoutMs`; scrub error messages; export additively from `src/index.mjs`.

**DoD:** unit tests green; no wall-clock or IO in helpers; existing context-hint tests updated only for the additive field; no existing export removed.

### V11-T2 — Durable inbox: `recalled` state, append relation, priority ordering

**Requirements:** `REQ-V11-001` (inbox part), `REQ-V11-002`, `REQ-V11-005`, `REQ-V11-008`.
**Files (implementation):** `src/inbound-inbox.mjs`, `src/inbox-consumer.mjs`.
**Files (tests):** `test/inbound-inbox.test.mjs`, `test/inbound-topic-batch.test.mjs`, `test/inbox-consumer.test.mjs`, `test/inbound-recall.test.mjs` (new), `test/inbound-append.test.mjs` (new), `test/inbound-priority.test.mjs` (new).
**Steps (TDD):**
1. Recall tests: `recalled` accepted in record validation and `status()` count; `markRecalled(messageId, {at, recallType, source, chatId, leaseId})` transition table from `02-design.md` §2.2 (received / in_flight external annotation / in_flight owned with lease / dispatched / acked / dead_letter / already recalled) with CAS conflict retry bounds; repeated event no new revision; `ackInboundMessages` adds `recalled` bucket and never marks recalled as acked; late ack/ackClaimed on recalled maps to `recalled` bucket; `assertDispatchable` read-only check; `markDispatched` pre-checks all members and is all-or-nothing, default `afterDelivery:false` refuses recalled (`INBOX_RECALLED`) and post-2xx `afterDelivery:true` finalizes recalled member `recalled_after_dispatch=true` and peers `dispatched` with no release; pre-forward abort (zero webhook) uses `releaseClaim(..., {leaseId})` recalling recalled→recalled and others→received; non-2xx POST releaseClaim maps recalled member to `recalled`, peers `received`; stale claimant with wrong/expired lease leaves newer records untouched (race test); `isDispatchable`/claim/peek exclude `recalled_at != null`; `requeueUnacked`, `reclaimExpiredLease`, `peekUnacked`, `enqueue` idempotence, enrichment no-resurrect, GC retains recall like acked; existing `received` group with persisted `batch_id` minus recalled member re-derives `batch_id` from remaining membership; legacy v1.0 records readable (one-way compatibility).
2. Implement state and fields, transitions, recall-aware dispatch/release/claim filters; keep `DELIVERY_STATES`/validation consistent; existing inbox tests remain green except planned additive expectations.
3. Append tests: `append_of` computation rule (same non-empty root, prior in_flight/dispatched/acked, latest selection sort/tie-break, same batch members get identical object, mixed/empty root/null, recalled prior excluded, `AGENT_LARK_INBOUND_APPEND_MERGE` false/disabled => null, requeue preserves/clears per contract including re-derived batch case, bounded scan performance smoke), claim persists `append_of`, `peekUnacked`/preview exposes it, claim envelope/topic batch ids/idempotency keys unchanged for normal paths, no mutation of delivered batch.
4. Implement `resolveAppendOf` and persist at claim; add option `appendMerge` to `createInboundInbox` default true; adapt consumer batch objects with `append_of` additive.
5. Priority tests: candidate rank ordering per ADR-V11-008 (existing steer > fresh steer > existing queue > fresh queue; ties deterministic; members sorted baseline; batch id derivation unchanged; all-or-nothing rollback still works; mixed intent batch classification; existing batch group with steer member; `batchByRoot` on/off; `steerOnly` filters ranks 0/1 only; `peek` matches claim order; preview pure read-only; consumer `claimInboundQueue`/MCP ordering via shared comparator).
6. Implement shared comparator, `claimBatch(chatId, {steerOnly})` selection without altering CAS publish/rollback; update `inbox-consumer` peek/claim ordering; keep read-only guarantees.

**DoD:** all new tests green; baseline inbox/topic/consumer tests green; no `renameSync`; no lease/batch formula change for normal path; `maxRevisionsPerRecord` respected in recall annotations.

### V11-T3 — Bridge: recall event registration/handler, Early Flush, append payload

**Requirements:** `REQ-V11-001`, `REQ-V11-003` (config/status), `REQ-V11-005` (payload), `REQ-V11-007`.
**Files (implementation):** `src/bridge.mjs`, `src/config.mjs`, `src/adapters/orca-inbound.mjs`, `src/context-hint.mjs` (wire text).
**Files (tests):** `test/bridge-inbox.test.mjs`, `test/bridge-recall.test.mjs` (new), `test/config.test.mjs`, `test/orca-inbound-batch.test.mjs`, `test/bridge-local-hitl.test.mjs`, `test/bridge-reliability.test.mjs`.
**Steps (TDD):**
1. Recall handler tests: `EventDispatcher.register` (`src/bridge.mjs:1180-1185` baseline) includes `im.message.recalled_v1`; valid event with inbox transitions/annotates; unknown message no-op; no inbox/local-hitl disabled no-op zero writes; malformed payload ignored; chat mismatch ignored; recall event never calls webhook/forward/client IM content fetch; errors sanitized; secret scrubbing no payload leak. Dispatch tests: recall before forward aborts no webhook; recall during 2xx POST yields recalled_after_dispatch + peers dispatched and zero release/re-send; recall during non-2xx POST/abort transitions recalled member to recalled and peers retried cleanly; no 2xx response enters `releaseClaim`.
2. Early Flush tests: steer + default true calls `scheduleNow` path (no coalesce wait; fake sleep/time proves immediate notify), queue still coalesces, `AGENT_LARK_INBOUND_EARLY_FLUSH=false` coalesces steer too, legacy record missing delivery_intent treated queue, steer while in-flight waits single-flight (no concurrent dispatch), enrichment awaited before notify, invalid config fail-safe, status includes `inbound_early_flush`/`inbound_append_merge`. `batchByRoot=true` test: queue-only enrichment-done plain-text group whose window is open stays `received` when a later steer triggers Early Flush (`steerOnly:true` drain); normal timer/tick later drains it. Ride-along cases tested/documented in both modes: `batchByRoot=false` queue sharing fresh chat-wide group with steer rides; `batchByRoot=true` queue sharing same non-empty trimmed `root_id` (or empty-root group) with steer rides; only queue-only groups are protected.
3. Append payload tests: `buildBatchPayload` includes top-level `append_of` object/null; `orca-inbound` forwards `append_of` and `context_hint` (including `delivery_intent`) when present and preserves byte-identical existing output when absent; existing payload keys/types unchanged; `context_hint.delivery_intent` present from first record; recall-affected claimed batch abort/skip no webhook call.
4. Config tests: parse new env booleans when inbox enabled, both `false` when inbox disabled per contract, status sanitized, no secret echo.
5. Implement in bridge/config/adapter; preserve all existing gates/order; update tests expecting three-field context_hint/payload shape additively (no old behavior assertion removed/weakened).

**DoD:** all gateway/recall/config tests green; local-hitl/no-webhook guards intact; existing bridge reliability tests green.

### V11-T4 — Layer ②: send CLI/MCP one-step ACK + reply race fix

**Requirements:** `REQ-V11-009`, `REQ-V11-010`, `REQ-V11-011` (send/MCP preflight parts unconditional; `waitForDispatchedAck` D3-conditional), `REQ-V11-012` (D3-conditional; excluded with AC-27 and reply-auto-ack portion of AC-28 if D3 defers).
**Files (implementation):** `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/reply.mjs`, `src/channels/feishu.mjs` (only if strictly needed for result pass-through; no schema change otherwise), `src/inbound-ack.mjs` (from T1). **Read-only reuse (not edited; outside write scope):** `src/reactions.mjs` (`completeMessageReaction(client, options)` unchanged).
**Files (tests):** `test/decision-send.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-inbound-inbox.test.mjs`, `test/reply-ack.test.mjs`, `test/send-ack.test.mjs` (new).
**Steps (TDD):**
1. CLI flag/parse tests: `--ack-message-id`, `--ack-lease-id`, `--no-reaction` recognized; conflicts (`--dry-run`, lifecycle/no-send modes, lease/no-reaction without ack id, invalid message/lease shape: message ≤256/no-control, lease ≤128/no-control) exit 2 before any Feishu call/inbox writes/mkdir; absent flags produce byte-identical existing results (existing tests unchanged).
2. Live orchestration tests with mock client/inbox:
   - preflight failures (`INBOX_NOT_CONFIGURED`, unknown, recalled, received, dead_letter `INBOX_TARGET_DEAD_LETTER`, in_flight no/mismatch/expired lease, lease >128) → exit 2, zero Feishu send calls, zero store/inbox mutations, `ensureDir:false` verified no mkdir/chmod; preflight inbox clock is epoch-ms and expired lease is detected.
   - in_flight send/MCP without lease: simulated bridge `markDispatched` during bounded wait → preflight succeeds then sends; timeout → exit 2 `INBOX_LEASE_REQUIRED` with zero send/store writes; recall annotation during wait → `INBOX_RECALLED`.
   - already-`acked` target: preflight `action:'none'` → exit 0 idempotent JSON `{ok:true,idempotent:true,skipped:true,reason:'already_acked',ack:{ok:true,message_id,status:'already_acked'}}`, zero Feishu send/store write/reaction (no duplicate card on retry).
   - success `dispatched` → card send once, store updated/readback, inbox acked via `ack([id])`, reaction lifecycle invoked with `completeMessageReaction(client, {...})` (working removed/done added) unless `--no-reaction`; result `ack`/`reaction` shapes exact; JSON/non-JSON output.
   - success `in_flight` with lease → `ackClaimed`; wrong lease preflight no send.
   - send failure / orphan persist failure (`client.im.message.create` error or store failure) → no ACK, no reaction; existing failure envelope unchanged plus skipped `ack` reason `send_failed`.
   - feed suppressed/coalesced → no ACK/reaction; result ok true + warning + `ack:{ok:false,skipped:true,reason:'feed_suppressed'}`.
   - post-send ACK race/failure → card still ok/exit 0; `ack.ok=false` + `INBOUND_ACK_FAILED` warning; no card recall/rollback or duplicate send; race to terminal `acked`/`dead_letter`/`recalled` maps to terminal status.
3. MCP tests: schema accepts `ack_message_id`/`ack_lease_id` only as new optional keys (lease maxLength 128), rejects extra/unknown keys, rejects dry_run+ack, rejects lease without ack; preflight failures return structured tool error with no `channel.sendDecisionCard` call; already-acked short-circuit returns idempotent result no channel call; in_flight bounded preflight wait; live success returns existing fields + `ack`/`reaction`; tool count remains 14; tool list schema snapshot updates.
4. D3-conditional (omit if D3 defers reply auto-ack integration; then AC-27 and reply-auto-ack portion of AC-28 are excluded and the v1.0.0 reply auto-ack race is documented as a known limitation): reply tests: add `--lease-id` parsing/usage/conflicts; standalone `--ack-message-id --lease-id` acks in_flight; auto-ack on dispatched still works with additive `ack`; in_flight auto-ack waits for simulated `markDispatched` then acks; in_flight timeout returns warning/`ack.ok=false` and exit 0; recall during auto-ack wait returns terminal recalled immediately; explicit lease in_flight acks immediately; existing reply-ack tests green (updated only for additive result fields if exact).
5. Implement: decision-send orchestration using T1 helpers; MCP schema/handler; reply helper/flag (only when D3 included); keep `MCP_SERVER_VERSION`/tool count unchanged; update docs/protocol tool docs in T5/T6/phase release-prep per allowed scope.

**DoD:** send-ack, MCP, reply tests green; no duplicate sends on post-send ACK failure or already-acked retry; dry-run/feed-suppression/preflight failure zero inbox mutation/mkdir; no new MCP tool.

### V11-T5 — Outbound recall CLI + docs/permissions + (conditional D2) onboarding

**Requirements:** `REQ-V11-004`, `REQ-V11-013` (conditional AC-30..32 if D2 opts in), `REQ-V11-014`.
**Files (implementation, default regardless of D2):** `src/recall.mjs` (new), `src/cli.mjs` (recall routing + `ENV_FILE_COMMANDS`/help), `.env.example`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md` only if required by drift tests; `docs/permissions/*.json` only after verified contradiction + Gate 1 contract revision.
**Conditional files (ONLY if Gate 1 D2 explicitly opts into implementation):** `src/cli-onboard.mjs` (new), `src/qr.mjs` (new zero-dependency QR encoder/renderer), `src/cli.mjs` (onboard routing), `docs/QUICKSTART.md` onboard fast-path section, `.env.example` onboard notes, `scripts/user-docs-onboarding-guard.mjs` expected-token update only if docs tokens change.
**Files (tests):** `test/recall-cli.test.mjs` (new), `test/cli-unified.test.mjs`, `test/user-docs-onboarding-guard.test.mjs`, `test/docs-link-guard.test.mjs`, `test/cli-onboarding.test.mjs`; conditional: `test/onboard.test.mjs` (new), `test/qr.test.mjs` (new).
**Steps (TDD):**
1. Recall tests: `recallOutboundMessage` calls `client.im.message.delete({path:{message_id}})` exactly once; nonzero code/thrown/missing API returns flat sanitized `{ok:false, code:'FEISHU_API_ERROR', message}` (never nested `error`), never throws raw; CLI flags/usage/exit codes (`INVALID_MESSAGE_ID`/config exit 2, Feishu rejection exit 1, success exit 0), `--json` envelope, no HitlRequestStore write, no secret echo, `--help`/`--version` unchanged.
2. Default docs tests: update docs with recall event `im.message.recalled_v1`, outbound `recall` command, `--ack-message-id` recipe (one card per transition), new env keys, `append_of`/`delivery_intent`/`recalled` bucket notes, and verified onboarding research boundary/manual steps. Docs must not advertise `onboard` if D2 is research-only. Keep onboarding guard passing without weakening rules; link/version/leaks green; `.env.example` updated without secrets; permissions JSON unchanged unless contract revision.
3. Conditional onboard tests (only if D2 opted in): `registerApp` called with exact addons (`preset:false`, full 8 scopes, events `im.message.receive_v1`/`im.message.recalled_v1`, callbacks `card.action.trigger`; minimal `im:message:send_as_bot`, no events/callbacks), `appId`/`createOnly` rules; QR rendered in TTY, URL-only/JSON/non-TTY no QR; expiry seconds; status lines sanitized; success writes env 0600 (`LARK_APP_ID`/`LARK_APP_SECRET`, `FEISHU_DOMAIN=lark` only for lark brand), never prints secret in stdout/stderr/JSON; env exists preflight before network (`ENV_FILE_EXISTS`); `INVALID_APP_ID`; `--dry-run` no network/credentials/writes with JSON `{ok:true,dry_run:true,profile,addons,env_file,env_file_exists,manual_steps}`; missing `registerApp` fails closed `SDK_UNSUPPORTED`; auth error codes/exit 1; residual manual steps in output/JSON; no browser auto-open.
4. Conditional QR tests: golden vectors for URL payloads, renderer width/quiet zone, no external command/dependency.
5. Implement routing/modules; `agent-lark-ui --help` includes `recall` and (conditional) `onboard`; package `files` unchanged until release prep.

**DoD:** recall tests + default docs guards green; conditional onboard/QR tests green only when D2 opted in; no new runtime dependency; no secret echo; manual steps honest.

### V11-T6 — Verification, release-prep, documentation & evidence closure

**Requirements:** `REQ-V11-014` (gates/evidence), phase deliverable discipline.
**Files:** `package.json`, `package-lock.json`, `src/mcp-server.mjs` (`MCP_SERVER_VERSION` only), `CHANGELOG.md`, `docs/releases/v1.1.0.md` (new, exclude from tarball via `files` negation in release-prep), version-literal test files, conditional onboard docs/guard updates only if D2 opted in, `specs/features/v110-inbound-controls-and-onboarding/04-contract.md` (only contract revision required if findings change contract; otherwise frozen), `05-evidence.md`.
**Steps:**
1. Update version to `1.1.0` atomically with changelog/release notes/version tests; update `files` negation for release notes; update user docs version references per guard; no unrelated metadata churn.
2. Run full matrix (both timezones): `TZ=UTC npm test`, `TZ=Asia/Shanghai npm test`, `check:leaks`, `check:docs-onboarding`, `check:version`, `check:tarball`, `check:links`, `npm pack --dry-run --json` (confirm no specs/test/scripts; expected entries), `loopx-flow doctor` (record environment warnings); if local CLI lacks `pre-review`, record the exact unavailable command honestly and use equivalent static/diff review; never fabricate PASS.
3. Owner-assisted live-tenant verification checklist (PENDING/explicitly not automated): real Feishu app with recall event + outbound delete; long-connection recall event delivery; conditional onboarding QR addons confirm page (gray-scale availability); publish/console checklist; live card callback with `--ack-message-id`. Do not mark complete without evidence.
4. Update `05-evidence.md` with actual commands/outputs, contract SHA-256, review matrix, PR/CI/bot status; run independent adversarial review rounds until APPROVE (0/0/0) before Gate 1 card.

**DoD:** Phase 1 PR green on all automated gates; evidence honest about live items; no merge/release without Gate 2/owner.

## 2. AcceptanceTree draft (maps outcomes → evidence → failure counterexample)

```text
Outcome O1: Recalled messages never dispatched/retried; outbound recall works and fails closed
├─ C1.1 event subscribed + handled without bypass (REQ-V11-001, AC-01/02)
├─ C1.2 recall state/annotation/release/POST/rederive atomic and retry-proof (REQ-V11-002, AC-03/04/05/06/07)
├─ C1.3 outbound recall CLI contract (REQ-V11-004, AC-08/09)
└─ Counterexample: recall during pending batch, POST, or after dispatch -> never delivered/retried again; peers not duplicated (NI-1/NI-3)

Outcome O2: Follow-ups append/merge deterministically without editing history
├─ C2.1 pending merge baseline preserved + deterministic order + one-way compat (REQ-V11-005, AC-10)
├─ C2.2 append_of relation computed/persisted/emitted + adapter forward, null boundaries (AC-11/12)
├─ C2.3 no undocumented edit event/subscription (AC-13)
└─ Counterexample: follow-up after dispatched creates new batch + append_of; delivered batch bytes unchanged (NI-3)

Outcome O3: Priority interrupt accelerates steer without breaking queue/lease invariants
├─ C3.1 delivery_intent deterministic 4-field contract (REQ-V11-006, AC-14/15)
├─ C3.2 Early Flush schedule + steerOnly drain + single-flight/no preemption + queue window protected (REQ-V11-003/007, AC-16/17)
├─ C3.3 priority claim/preview ordering + all-or-nothing lease (REQ-V11-008, AC-18/19)
└─ Counterexample: steer arrives mid-flight -> current batch completes unchanged; next claim steer first; open queue window not drained (NI-3)

Outcome O4: One card send decision closes reaction + inbox atomically with fail-closed ACK last
├─ C4.1 CLI flags/validation/conflicts + preflight no-send (REQ-V11-009, AC-20/21)
├─ C4.2 send → persist → ACK last → reaction; idempotent acked short-circuit; dead_letter fail; feed/dry-run/failure no ACK (AC-22/23/24/25)
├─ C4.3 MCP additive closed schema/handler + 14 tools + idempotent/preflight parity (REQ-V11-010, AC-26)
├─ C4.4 in_flight race unified: read-only bounded wait in send/MCP preflight (unconditional, AC-21) + D3-conditional reply/inbox lease/retry/structured results (REQ-V11-011/012, AC-27 and reply-auto-ack portion of AC-28)
└─ Counterexample: Feishu failure after ack-first / duplicate card on acked retry / suppressed feed closed silently / in_flight swallowed or misreported -> impossible (NI-2/NI-5)

Outcome O5: Onboarding QR research is honest, secure, bounded; implementation conditional
├─ C5.1 research claims match SDK/docs evidence; no invented one-click claims (REQ-V11-013, AC-29)
├─ C5.2 conditional onboard addons/QR/env-write/redaction/error behavior only if D2 opts in (AC-30/31/32)
├─ C5.3 docs/permissions/event checklist + guards green (REQ-V11-014, AC-33)
└─ Counterexample: secret echoed, sensitive config claimed via addons, publish auto-claimed, unimplemented command advertised -> impossible (NI-5)

Outcome O6: Additive v1.1.0 ships without breaking v1.0.0 contracts
├─ C6.1 frozen surface checks (7 bins, 14 MCP tools, flags/one-way record compat, existing behavior tests with planned additive updates only) (AC-34)
├─ C6.2 guards/tarball/version/docs/leaks both TZ + release prep (AC-35)
└─ Counterexample: removed export/flag, new dependency, specs packed, v1.1 reader broken on v1.0 record, weakened old assertion -> fail closed (NI-4)
```

Note: AC-30..32 (conditional onboarding implementation) are excluded if Gate 1 D2 stays research-only (default); AC-29 research conclusion remains binding.

## 3. Out-of-scope tasks (must not appear)

- S1 attribution/header layering, S3 triage rollup/stalled receipt/snooze, `--reply-to` thread mounting, message-edit event support, new MCP tool, new bin, new runtime npm dependency, commercial/promotional content, live PR merge/tag/publish/Gate signing by worker, default onboarding implementation without explicit D2 opt-in.
