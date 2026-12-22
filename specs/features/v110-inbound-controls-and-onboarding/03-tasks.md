# 03 — Tasks, TDD Plan & AcceptanceTree Draft

- **Feature**: `v110-inbound-controls-and-onboarding`
- **Status**: Phase 0 DRAFT — no task starts before human Gate 1 approval.
- **Base**: `bf64d3dadf525ce43821f3de8126fede5e9e41fe` (`v1.0.0`)
- **Method**: TDD per task; every requirement/AC maps to a failing test first (or a static guard for docs/schema); Phase 1 ships in dependency order with a single atomic release-prep commit for version/docs where noted.

## 1. Task list

### V11-T1 — Shared helpers: `delivery_intent`, lease-aware ACK module, recall constants

**Requirements:** `REQ-V11-006`, `REQ-V11-009`, `REQ-V11-011`.
**Files (implementation):** `src/context-hint.mjs`, `src/inbound-ack.mjs` (new), `src/index.mjs` (barrel exports additive).
**Files (tests):** `test/context-hint.test.mjs`, `test/inbound-ack.test.mjs` (new).
**Steps (TDD):**
1. Add failing tests for `normalizeContextHint` four-field shape, default `'queue'`, legacy/unknown/malformed normalization, `deriveContextHint`/`deriveContextHintFromRecord` steer rules: explicit mention, `related_request_id`, `/steer now`, `!steer x`, `/stop`, `/stop now`, non-matches `/steerx`, `/stopping`, leading whitespace, control chars, plain queue, missing text fallback. Ensure zero IO/clock/random/throw.
2. Implement `delivery_intent` in `context-hint.mjs` (pure), export `normalizeDeliveryIntent`/constants as needed; keep existing fields/types exact.
3. Add failing tests for `preflightInboundAck`/`commitInboundAck`/`ackWithBoundedWait` (or `waitForDispatchedAck`):
   - target missing → `INBOX_ACK_TARGET_UNKNOWN`; recalled → `INBOX_RECALLED`; received → `INBOX_INVALID_TRANSITION`; acked/dead_letter → terminal ok no write; dispatched → ack; in_flight missing lease/mismatch/expired → precise codes without write; in_flight valid unexpired lease → ackClaimed; CAS race maps to fresh state; sanitized errors.
   - bounded wait: in_flight → dispatched transition occurs within wait → acked; never transitions → returns `INBOX_LEASE_REQUIRED` after bounded injected sleep/now (no wall-clock sleep in unit tests; fake sleep); injected poll/timeout constants; never throws.
4. Implement `src/inbound-ack.mjs` using inbox methods (`recordFor`, `ack`, `ackClaimed`) with injected `now`, `sleep`, `pollMs`, `timeoutMs`; scrub error messages; export from `src/index.mjs` additively.

**DoD:** unit tests green; no wall-clock or IO in helpers; existing context-hint tests updated only for added field; no existing export removed.

### V11-T2 — Durable inbox: `recalled` state, append relation, priority ordering

