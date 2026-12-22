# 04 — v1.1.0 Contract (Phase 0 DRAFT)

- **Contract status**: `DRAFT` — requires human Gate 1 approval; this file is not self-approved.
- **Feature**: `v110-inbound-controls-and-onboarding`
- **Base commit**: `bf64d3dadf525ce43821f3de8126fede5e9e41fe` (`origin/main`, post-PR #48, `v1.0.0`)
- **Spec branch**: `docs/v110-phase0-wave36-s2-capsule`
- **Date**: 2026-12-22
- **Design inputs**: `specs/features/v110-inbound-controls-and-onboarding/00-context.md` through `03-tasks.md`, `06-verify-tree.md`; `specs/design/v1.1-attention-focus-design.md`.
- **Phase boundary**: Phase 0 is docs-only (seven Markdown files under this directory). Zero `src/`, `bin/`, `test/`, `scripts/`, `docs/`, `examples/`, `skills/`, `package.json`, `package-lock.json`, dependency, or version changes. Phase 1 implementation starts only after human Gate 1 approval recorded outside these files.

## 0. Negative Invariants (must NEVER happen; top Gate 1 filter)

| ID | Invariant | Concrete counterexample |
| --- | --- | --- |
| **NI-1 Recall integrity** | Never deliver a recalled inbound message after recall is observed; never delete or overwrite an inbox record outside atomic revision CAS; never resurrect a recalled record via lease expiry, ACK timeout, retry, enrichment, or watermark sweep. | User recalls one message in a pending burst. A naive handler deletes the record file or marks it `acked`: `claimBatch` loses the other messages or a retry/sweep re-enqueues the recalled message and delivers it. |
| **NI-2 ACK is the last step** | Never ACK/mark done before card send + store persist + readback succeed; never ACK on `--dry-run`, feed suppression/coalescing, send/persist failure, or orphan; never ACK with missing, mismatched, or expired lease; never hide an ACK/lease failure. | `agent-lark-send --ack-message-id` ACKs before Feishu returns HTTP 500: the message is lost with no card. `feed_dedup` suppresses the card but ACK closes the message silently. An `in_flight` ACK without lease is only logged, as in v1.0.0 `reply.mjs`. |
| **NI-3 Immutable batches, no preemption** | Never reopen, mutate, split, or re-key an `in_flight`/`dispatched`/`acked` batch; never change a delivered batch's membership or `Idempotency-Key`; never let `steer` cancel/kill/abort an in-flight delivery; never merge a follow-up into an already-delivered payload. | A `steer` arrives while a queue batch is `in_flight`; an implementation reorders/removes members or changes `batch_id`/`inbound:<batch_id>` key, or kills the downstream process. Another appends a follow-up into a `dispatched` batch and re-sends it. |
| **NI-4 Gates and compatibility stay intact** | Never bypass or weaken sender/chat/mention/dedupe gates or secret scrubbing; never crash/mutate when optional new features are unconfigured; never break frozen v1.0.0 surfaces (7 bins, 14 MCP tools, existing CLI flags/exit codes, record/state compatibility, existing tests). | Recall or append forwards content before allowlists; unset new envs crash the bridge; a v1.1.0 record makes a v1.0.0 reader throw; new flags change existing behavior when omitted; a new runtime dependency or MCP tool is added. |
| **NI-5 No invented Feishu capability, no duplicate surface, no secret echo** | Never rely on unverified Feishu APIs/events/permissions (edit event; QR addons carrying sensitive config); never promise one-click settings that still need console publish; never echo `client_secret`/credentials in stdout, logs, JSON, or docs; never create a second completion/decision surface for one state transition. | Subscribing to undocumented `im.message.updated_v1` as supported; claiming `registerApp` sets long-connection/encrypt or auto-publishes; `onboard --json` prints `client_secret`; requiring workers to call both `agent-lark-send` and `agent-lark-reply` so two cards appear. |

## 1. Requirements

### REQ-V11-001 — Inbound recall event subscription and local handler

Must: register official `im.message.recalled_v1` on the existing bridge `EventDispatcher` long connection; validate payload (`message_id` string trimmed non-empty ≤ 256 chars, no C0/C1 control chars; normalize `recall_type` to `message_owner`/`group_owner`/`group_manager`/`enterprise_manager` or `null`; parse `recall_time` to finite non-negative epoch ms else injected `now`); optionally ignore on missing local record/chat mismatch (`chat_id` non-empty and differs from stored) with sanitized status and no write; never fetch/forward content; never bypass gates; when inbox absent or local-hitl inbound disabled return `skipped_no_inbox`/`skipped_inbound_disabled` with zero writes/throws; malformed payloads ignored with sanitized log and no raw payload logged.

### REQ-V11-002 — Recall state model and transitions

Must: add terminal `recalled` state and optional record fields `recalled_at`, `recall_type`, `recalled_after_dispatch`, `recall_source` (`'inbound_event'`), readable when absent; `markRecalled(messageId, {at, recallType, source, chatId, leaseId})` via immutable revision CAS (bounded conflict retries, sanitized conflict outcome):
- `received → recalled` (`recalled_after_dispatch=false`);
- `in_flight` without lease: annotate `recalled_at`/`recall_type`/`recall_source` only (`annotated_in_flight`), state/lease unchanged; with matching owning lease: `in_flight → recalled` (`recalled_after_dispatch=false`, clear lease fields);
- `dispatched → recalled` (`recalled_after_dispatch=true`, clear lease fields);
- `acked`: at most one annotation revision (`annotated_acked`), state/acked_at unchanged; repeat `already_recalled`;
- `dead_letter`: at most one annotation (`annotated_dead_letter`), never resurrect; `recalled` repeat → `already_recalled` no revision.
Must: exclude recalled records from `claimBatch`, `peekUnacked` pending previews, `requeueUnacked`, tick/ACK-timeout retry, enrichment scheduling; `markDispatched` refuses recalled (`INBOX_RECALLED`); `reclaimExpiredLease` maps `in_flight` with `recalled_at` to `recalled` (not `received`); `ackInboundMessages` adds additive `recalled` bucket (terminal ok, never `acked`; late ack maps to `recalled` not `errors`); `status()` adds `recalled` count; GC retains recalled like acked; enrichment on recalled is skipped/no-op and never reverts state; sweep skips `deleted === true` items and `enqueue` never overwrites/resurrects an existing recalled record; pre-forward recall of any claimed batch member aborts the claim with no webhook call: recalled members → `recalled`, non-recalled members → `received` via lease-fenced release.

### REQ-V11-003 — Configuration defaults and sanitized status

Must: when inbound inbox enabled, parse `AGENT_LARK_INBOUND_EARLY_FLUSH` and `AGENT_LARK_INBOUND_APPEND_MERGE` as booleans defaulting `true`; when inbox disabled both are `false`; config status exposes sanitized booleans `inbound_early_flush`, `inbound_append_merge`; no new environment variable for ACK wait (constants, not env); existing env behavior untouched; no secrets in status.

### REQ-V11-004 — Outbound recall library and CLI

Must: `src/recall.mjs` validates message id (string trimmed non-empty ≤ 256 chars, no control chars) and calls `client.im.message.delete({path:{message_id}})` once; never calls `im.message.update`; treats response without nonzero code as success, nonzero/thrown/missing API as sanitized `{ok:false, code:'FEISHU_API_ERROR', message}`; CLI `agent-lark-ui recall --message-id <id> [--json] [--env-file <path>] [--help]` uses config credentials (webhook not required), exit `0` success `{ok:true, message_id}`, `2` usage/config/preflight (`INVALID_MESSAGE_ID` etc.) before network, `1` Feishu rejection; never mutates `HitlRequestStore`; never echoes secrets; no new bin/MCP tool.

### REQ-V11-005 — INB-002 append/merge without edit-event fiction

Must: keep baseline pending coalescing/deterministic order/batch identity formula/idempotency key; add claim-time `append_of` for a fresh batch only when `appendMerge` enabled and every member shares the same non-empty trimmed `root_id` in the same chat: `{batch_id, message_ids, root_id}` referencing latest prior non-recalled batch (`in_flight`/`dispatched`/`acked`) in same chat/root excluding current members, ordered by `max(dispatched_at ?? 0, acked_at ?? 0, received_at ?? 0)` descending, tie-break `batch_id` ascending, `message_ids` sorted ascending; otherwise `append_of=null`; persist identical object on each claimed member; emit additive top-level `append_of` in bridge batch payload and orca-inbound adapter, and in `peek_inbound_inbox`/`claim_inbound_batch` batch objects; `requeueUnacked` preserves `append_of` only if all requeued members carry the identical non-null object else clears to `null`; existing `batch_id` groups keep stored values at next claim; never subscribe to `im.message.updated_v1`; never use `im.message.update`.

### REQ-V11-006 — Deterministic `context_hint.delivery_intent`

Must: `context_hint` contains exactly four keys: existing three unchanged + `delivery_intent: 'steer'|'queue'`; missing/unknown/non-string defaults `'queue'`; `deriveContextHint` classification first-match: explicit mention → steer; non-null `related_request_id` → steer; message text after trimming leading whitespace and rejecting any C0/C1 control chars starts with case-sensitive token `/steer`, `!steer`, or `/stop` followed by end-of-string or whitespace → steer; else queue; pure deterministic (no IO/clock/random/throw); legacy records normalize to queue; frozen prefix list constant.

### REQ-V11-007 — Early Flush

Must: when inbox enabled, `schedule(record)` checks normalized `delivery_intent`: steer and `inboundEarlyFlush !== false` → `scheduleNow(record)` directly (no coalesce wait); queue keeps existing coalesce window; `AGENT_LARK_INBOUND_EARLY_FLUSH=false` makes all intents use coalesce; enrichment still awaited before notify; single-flight `notify(chatId)` preserved; never cancels an open queue window, never preempts/aborts in-flight webhook; missing/invalid config never crashes.

### REQ-V11-008 — Priority dequeue

Must: one shared comparator for claimable candidate groups: rank 0 existing `batch_id` group with ≥1 steer member; rank 1 fresh steer group; rank 2 existing queue-only group; rank 3 fresh queue-only group; ties deterministic (existing keys lexicographic ascending; fresh roots non-empty lexicographic ascending then empty; members `(received_at, message_id)` ascending) preserving baseline batch identity formula and all-or-nothing CAS/lease/rollback; `peekUnacked`/consumer preview and claim share comparator; `batch_id` groups are never split/merged/re-keyed; payload top-level `context_hint` stays first ordered record; no cross-chat global queue; no aging.

### REQ-V11-009 — `agent-lark-send --ack-message-id` one-step closure

Must: add `--ack-message-id`, `--ack-lease-id` (only with ack id), `--no-reaction` (only with ack id); reject ack id with `--dry-run`/lifecycle/no-send modes/usage conflicts exit 2 before any fs/network; validate shapes; preflight fail-closed before Feishu send/inbox/store mutation: `INBOX_NOT_CONFIGURED`, `INBOX_ACK_TARGET_UNKNOWN`, `INBOX_RECALLED` (state recalled or `recalled_at != null`), `INBOX_INVALID_TRANSITION` (received), `INBOX_LEASE_REQUIRED`/`INBOX_LEASE_MISMATCH`/`INBOX_LEASE_EXPIRED` (`in_flight`), idempotent `acked`/`dead_letter` allowed; preflight errors print one sanitized stderr line and exit 2 with no stdout JSON and no card; ordering after existing send: send + persist/readback unchanged → then commit ACK last (`ack` for dispatched or `ackClaimed` for in-flight with lease) → then best-effort reaction cleanup unless `--no-reaction`; no ACK/reaction on send/persist/orphan failure (`ack:{ok:false, skipped:true, reason:'send_failed'}`) or feed suppression/coalescing (`ack:{ok:false, skipped:true, reason:'feed_suppressed'}`); on send success set `ack:{ok:true, message_id, status}` or `{ok:false, message_id, code}` + warning `{code:'INBOUND_ACK_FAILED', message_id, ack_code}`; exit 0 when card delivered even if post-send ACK failed; `ack` absent and outputs unchanged when flag omitted; never auto-call `agent-lark-reply`; no second card surface.

### REQ-V11-010 — MCP boundary and `--reply-to` deferral

Must: `send_decision_card` closed schema adds only optional `ack_message_id`, `ack_lease_id` (no strict `om_` regex; handler validates trimmed non-empty ≤ 256 no control chars); reject `ack_lease_id` without `ack_message_id`, `dry_run:true` with ack id, invalid shapes as `INVALID_TOOL_ARGUMENTS` before fs/network; apply REQ-V11-009 preflight and ordering; preflight failures return `{ok:false, code:'<INBOX_...>', tool:'send_decision_card', message}` without Feishu call; live result adds `ack` and (always, no opt-out in v1.1.0) best-effort `reaction` plus `INBOUND_ACK_FAILED` warning on post-send failure; preserve existing outward sanitization; existing calls without fields unchanged; 14 tools remain; `--reply-to` thread mounting is explicitly deferred (Gate 1 D4).

### REQ-V11-011 — Unified lease-aware ACK helper and `in_flight` race (D3)

Must: shared `src/inbound-ack.mjs` (exported additively from `src/index.mjs`) with `preflightInboundAck`, `commitInboundAck`, `waitForDispatchedAck` per `02-design.md` §5.1; constants `DEFAULT_ACK_DISPATCH_WAIT_MS=2000`, `ACK_DISPATCH_POLL_MS=50`, injectable sleep/now; sanitized structured results, never throws; terminal `recalled`/`acked`/`dead_letter` no-op for commit; preflight rejects recalled/invalid/lease failures; send CLI/MCP use preflight+commit; reply auto-ack and standalone lease use same helper; recommended included in v1.1.0 (conditional on Gate 1 D3; if deferred, REQ-V11-012 and the reply/shared-helper ACs are excluded and documented as known limitation).

### REQ-V11-012 — `agent-lark-reply` lease and visible auto-ack outcome (D3)

Must: add `--lease-id` allowed only with `--message-id` or `--ack-message-id` (else exit 2; shape validation); standalone `--ack-message-id` passes lease to `ackInboundMessages`; auto-ack after live `--message-id` with inbox uses `waitForDispatchedAck` (immediate commit with lease; bounded wait 2000 ms/50 ms for `in_flight → dispatched` without lease); result gains additive `ack` (`{ok:true, message_id, status}` or `{ok:false, message_id, code}`); failure appends warning `{code:'INBOUND_ACK_FAILED', message_id, ack_code}` plus sanitized warn; never throws; reply delivery success remains exit 0; standalone ack exit semantics unchanged; existing dispatched auto-ack tests/behavior preserved.

### REQ-V11-013 — Feishu onboarding research and Phase 1 `agent-lark-ui onboard` (D2)

Must: capsule records verified SDK 1.77.0 evidence and hard boundaries (partial yes via `registerApp` addons public config only; no sensitive config/publish/gray-scale guarantee; additive only; unknown names silently dropped; URL not QR image); Phase 1 unified subcommand `onboard` flags `--profile full|minimal` (default full), `--app-id`, `--env-file`, `--force`, `--dry-run`, `--json`, `--url-only`, `--help`; `full` addons: `preset:false`, exact 8 full-bridge scopes tenant, events `im.message.receive_v1` + `im.message.recalled_v1`, callbacks `card.action.trigger`; `minimal`: `preset:false`, `im:message:send_as_bot`, no events/callbacks; `createOnly:true` only when no app id; feature-detect `registerApp` (`SDK_UNSUPPORTED` exit 2 before network); validate app id (`INVALID_APP_ID` exit 2); env existence check before network (`ENV_FILE_EXISTS` exit 2 unless `--force`); `--dry-run` no network/credentials/writes exit 0 JSON `{ok:true,dry_run:true,profile,addons,env_file,env_file_exists,manual_steps}`; on URL print URL, render zero-dependency QR only TTY non-url-only non-json, print expiry; never auto-open browser or write URL to files/logs; on success write `LARK_APP_ID`/`LARK_APP_SECRET` atomically 0600/0700 (`FEISHU_DOMAIN=lark` only when `user_info.tenant_brand === 'lark'`), print residual manual checklist (long-connection events/callback, publish version, doctor probe), JSON `{ok:true,app_id,env_file,profile,addons_summary:{scopes_count,events,callbacks},manual_steps,env_file_written:true,qr_rendered,event_subscription_mode:'websocket_required',user_info? safe subset}`; **never** echo `client_secret`; map SDK errors `access_denied`→`ONBOARD_ACCESS_DENIED`, `expired_token`→`ONBOARD_EXPIRED`, `abort`→`ONBOARD_ABORTED` exit 1 sanitized; write failure → `ENV_WRITE_FAILED` exit 1 no secret echo; no `applicationConfig.patch`; if D2 selects research-only, implementation requirements/ACs are excluded.

### REQ-V11-014 — Compatibility, docs/permissions, release prep and evidence

Must: keep 7 bins, 14 MCP tools, existing flags/exit codes/record compatibility; no new runtime dependency; Phase 1 docs update QUICKSTART/INTEGRATIONS/protocol/AGENT-ONBOARDING/.env.example/skills as needed for recall event, outbound recall, new envs, new flags, `append_of`/`delivery_intent`/`recalled` bucket, `onboard` optional path and residual steps; permission JSONs unchanged unless live verification proves a needed scope (requires Gate 1 contract revision); no docs guard weakening; Phase 1 atomic release prep bumps to `1.1.0` (package.json, package-lock, MCP_SERVER_VERSION, version tests, CHANGELOG, `docs/releases/v1.1.0.md` excluded from tarball, docs version tokens); SDK floor raised only if verified needed with feature detection otherwise; full verification both TZ, guards, pack dry-run, evidence updated; live-tenant checklist recorded as owner-assisted pending items where not automatable; no PR self-merge, no Gate self-approval, no tag/publish by worker.

## 2. Acceptance Criteria matrix

| AC | Requirement | Pass condition (Phase 1 test/evidence) | Negative invariant |
| --- | --- | --- | --- |
| AC-01 | REQ-V11-001 | Bridge registers `im.message.recalled_v1`; valid event transitions/annotates; no webhook/forward/content fetch | NI-1, NI-4 |
| AC-02 | REQ-V11-001 | No inbox/local-hitl-disabled no-op; unknown/mismatch/malformed ignored with sanitized log/no write/no crash | NI-1, NI-4 |
| AC-03 | REQ-V11-002 | Transition table verified for received, in_flight annotate/owned, dispatched, acked, dead_letter, recalled repeat | NI-1 |
| AC-04 | REQ-V11-002 | Recalled excluded from claim/peek/requeue/tick/enrichment/sweep; `enqueue` never resurrects; `reclaimExpiredLease` maps to recalled | NI-1 |
| AC-05 | REQ-V11-002 | Pre-forward recall aborts claimed batch without webhook; recalled→recalled, others released; `markDispatched` throws `INBOX_RECALLED` | NI-1, NI-3 |
| AC-06 | REQ-V11-002 | ACK envelope `recalled` bucket terminal not acked; status counts recalled; GC retention preserved | NI-1, NI-4 |
| AC-07 | REQ-V11-002 | CAS conflict bounded retry; repeated event/annotation bounded ≤1 annotation revision; legacy records readable | NI-1, NI-4 |
| AC-08 | REQ-V11-004 | `recallOutboundMessage` success/rejection/throw/missing API contract; single `im.message.delete`; no update | NI-1, NI-5 |
| AC-09 | REQ-V11-004 | `agent-lark-ui recall` flags/help/json/exit 0/1/2; no HitlRequestStore mutation; no secret echo | NI-4, NI-5 |
| AC-10 | REQ-V11-005 | Pending merge/batch identity/order/idempotency baseline unchanged (existing tests) | NI-3, NI-4 |
| AC-11 | REQ-V11-005 | `append_of` eligibility/latest selection/tie-break/persistence/payload/adapter/preview cases and null boundaries | NI-3 |
| AC-12 | REQ-V11-005 | Requeue preserve/clear rules; `AGENT_LARK_INBOUND_APPEND_MERGE=false` disables only append_of | NI-3, NI-4 |
| AC-13 | REQ-V11-005 | No subscription/code path for `im.message.updated_v1` or inbound edit event | NI-5 |
| AC-14 | REQ-V11-006 | Four-field shape; legacy/default/unknown normalization to queue; existing fields intact | NI-4 |
| AC-15 | REQ-V11-006 | Classification matrix: mention, related id, `/steer`, `!steer`, `/stop` end/whitespace, non-matches, control chars, case, purity | NI-4 |
| AC-16 | REQ-V11-007 | Steer Early Flush bypasses coalesce; queue coalesces; env false disables; config/status sanitized | NI-4 |
| AC-17 | REQ-V11-007 | Single-flight, enrichment awaited, open window untouched, no preemption of in-flight batch | NI-3, NI-4 |
| AC-18 | REQ-V11-008 | Rank 0/1/2/3 and tie ordering; peek matches claim; all-or-nothing rollback; batchByRoot on/off; no split/re-key | NI-3 |
| AC-19 | REQ-V11-008 | Payload top-level `delivery_intent`/`context_hint` first-record semantics and deterministic `messages[]` order/Idempotency-Key unchanged | NI-3, NI-4 |
| AC-20 | REQ-V11-009 | New flags parse; conflicts (`--dry-run`, lifecycle/no-send, lease/no-reaction without id) exit 2 before any fs/network | NI-2, NI-4 |
| AC-21 | REQ-V11-009 | Preflight failure matrix (not configured/unknown/recalled/received/in_flight lease missing/mismatch/expired) exit 2, zero send/store/inbox writes | NI-1, NI-2 |
| AC-22 | REQ-V11-009 | Success ordering send→persist/readback→ACK→reaction; dispatched and in_flight-with-lease; result `ack`/`reaction` shapes; idempotent acked/dead_letter | NI-2 |
| AC-23 | REQ-V11-009 | Send/persist/orphan failure: no ACK/reaction, existing failure envelope + skipped `ack` reason | NI-2 |
| AC-24 | REQ-V11-009 | Dry-run rejected; feed suppressed/coalesced no ACK/reaction, `ack` skipped `feed_suppressed`; flag omitted outputs byte-identical | NI-2, NI-4 |
| AC-25 | REQ-V11-009 | Post-send ACK failure/race: card stays delivered exit 0, `ack.ok=false` + `INBOUND_ACK_FAILED` warning, no duplicate send/recall | NI-2 |
| AC-26 | REQ-V11-010 | MCP schema closed additive only; invalid combos rejected; preflight no send; live success/failure shapes; sanitization; 14 tools | NI-2, NI-4 |
| AC-27 | REQ-V11-012 | Reply `--lease-id` validation and behavior standalone/auto-ack; dispatched auto-ack preserved | NI-2, NI-4 |
| AC-28 | REQ-V11-011/012 | Reply in_flight bounded wait transitions→acked, timeout→structured warning + exit 0; explicit lease immediate; injectable timing tests | NI-2 |
| AC-29 | REQ-V11-013 | Research matrix cites verified SDK evidence; direct answer includes partial-yes + hard limits; no one-click claim | NI-5 |
| AC-30 | REQ-V11-013 | `onboard --dry-run` no network/credentials/writes; JSON includes addons/env_file/manual_steps/env_file_exists; no secret | NI-5 |
| AC-31 | REQ-V11-013 | Live addons exact profile manifests; `registerApp` feature detection; appId/createOnly; QR TTY/url-only/json rules; env exists preflight; 0600 atomic env write; FEISHU_DOMAIN brand rule | NI-4, NI-5 |
| AC-32 | REQ-V11-013 | Secret never in stdout/stderr/JSON/logs; error code/exit mapping; residual manual checklist always printed/JSON; no browser auto-open | NI-5 |
| AC-33 | REQ-V11-004/013/014 | Docs/permissions/events/records/protocol/skills updated in Phase 1; docs-onboarding/link/version/leaks guards green; permission JSON unchanged unless contract revision | NI-4, NI-5 |
| AC-34 | REQ-V11-014 | Frozen surfaces: 7 bins, 14 MCP tools, existing flags/exit codes/record compatibility; S1/S3/`--reply-to` fields/commands absent; no new runtime dependency | NI-4, NI-5 |
| AC-35 | REQ-V11-014 | Phase 1 release prep atomic version `1.1.0` + tarball excludes specs/releases + full tests dual TZ/guards/pack + evidence matrix/contract hash | NI-4 |

## 3. Closed Write Scope

### Phase 0 (this PR) — allowed (7 files, docs only)

```text
specs/features/v110-inbound-controls-and-onboarding/00-context.md
specs/features/v110-inbound-controls-and-onboarding/01-decisions.md
specs/features/v110-inbound-controls-and-onboarding/02-design.md
specs/features/v110-inbound-controls-and-onboarding/03-tasks.md
specs/features/v110-inbound-controls-and-onboarding/04-contract.md
specs/features/v110-inbound-controls-and-onboarding/05-evidence.md
specs/features/v110-inbound-controls-and-onboarding/06-verify-tree.md
```

### Phase 1 (only after Gate 1) — closed allowed paths

Implementation:
- `src/context-hint.mjs`, `src/inbound-inbox.mjs`, `src/inbox-consumer.mjs`, `src/inbound-ack.mjs` (new), `src/bridge.mjs`, `src/config.mjs`, `src/recall.mjs` (new), `src/decision-send.mjs`, `src/reply.mjs`, `src/mcp-server.mjs`, `src/channels/feishu.mjs` (only pass-through of ack/reaction result; no schema change), `src/cli.mjs`, `src/cli-onboard.mjs` (new), `src/qr.mjs` (new), `src/index.mjs`, `src/adapters/orca-inbound.mjs`, `src/cli-init.mjs` (only export existing env writer without behavior change).
- `test/*.test.mjs` (existing plus new `inbound-ack`, `inbound-recall`, `inbound-append`, `inbound-priority`, `bridge-recall`, `send-ack`, `recall-cli`, `onboard`, `qr` tests; `test/user-docs-onboarding-guard.test.mjs` if present).
- Docs: `.env.example`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`, `skills/agent-lark-ui/SKILL.md` (and its references only if required by existing drift/guard tests), `README.md` only for version/token updates required by existing guards, `CHANGELOG.md`, `docs/releases/v1.1.0.md` (new).
- Release metadata: `package.json`, `package-lock.json`, `scripts/user-docs-onboarding-guard.mjs` (only to update expected tokens for new docs; never weaken rules), `scripts/tarball-hygiene-guard.mjs` only if the release-notes exclusion needs a matching check.
- Evidence: `specs/features/v110-inbound-controls-and-onboarding/05-evidence.md` (and `04-contract.md` only if a Gate-1-approved contract revision occurs).

Explicitly forbidden in Phase 1 without a new Gate 1 contract revision: `docs/permissions/*.json`, dependency changes beyond the verified SDK floor, new bins, new MCP tools, new runtime dependencies, S1/S3/`--reply-to`/edit-event implementation, `docs/releases/v1.0.0.md`, `.github/` changes.

## 4. Verification Plan

Phase 0 (this PR):
- `git diff origin/main --name-only` shows only the 7 capsule files.
- Full `npm test` with `TZ=UTC` and `TZ=Asia/Shanghai` (baseline unchanged).
- `npm run check:leaks`, `check:docs-onboarding`, `check:version`, `check:tarball`, `check:links`, `npm pack --dry-run --json` (baseline, no capsule files packed).
- `git diff --check`; banned-literal scan of capsule; links resolve.
- LoopX flow/doctor check: record the exact available command and output; if this checkout lacks a `pre-review` subcommand, record `PRE_REVIEW_UNAVAILABLE` honestly rather than claiming PASS, and rely on independent Codex adversarial review rounds until APPROVE (P0=P1=P2=0) plus CI/external bot checks.

Phase 1 (after Gate 1): per-task TDD tests in `03-tasks.md`, full dual-TZ suite, all guards, pack dry-run, contract hash refresh, independent review rounds and CI/bot clear, live-tenant checklist items explicitly marked owner-assisted/pending.

## 5. Gate 1 Decision Checkpoints (human owner only; worker must not self-approve)

| ID | Decision for owner | Options / default recommendation | Impact if changed |
| --- | --- | --- | --- |
| **D1** | Approve this Phase 0 capsule as the binding v1.1.0 contract and authorize Phase 1 implementation (Wave 3.6 INB-001/002/003 + S2 + Layer ② + onboarding) | Approve as written / request changes / reject. **Recommended:** approve as written with D2/D3/D4 defaults. | Any contract edit after approval requires re-pinning SHA-256 in `05-evidence.md` and a new review pass. |
| **D2** | Onboarding `agent-lark-ui onboard` implementation in v1.1.0 vs research-only deferral | Implement in v1.1.0 / research-only defer. **Recommended:** implement in v1.1.0 (bounded by addons limits, residual checklist explicit). | Research-only removes `src/cli-onboard.mjs`, `src/qr.mjs`, REQ-V11-013 implementation ACs (AC-30..32) from Phase 1; research conclusion and docs stay. |
| **D3** | Include the unified `in_flight` ACK race fix (`src/inbound-ack.mjs`, reply `--lease-id`, bounded wait, structured warnings) in v1.1.0 | Include / defer to post-v1.1. **Recommended:** include (Layer ② correctness). | Deferral removes REQ-V11-012 and reply auto-ack ACs (AC-27/28 reply parts); send CLI/MCP still preflight fail-closed; v1.0.0 reply auto-ack race documented as known limitation. |
| **D4** | Confirm `--reply-to` thread mounting is deferred from v1.1.0 | Defer / pull into v1.1.0 with contract revision. **Recommended:** defer (feasible but changes transport/store/readback/supersede/feed/callback surface and needs live verification). | Pulling in requires a contract revision with explicit requirements, ACs, MCP fields, and live-tenant thread callback verification before Phase 1 starts. |

Gate 1 approval must be recorded by the owner outside this PR; the worker will not mark Gate 1 approved, merge the PR, tag, publish, or write LoopX state.