**Requirements:** `REQ-V11-001` (inbox part), `REQ-V11-002`, `REQ-V11-005`, `REQ-V11-008`.
**Files (implementation):** `src/inbound-inbox.mjs`, `src/inbox-consumer.mjs`.
**Files (tests):** `test/inbound-inbox.test.mjs`, `test/inbound-topic-batch.test.mjs`, `test/inbox-consumer.test.mjs`, `test/inbound-recall.test.mjs` (new), `test/inbound-append.test.mjs` (new), `test/inbound-priority.test.mjs` (new).
**Steps (TDD):**
1. Recall tests: `recalled` accepted in record validation and `status()` count; `markRecalled` transition table from §2.2 of `02-design.md` (received/in_flight external annotation/in_flight owned/dispatched/acked/dead_letter/already recalled) with CAS conflict retry bounds; repeated event no new revision; `ackInboundMessages` adds `recalled` bucket and never marks recalled as acked; late ack/ackClaimed on recalled; `markDispatched` rejects recalled (`INBOX_RECALLED`); pre-forward recall batch abort semantics (recalled member→recalled, non-recalled→received via lease-fenced release, no forward); `requeueUnacked`, `reclaimExpiredLease`, `peekUnacked`, `enqueue` idempotence, enrichment no-resurrect, GC retains recall like acked.
2. Implement state and fields, transitions, filters; keep `DELIVERY_STATES`/validation consistent; legacy records readable; all existing inbox tests remain green except additive expectations.
3. Append tests: `append_of` computation rule (same non-empty root, prior in_flight/dispatched/acked, latest selection sort/tie-break, same batch members get identical object, mixed/empty root/null, recalled prior excluded, `AGENT_LARK_INBOUND_APPEND_MERGE` false/disabled => null, requeue preserves/clears per contract, bounded scan performance smoke), claim persists `append_of`, `peekUnacked`/preview exposes it, claim envelope/topic batch ids/idempotency keys unchanged, no mutation of delivered batch.
4. Implement `resolveAppendOf` and persist at claim; add option `appendMerge` to `createInboundInbox` default true; adapt consumer batch objects with `append_of` additive.
5. Priority tests: candidate rank ordering per ADR-V11-008 (existing steer > fresh steer > existing queue > fresh queue; ties deterministic; members sorted baseline; batch id derivation unchanged; all-or-nothing rollback still works; mixed intent batch classification; existing batch group with steer member; `batchByRoot` on/off; `peek` matches claim order; preview pure read-only; consumer `claimInboundQueue`/MCP ordering via shared comparator).
6. Implement shared comparator and refactor `claimBatch` selection without altering CAS publish/rollback; update `inbox-consumer` peek/claim ordering; keep read-only guarantees.

**DoD:** all new tests green; baseline inbox/topic/consumer tests green; no `renameSync`; no lease/batch formula change; `maxRevisionsPerRecord` respected in recall annotations.

### V11-T3 — Bridge: recall event registration/handler, Early Flush, append payload

**Requirements:** `REQ-V11-001`, `REQ-V11-003` (config/status), `REQ-V11-005` (payload), `REQ-V11-007`.
**Files (implementation):** `src/bridge.mjs`, `src/config.mjs`, `src/adapters/orca-inbound.mjs`, `src/context-hint.mjs` (wire text).
**Files (tests):** `test/bridge-inbox.test.mjs`, `test/bridge-recall.test.mjs` (new), `test/config.test.mjs`, `test/orca-inbound-adapter.test.mjs` (existing adapter test file; use existing name), `test/bridge-local-hitl.test.mjs`.
**Steps (TDD):**
1. Recall handler tests: `EventDispatcher.register` includes `im.message.recalled_v1`; valid event with inbox transitions/annotates; unknown message no-op; no inbox/local-hitl disabled no-op zero writes; malformed payload ignored; chat mismatch ignored; recall event never calls webhook/forward/client IM content fetch; errors sanitized; secret scrubbing no payload leak.
2. Early Flush tests: steer + default true calls `scheduleNow` path (no coalesce wait; test with fake sleep/time proving immediate notify), queue still coalesces, `AGENT_LARK_INBOUND_EARLY_FLUSH=false` coalesces steer too, legacy record missing delivery_intent treated queue, steer while in-flight waits single-flight (no concurrent dispatch), enrichment awaited before notify, invalid config fail-safe, status includes `inbound_early_flush`.
3. Append payload tests: `buildBatchPayload` includes top-level `append_of` object/null; orca-inbound passes through; existing payload keys/types unchanged; `context_hint.delivery_intent` present from first record; recall-affected claimed batch abort/skip no webhook call.
4. Config tests: parse new env booleans when inbox enabled, defaults/null-ish when disabled per contract, status sanitized, no secret echo.
5. Implement in bridge/config/adapter; preserve all existing gates/order; update tests expecting three-field context_hint/payload shape additively.

**DoD:** all gateway/recall/config tests green; local-hitl/no-webhook guards intact; existing bridge reliability tests green.

### V11-T4 — Layer ②: send CLI/MCP one-step ACK + reply race fix

**Requirements:** `REQ-V11-009`, `REQ-V11-010`, `REQ-V11-011`, `REQ-V11-012`.
**Files (implementation):** `src/decision-send.mjs`, `src/mcp-server.mjs`, `src/reply.mjs`, `src/channels/feishu.mjs` (only if strictly needed for result pass-through; no schema change otherwise), `src/inbound-ack.mjs` (from T1), `src/reactions.mjs` (reuse only; no behavior change unless export needed).
**Files (tests):** `test/decision-send.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-inbound-inbox.test.mjs`, `test/reply-ack.test.mjs`, `test/send-ack.test.mjs` (new), `test/usage-flags.test.mjs` if existing help test file (or decision-send tests).
**Steps (TDD):**
1. CLI flag/parse tests: `--ack-message-id`, `--ack-lease-id`, `--no-reaction` recognized; conflicts (`--dry-run`, lifecycle/no-send modes, lease/no-reaction without ack id, invalid message/lease shape) exit 2 before any Feishu call/inbox writes; absent flags produce byte-identical existing results (existing tests unchanged).
2. Live orchestration tests with mock client/inbox:
   - preflight failures (`INBOX_NOT_CONFIGURED`, unknown, recalled, received, in_flight no/mismatch/expired lease) → exit 2, zero Feishu send calls, zero store/inbox mutations.
   - success `dispatched` → card send once, store updated/readback, inbox acked, reaction lifecycle invoked (working removed/done added) unless `--no-reaction`; result `ack` shape exact; JSON/non-JSON output.
   - success `in_flight` with lease → `ackClaimed`; wrong lease preflight no send.
   - send failure / orphan persist failure (`client.im.message.create` error or store failure) → no ACK, no reaction; existing failure envelope unchanged.
   - feed suppressed/coalesced → no ACK/reaction; result ok true + warning + `ack` skipped shape.
   - post-send ACK race/failure → card still ok/exit 0; `ack.ok=false` + `INBOUND_ACK_FAILED` warning; no card recall/rollback; `acked`/`dead_letter` idempotent results.
3. MCP tests: schema accepts `ack_message_id`/`ack_lease_id` only with new optional keys, rejects extra/unknown keys, rejects dry_run+ack, rejects lease without ack; preflight failures return structured tool error with no `channel.sendDecisionCard` call; live success returns existing fields + `ack`/`reaction`; tool count remains 14; tool list schema snapshot updates.
4. Reply tests: add `--lease-id` parsing/usage/conflicts; standalone `--ack-message-id --lease-id` acks in_flight; auto-ack on dispatched still works with additive `ack`; in_flight auto-ack waits for simulated `markDispatched` then acks; in_flight timeout returns warning/`ack.ok=false` and exit 0; explicit lease in_flight acks immediately; existing reply-ack tests green (updated only for additive result fields if exact).
5. Implement: decision-send orchestration using T1 helper; MCP schema/handler; reply helper/flag; keep `MCP_SERVER_VERSION`/tool count unchanged; update docs/protocol tool docs in T6/phase release-prep per allowed scope.

**DoD:** send-ack, MCP, reply tests green; no duplicate sends on post-send ACK failure; dry-run/feed-suppression zero inbox mutation; no new MCP tool.

### V11-T5 — Outbound recall CLI + onboarding (`onboard`, QR) + docs/permissions

**Requirements:** `REQ-V11-004`, `REQ-V11-013`, `REQ-V11-014`.
**Files (implementation):** `src/recall.mjs` (new), `src/cli.mjs`, `src/cli-onboard.mjs` (new), `src/qr.mjs` (new zero-dependency QR encoder/renderer), `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md` (only if required tokens mention new commands; keep skill-drift tests green), `.env.example` (new env keys/onboard notes), `docs/permissions/*.json` only if verified requirement changes (otherwise unchanged).
**Files (tests):** `test/recall-cli.test.mjs` (new), `test/onboard.test.mjs` (new), `test/qr.test.mjs` (new), `test/cli-unified.test.mjs`, `test/user-docs-onboarding-guard.test.mjs`, `test/docs-link-guard.test.mjs`, `test/cli-onboarding.test.mjs`, `test/cli-doctor.test.mjs` (if exists).
**Steps (TDD):**
1. Recall tests: `recallOutboundMessage` calls `client.im.message.delete({path:{message_id}})` exactly once; nonzero code/thrown error sanitized; missing client API fails closed; CLI flags/usage/exit codes (`INVALID_MESSAGE_ID`/config exit 2, Feishu rejection exit 1, success exit 0), `--json` envelope, no HitlRequestStore write, no secret echo, `--help`/`--version` unchanged.
2. Onboard tests with injected sdk/client/sleep/streams: `registerApp` called with exact addons profile from manifests (`preset:false`, scope lists exact, full events include `im.message.receive_v1`/`im.message.recalled_v1`, callbacks `card.action.trigger`, minimal no events/callbacks), `appId`/`createOnly` rules, `appPreset`; `onQRCodeReady` renders QR in TTY and always prints URL, `--url-only`/`--json` no QR; expiry seconds; `onStatusChange` sanitized; success writes env 0600 with app id/secret and `FEISHU_DOMAIN=lark` only for lark brand, never prints secret in stdout/stderr/JSON; existing env without `--force` fails BEFORE calling registerApp (`ENV_FILE_EXISTS`); `--dry-run` no network/credentials/no writes; missing `registerApp` fails closed `SDK_UNSUPPORTED`; error codes mapping; residual manual steps included in output/JSON; no browser open unless explicit? (no auto-open in v1.1).
3. QR tests: golden vectors for small payloads/URL, renderer output width/quiet zone, non-TTY fallback; no external command/dep.
4. Docs/onboarding guard tests: update docs with recall event, outbound recall, `--ack-message-id` recipe, onboard optional flow, new env keys; update `scripts/user-docs-onboarding-guard.mjs` expected tokens/headings and its tests only as needed while keeping all existing rules; ensure README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING/links/version pass; `.env.example` updated without secrets; `docs/permissions` unchanged unless Gate-1-approved revision; skills/docs drift test green.
5. Implement CLI routing (`recall`, `onboard`, `ENV_FILE_COMMANDS`, help targets), modules; ensure `agent-lark-ui --help` includes commands; package `files` already includes `src`/`docs`/skills so no metadata change except phase release prep.

**DoD:** recall/onboard/QR tests green; docs guards/link/leaks/version/tarball green; no new runtime dependency; no secret echo; manual steps honest.

### V11-T6 — Verification, release-prep, documentation & evidence closure

**Requirements:** `REQ-V11-014` (gates/evidence), phase deliverable discipline.
**Files:** `package.json`, `package-lock.json`, `src/mcp-server.mjs` (`MCP_SERVER_VERSION` only), `CHANGELOG.md`, `docs/releases/v1.1.0.md` (new, exclude from tarball if package `files` needs negation in release-prep), version-literal test files, `specs/features/v110-inbound-controls-and-onboarding/04-contract.md` (only contract revision required if findings change contract; otherwise frozen), `05-evidence.md`.
**Steps:**
1. Update version to `1.1.0` atomically with changelog/release notes/version tests; update `files` negation if release notes must stay out of tarball; update user docs version references per guard; no unrelated metadata churn.
2. Run full matrix (both timezones): `TZ=UTC npm test`, `TZ=Asia/Shanghai npm test`, `check:leaks`, `check:docs-onboarding`, `check:version`, `check:tarball`, `check:links`, `npm pack --dry-run --json` (confirm no specs/test/scripts; expected entries), `loopx-flow doctor` (record environment warnings) and available pre-review command (if CLI version in environment lacks `pre-review`, record the exact unavailable command/check and use equivalent static review; do not fabricate PASS).
3. Owner-assisted live-tenant verification checklist (record as PENDING/explicitly not automated): real Feishu app with recall event + outbound delete; long-connection recall event delivery; onboarding QR flow addons confirm page (gray-scale availability); publish/console checklist; live card callback with `--ack-message-id`. Do not mark complete without evidence.
4. Update `05-evidence.md` with actual commands/outputs, contract SHA-256, review matrix, PR/CI/bot status; run independent adversarial review rounds until APPROVE (0/0/0) before Gate 1 card.

**DoD:** Phase 1 PR green on all automated gates; evidence honest about live items; no merge/release without Gate 2/owner.

## 2. AcceptanceTree draft (maps outcomes → evidence → failure counterexample)

```text
Outcome O1: Recalled messages never dispatched/retried; outbound recall works and fails closed
├─ C1.1 event subscribed + handled without bypass (REQ-V11-001, AC-01/02)
│   └─ Evidence: bridge tests (register/recall no webhook/no write on unknown), permission docs
├─ C1.2 recall state transitions atomic/idempotent/retry-proof (REQ-V11-002, AC-03/04/05)
│   └─ Evidence: inbox recall tests (all states, CAS conflict, revision bound, late ACK, timer/sweep)
├─ C1.3 outbound recall CLI contract (REQ-V11-004, AC-08/09)
│   └─ Evidence: recall tests + CLI help/tests (success, rejection, invalid, no store mutation)
└─ Counterexample: recall during pending batch/after dispatch -> never delivered/retried again (NI-1)

Outcome O2: Follow-ups append/merge deterministically without editing history
├─ C2.1 pending merge baseline preserved + deterministic order (REQ-V11-005, AC-10)
├─ C2.2 append_of relation computed/persisted/emitted, null boundaries (AC-11/12)
├─ C2.3 no undocumented edit event/subscription (AC-13)
└─ Counterexample: follow-up after dispatched creates new batch + append_of; delivered batch bytes unchanged (NI-3)

Outcome O3: Priority interrupt accelerates steer without breaking queue/lease invariants
├─ C3.1 delivery_intent deterministic 4-field contract (REQ-V11-006, AC-14/15)
├─ C3.2 Early Flush schedule + single-flight/no preemption (REQ-V11-007, AC-16/17)
├─ C3.3 priority claim/preview ordering + all-or-nothing lease (REQ-V11-008, AC-18/19)
└─ Counterexample: steer arrives mid-flight -> current batch completes unchanged; next claim steer first (NI-3)

Outcome O4: One card send decision closes reaction + inbox atomically with fail-closed ACK last
├─ C4.1 CLI flags/validation/conflicts + preflight no-send (REQ-V11-009, AC-20/21/22)
├─ C4.2 send → persist → ACK last → reaction; feed/dry-run/failure no ACK (AC-23/24)
├─ C4.3 MCP additive schema/handler + 14 tools preserved (REQ-V11-010, AC-25/26)
├─ C4.4 in_flight race unified: lease/retry/structured results in send/reply/inbox (REQ-V11-011, AC-27/28)
└─ Counterexample: Feishu failure after ack-first / suppressed feed closed silently / in_flight swallowed -> impossible (NI-2)

Outcome O5: Onboarding QR setup is honest, secure, minimal-friction
├─ C5.1 research claims match SDK/docs evidence; no invented one-click claims (REQ-V11-013, AC-29/30)
├─ C5.2 onboard addons/QR/env-write/redaction/error behavior (AC-31/32/33)
├─ C5.3 docs/permissions/event checklist + guards green (REQ-V11-014, AC-34/35)
└─ Counterexample: secret echoed, sensitive config claimed via addons, publish auto-claimed -> impossible (NI-5)

Outcome O6: Additive v1.1.0 ships without breaking v1.0.0 contracts
├─ C6.1 frozen surface checks (7 bins, 14 MCP tools, flags/record compatibility, existing tests green)
├─ C6.2 guards/tarball/version/docs/leaks both TZ
└─ Counterexample: removed export/flag, new dependency, specs packed, broken legacy record -> fail closed (NI-4)
```

## 3. Out-of-scope tasks (must not appear)

- S1 attribution/header layering, S3 triage rollup/stalled receipt/snooze, `--reply-to` thread mounting, message-edit event support, new MCP tool, new bin, new runtime npm dependency, commercial/promotional content, live PR merge/tag/publish/Gate signing by worker.
