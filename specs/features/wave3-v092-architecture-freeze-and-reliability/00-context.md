# 00 — Context & Problem Framing

- **Feature**: `wave3-v092-architecture-freeze-and-reliability`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `638b53c3cbf0360df6f9393f88849d54a730f69f` (`origin/main`, post-PR #33, `v0.9.1`)
- **Spec branch**: `JustinIanAI/feat-wave3-item58-phase0`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 approval pending)
- **Date**: 2026-12-21
- **Revision**: Round 3 — Round 1 review closure (Pull/Ack lease-fenced completion, credential-optional config, GC/claim/table/profile/HITL/docs consistency)
- **Direction**: Wave 3 — `v0.9.2` architecture freeze + `UX-007` Card 2.0 native adaptive
  closure + seven evidenced defect closures. Split into **Slice 1** (Block A: P0
  reliability hotfixes, Bugs 2, 3, 4, 6, 7, and the corrected idempotency closure for
  Bug 1 via a durable consumer Pull/Ack drain paired with the existing Webhook doorbell)
  and **Slice 2** (Block B: inbound contract freeze, L4 unification, Bug 5 `UX-007` five
  items, and MCP alignment). `package.json#version` stays `0.9.1`; dependencies stay
  frozen to `@larksuiteoapi/node-sdk` only.

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code, test, script, documentation, packaging, or version changes
> outside the six files under
> `specs/features/wave3-v092-architecture-freeze-and-reliability/`. It does not
> bump the package version (stays `0.9.1`), does not change `dependencies`, does
> not register or mutate LoopX goals, does not touch the global registry file,
> does not modify prior Wave 1/Wave 2 capsules or archives, and does not
> self-approve Gate 1 or Gate 2. Exactly six files are added by Phase 0.

## 1. Why this feature exists

`agent-lark-ui` `v0.9.1` ships Durable Inbound Delivery, the eight-template
compositional UI runtime, a Card 2.0 renderer, a durable `agent_hitl_v1` request
store, the WebSocket bridge with per-chat coalescing and ACK-timeout retry, and
an 11-tool MCP stdio server. Field evidence and repository tests show two
unfinished surfaces that now need a deterministic contract before `v0.9.2`:

1. **P0 reliability and security defects remain in the inbound bridge, inbox,
   and HITL store.** The earlier draft proposal to rotate the gateway
   `Idempotency-Key` or `batch_id` on un-ACK retry is **removed and forbidden**:
   when the downstream missed only the ACK (not the execution), a gateway-layer
   blind retry with a new key would wake and execute the same business command
   (for example an approval or merge) twice. The Webhook must remain a
   lightweight asynchronous doorbell (Doorbell) with the existing `v0.9.1`
   identity policy unchanged; true loss prevention comes from **Doorbell +
   consumer-side Pull/Ack drain** closed on top of `v0.9.1`'s
   `src/inbound-inbox.mjs` CAS state machine. In addition, sweep timestamps are
   sent in the wrong unit, raw `AxiosError` objects reach logs, inbox mode lacks
   structured dispatch/dead-letter logs and revision-file pruning, the webhook
   adapter still reports a stale hard-coded version, and a concurrent
   same-subject store race can invalidate the legitimate highest-generation
   decision.
2. **The Card 2.0 adaptive and contract surfaces are asymmetric.** Tables
   degrade to `kv_cards` too eagerly and do not allocate native column widths
   or automatic row heights; wide-screen cards still emit legacy
   `wide_screen_mode`; `metric_row` still uses `width: "auto"` with
   `flex_mode: "flow"`; long replies split at 8,000 characters instead of
   folding blocks toward the 28,672-byte card limit; images omit native
   `scale_type`; inbound context hints and topic-level batching are undefined;
   L4 composition/guard/budget applies to `pr-review`, `external-template`, and
   partially to other templates rather than all eight built-ins plus raw
   `blocks[]`; and MCP `send_decision_card` has no opt-in feed-dedup or
   subtraction-default parity.

### 1.1 Grounded evidence map (read from `origin/main` at `638b53c`)

Every row is a repository fact read before contract authoring; the normative
change for each is in `02-design.md` and `04-contract.md`.

| Bug / surface | Current evidence (path:line or test ID) | Observed behavior |
| --- | --- | --- |
| Bug 1 / P0 idempotency | `src/bridge.mjs:344-397`, `src/bridge.mjs:356`, `src/bridge.mjs:361`; `src/inbound-inbox.mjs:429-480,529-546,555-588,923-967` (`ackInboundMessages` exported); `src/reply.mjs:1761-1788,1891-1903` (existing `--ack-message-id` and reply auto-ACK); `test/bridge.test.mjs:1421-1472` | Gateway sends `idempotencyKey: batchId ? \`inbound:${batchId}\` : undefined`; transport retries inside one call reuse the key. Un-ACK retry must NOT be solved by changing the key at the gateway (risk of double execution when only the ACK was lost). `v0.9.1` already has durable immutable inbox revisions, CAS claim leases, and `ackInboundMessages`, but claim sets `in_flight` with a per-member random `lease_id` (`:461-473`), `ack()` only accepts `dispatched` (`:590-601`), `ackInboundMessages` buckets `received`/`in_flight` as `received` with `ok:true` (`:954-956`), and only the bridge calls `markDispatched`/`reclaimExpiredLease`. Slice 1 therefore adds consumer-side lease-fenced completion (`ackClaimed`, shared per-batch claim lease, all-or-nothing claim), expiry recovery, CLI `inbox pull|ack`, and MCP pull/claim/ack tools. |
| Bug 2 / P0 | `src/bridge.mjs:796-899` (startTime around `829-830`, list params around `843-852`); `test/bridge-inbox.test.mjs:137`, `test/bridge-inbox.test.mjs:477` | `runInboundSweep` computes `startTime` in epoch milliseconds (`nowValue - bootstrapMs`) and passes it directly as `params.start_time` to `client.im.message.list`, while the API requires 10-digit Unix seconds; sweep cursors (`watermarks/<sha256(chat_id)>.json`) correctly store milliseconds. |
| Bug 3 / P0 security | `src/bridge.mjs:854-858,871-876,1059-1061,1090-1092` (plus other bridge log sites around `618,706,726,779,1003,1126`); `src/bridge-cli.mjs:127,139,148,151`; `src/logger.mjs` `safeJson`; `src/adapters/webhook.mjs` fetch error formatting | Log calls pass raw `{ error }` objects. An Axios-style error carries enumerable `config.headers.Authorization` and response/request metadata; `logger.mjs` `safeJson` is not a whitelist and does not strip headers/credentials from arbitrary error objects. |
| Bug 4 / P1 | `src/bridge.mjs:344-397`; `src/inbound-inbox.mjs:43-44`, `src/inbound-inbox.mjs:249-310`, `src/inbound-inbox.mjs:813-845`; `test/inbound-inbox.test.mjs:524-546` | Inbox mode has no structured `dispatch` or `dead_letter` event logs; every state transition publishes a new immutable `i-<sha256(message_id)>.rNNNNNN.json`. `gc` only removes orphan `.tmp-*` older than `ORPHAN_TMP_MAX_AGE_MS = 600_000` and whole record groups after retention/dead-letter retention; there is no per-record revision retention bound (field sample: 20 messages produced 322 revision files / ~1.3 MB). |
| Bug 5 / P1 `UX-007` | `src/table-card.mjs:36,57,70-76,419-430,788-806,865-905,1046`; `src/blocks.mjs:711-759,1475-1492`; `src/reply.mjs:46,1246-1320,1320-1430`; `src/hitl-card.mjs:57-84,636`; `src/image-send.mjs:283-311`; `test/table-card.test.mjs:380-430`; `test/blocks-new-types.test.mjs:57-120`; `test/reply-card2.test.mjs:73,706-830`; `test/image-send.test.mjs:181,254` | Table `row_height` is `low|medium|high` default `low`; `columns[].width` is accepted only as an explicit string; auto mode degrades to `kv_cards` on any newline or any cell wider than `native_table_max_cell_visual_width = 32`; `metric_row` emits `width: "auto"` / `flex_mode: "flow"`; reply card config is `{ wide_screen_mode: true, update_multi: true }` and text splits at `MAX_MESSAGE_CHARS = 8000`; `buildImageElement` emits `mode: "fit_horizontal"` without `scale_type`; `image-send` emits `{ wide_screen_mode: true }`. |
| Bug 6 / P2 | `src/hitl-store.mjs:1403-1455`, `src/hitl-store.mjs:1606-1825`; `test/hitl-store-v2.test.mjs:1113-1150` (`S1-T5.1 barrier: same-subject sends converge to one pending max generation`, assertion at `test/hitl-store-v2.test.mjs:1142`) | Disk `registerAndSupersede` allocates a subject generation, then binds it to the record in a later revision. `#invalidateOlderGenerations` treats an unbound (`subject_generation: null`) pending record as generation 0 and can invalidate a concurrent candidate before that candidate writes its higher binding. The binder then re-reads the invalidated record, writes the binding while preserving `status: "invalidated"`, computes bound-only `Gmax`, and invalidates the lower generation; both records end invalidated and no pending record remains (`pending.length === 0`). Crash-free convergence, the allocation-to-bind crash-window liveness assumption, and the bind `processing` branch are frozen in ADR-W3-007. |
| Bug 7 / P2 | `src/adapters/webhook.mjs:406`; `test/webhook.test.mjs:162` | Outbound webhook requests send hard-coded `'user-agent': 'agent-lark-ui/0.2.0'`, while `package.json#version` is `0.9.1`. |
| Inbound contract freeze | `src/adapters/webhook.mjs:72-100` (`buildIncomingMessagePayload`); `src/bridge.mjs:93-135` (`buildBatchPayload`); `src/messages.mjs:192-198` (`hasBotMention`); `src/hitl-store.mjs:624,642` (`get`/`list`); `src/inbound-inbox.mjs:429-480` (`claimBatch`), `src/inbound-inbox.mjs:555-588` (`requeueUnacked`), `src/inbound-inbox.mjs:774-795` (`sweepCursor`) | Payload has no `context_hint`; no deterministic mention/thread/related-request contract; batching is keyed only by `chat_id` with no `(chat_id, root_id)` topic option. |
| Consumer Pull/Ack interfaces | `bin/agent-lark-ui.mjs`; `src/cli.mjs:22-64,84-100`; `src/mcp-server.mjs:388-472,2070-2084,2157-2166`; `src/inbound-inbox.mjs` public method table (no pure pending-preview export) | Unified CLI has `init/doctor/setup/send/reply/bridge/mcp` only and no `inbox` command; MCP registers 11 tools and no inbox peek/claim/ack tools; the inbox module exposes `claimBatch`, `ack`, `recordFor`, `listByChat`, `ackInboundMessages` but no first-class consumer queue view for local drain. |
| L4 unification | `src/templates/index.mjs:284-370,377-443,445-585`; `src/templates/*.mjs` `buildCard`; `src/blocks.mjs:1106-1215`; `src/ui-composer.mjs:529-620,706-820`; `src/im-capability.mjs:213-271` | Only `pr-review` uses `composeDecisionSurface`/adapter and guarded render; `external-template` uses guarded render and emits `warnings`; the other seven built-in templates call plain `renderBlocksToElements(blocks)` in their own `buildCard` and omit `warnings` from compile results. `ui-composer` core is shaped around `pr-review` prepared evidence. Profile limits/allowed block allowlist are not uniformly enforced through all render paths. |
| MCP alignment | `src/mcp-server.mjs:126,138-214,388-465,1052-1580`; `src/channels/feishu.mjs:232-270`; `src/feed-dedup.mjs:90-150,540-610`; `src/decision-send.mjs:218-224,2888-2925`; `test/mcp-server.test.mjs:1097-1150,1523-1551`; `test/mcp-external-template.test.mjs:617,620-635`; `test/mcp-wait-for-decision.test.mjs:546,548-560`; `test/cli-config-precedence.test.mjs:479,1719-1729` | `SEND_DECISION_CARD_SCHEMA` properties are exactly `allowed_approvers`, `chat_id`, `composer_adapter_name`, `dry_run`, `input`, `layout_hint`, `request`, `store_path`, `template`; `send_decision_card` has no feed-dedup option; CLI supports opt-in feed-dedup with `FEED_SUPPRESSED` / `FEED_COALESCED` warnings; templates and protocol default `allow_input` to `false` (`src/hitl-protocol.mjs:714`); default/recommended options use `style: "primary"` (e.g., `DEFAULT_EXECUTION_BLOCKED_OPTIONS`, `DEFAULT_TECH_DECISION_OPTIONS`). Tool-count/schema assertions also live in `test/mcp-external-template.test.mjs`, `test/mcp-wait-for-decision.test.mjs`, and `test/cli-config-precedence.test.mjs` (closed Slice 1/2 scope). |

## 2. What Wave 3 delivers

### 2.1 Architectural correction (frozen)

- **Gateway layer is a Doorbell only.** `src/bridge.mjs` Webhook delivery MUST
  keep the existing `v0.9.1` `Idempotency-Key` policy (`inbound:<batchId>` from
  the current batch membership, unchanged transport retry reuse, unchanged
  requeue/partial-ACK derivation). **Any gateway-layer key rotation / attempt
  suffix / `batch_id` rotation for un-ACK retry is deleted and forbidden.**
- **Consumer-side Pull/Ack is brought forward from the v1.2.0+ roadmap into
  Wave 3 Slice 1** as a 100% additive peer of the existing
  `src/inbound-inbox.mjs` CAS state machine:
  - CLI under the unified `agent-lark-ui` entrypoint:
    `agent-lark-ui inbox pull` (filter by `--chat-id`, modes `--peek`
    read-only zero-side-effect and `--claim` CAS whole-group lease claim,
    `--json` machine-readable, `--limit` mode-dependent: peek default 50
    range 1..500, claim default 1 range 1..50) and
    `agent-lark-ui inbox ack --message-id <id> [--message-id <id>]...
    [--lease-id <lease_id>]` (single and batch idempotent ACK by
    `message_id`; claimed `in_flight` records require the matching unexpired
    shared claim lease and complete via the lease-fenced `ackClaimed`
    transition `in_flight → acked`).
  - MCP tools in `src/mcp-server.mjs`:
    `peek_inbound_inbox` (pure read-only unacked preview with `enrichment*`/
    `claimable` fields, `chat_id` filter, `limit`), `claim_inbound_batch`
    (whole-group shared-lease CAS claim via `inbound-inbox.mjs`),
    `ack_inbound_messages` (idempotent ACK by `message_id[]` plus optional
    `lease_id` for claimed records).
  - Config resolution for CLI/MCP uses credential-optional
    `loadConfig({ requireWebhook:false, requireCredentials:false })` so a
    credential-free local environment reaches `INBOX_NOT_CONFIGURED`
    deterministically.
  - Closure target: an agent can self-drain locally before the end of every
    turn in `< 50ms` on the local filesystem. Even if the Webhook doorbell
    drops a notification during a busy period, consumption closes with zero
    duplicate execution and zero lost messages: claim → execute → lease-fenced
    ACK; `ackInboundMessages` returns `ok:false` for `received` or
    unleaseable/expired/mismatched `in_flight` instead of falsely reporting
    success; `claimInboundQueue` recovers expired leases/enrichment before
    claiming; `claimBatch` orders members deterministically by `(received_at,
    message_id)`, shares one lease per group, rolls back already-published
    members in reverse order on member CAS loss, never reselects a subset or
    retries selection, and never returns a partial group; a rollback CAS loss
    leaves that member `in_flight` for lease-expiry recovery.

### 2.2 Slice 1 — P0 Reliability Hotfix, Pull/Ack closure, and Bug Closure (Block A)

- **Bug 1 (corrected)**: no gateway idempotency-key or batch-id rotation; keep
  the existing `v0.9.1` doorbell identity policy untouched. Add shared
  `src/inbox-consumer.mjs` + CLI `inbox pull/ack` + MCP
  `peek_inbound_inbox` / `claim_inbound_batch` / `ack_inbound_messages`.
  Pull peek is strictly read-only (no directory creation, lease mutation, or
  state change) and exposes enrichment state/`claimable`. Claim uses
  exists-only CAS with one shared lease per group, deterministic
  `(received_at, message_id)` member order, lease-fenced all-or-nothing
  rollback without subset reselection or selection retry, and rollback-loss
  lease-expiry recovery; `ackClaimed` completes `in_flight → acked` under a
  matching unexpired lease; ACK by `message_id` is naturally idempotent
  (`acked` → `already_acked`, `dispatched` → `acked`, unknown/dead-letter
  reported in buckets, `received`/unleaseable/expired/mismatched `in_flight`
  yield `ok:false` with no state corruption). This closes Bug 1's
  drop/duplicate risk through the Doorbell + Pull/Ack drain double track.
- **Bug 2**: `runInboundSweep` converts `start_time` to
  `Math.floor(startTimeMs / 1000)` (10-digit Unix seconds); sweep cursors stay
  in milliseconds.
- **Bug 3**: new `src/error-redact.mjs` whitelist sanitizer
  `{ name, message, status, code, feishu_code }` with secret scrubbing; every
  bridge/bridge-cli/webhook/logger error log path uses it and `logger.safeJson`
  never serializes raw `Error` own properties, `config.headers.Authorization`,
  headers, tokens, or `app_secret`.
- **Bug 4**: structured, sanitized inbox logs for dispatch attempts and
  dead-letter transitions; safe per-record revision GC retaining the newest
  `DEFAULT_MAX_REVISIONS_PER_RECORD = 2` revisions, pre-validating every
  revision file in a group and skipping corrupt groups, deferring records with
  an unexpired delivery lease, tolerating concurrent-prune `ENOENT` in reads
  and transitions, and preserving CAS atomicity and monotonic revisions.
- **Bug 6**: `HitlRequestStore` concurrent same-subject `registerAndSupersede`
  invariant: crash-free convergence to one pending/processing winner at the
  maximum allocated generation; no unbound candidate may be permanently
  invalidated before its binding, a binding revision never resurrects a
  non-invalidation terminal state, and a `processing` bind preserves its
  status/processing payload; the documented allocation-to-bind crash-window
  liveness assumption allows an orphan pending candidate to remain safely
  rather than being overwritten.
- **Bug 7**: `src/adapters/webhook.mjs` reads the User-Agent version
  dynamically from `package.json` via `src/cli-meta.mjs` (`agent-lark-ui/<version>`);
  no hard-coded version literal remains.
- **Rollout priority (locked)**: after Slice 1 merges, perform a priority hot
  upgrade of the online resident bridge service (managed by the host system
  service manager; operational service identifiers/commands are intentionally
  not recorded in this repository to satisfy the leak gate) to stop the
  bleeding, then proceed with Slice 2.

### 2.3 Slice 2 — `v0.9.2` Architecture Freeze, `UX-007`, and MCP Alignment (Block B)

- **Inbound contract freeze**:
  - Deterministic `context_hint`:
    `{ has_explicit_mention, thread_root_id, related_request_id }` derived
    locally from `message` and optional `HitlRequestStore` without network or
    model calls; additive top-level `context_hint` on the legacy single-message
    webhook payload and ALWAYS top-level on non-empty inbox batch payloads
    (legacy-record derivation included); inbox records ALWAYS persist normalized
    hints; direct `buildIncomingMessagePayload` without the `contextHint`
    argument remains byte-identical.
  - Optional `(chat_id, root_id)` topic batching behind
    `AGENT_LARK_INBOUND_BATCH_BY_ROOT` (boolean, default `false`); default
    behavior, batch ids, and existing gateway key policy unchanged; non-empty
    `root_id` groups isolated per topic, empty `root_id` stays chat-level and
    never mixes with topics; existing non-null `batch_id` groups claimed first;
    deterministic topic batch id; `dispatchChat` drains remaining groups;
    `requeueUnacked` and consumer Pull/Claim grouping re-derive per topic;
    watermark and ACK stay per-chat.
- **L4 unified render pipeline**:
  - Classify/validate/compose (`ui-composer` deterministic core + adapter seam),
    enforce `im-capability` profile limits and allowlist, render guarded
    (`renderBlocksToElementsGuarded`), and apply `card-budget` for **all eight
    built-in templates, the external declarative template path, and raw
    `blocks[]`**.
  - `warnings[]` propagate to every successful compile result when present;
    adapter fallback / folded blocks / budget degradation are reported through
    the same warning shapes; never-block fallback returns a valid Card 2.0
    envelope with `L4_PIPELINE_FALLBACK` on renderer/budget failure.
- **`UX-007` five Card 2.0 native adaptive upgrades** (Bug 5):
  1. Table adaptive layout: per-column `maxVisualWidth` weighted percentage
     `columns[].width` in `[1%, 100%]`, explicit `width` respected; default
     `row_height: "auto"` + `row_max_height: "120px"`; `kv_cards` only for
     genuinely unreadable cells (single cell visual width beyond profile
     `native_table_max_cell_visual_width` default 120, fenced code block, line
     count beyond profile `native_table_max_cell_lines` default 4, or >5
     columns via the existing `wide_fallback` path); profile defaults replace
     legacy width 32 and both table-card and card-budget use the same profile
     predicate.
  2. Card config `width_mode: "fill"` replacing legacy `wide_screen_mode` in
     `reply.mjs`, `hitl-card.mjs`, `image-send.mjs`, `table-card.mjs`,
     `blocks.mjs` default guarded config, all eight built-in template card
     configs, and both `external-template.mjs` config sites.
  3. `metric_row` uses `column_set` `flex_mode: "bisect"` for 2 items /
     `"trisect"` for 3–4 items and child columns `{ width: "weighted", weight: 1 }`.
  4. Long replies fold long fenced code blocks / appendix sections into
     collapsed `collapsible_panel` elements first, then split cards only when
     the serialized card approaches the 28,672-byte `profile.card_byte_limit`
     instead of splitting at 8,000 characters by default; both
     `buildReplyPayloads` and `deliverReply` default `maxChars` to `undefined`
     (text format resolves its own 8,000 cap; explicit `maxChars` still caps).
  5. `buildImageElement` emits native `scale_type: "fit_horizontal"` by
     default; `image-send.mjs` and `hitl-card.mjs` image cards inherit it.
- **MCP alignment**:
  - Add exactly one optional `send_decision_card` schema property
    `feed_dedup` (opt-in store path + optional key/policy) wired through
    `channels/feishu.mjs` to `sendDecisionRequest` feed-dedup; default calls
    write nothing and keep the existing response shape; suppression/coalescing
    returns `FEED_SUPPRESSED` / `FEED_COALESCED` warning envelopes without
    `message_id` or HITL store persistence.
  - Subtraction-default parity: `allow_input: false` default and recommended
    primary-option highlight are identical across MCP template, raw request,
    protocol, and CLI paths; no new default input controls.
  - MCP tool count is 14 after Slice 1's three inbox consumer tools
    (`peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages`) are
    added to the existing 11; Slice 2 adds no further tools (the `feed_dedup`
    property is additive on `send_decision_card`).

## 3. Locked constraints

- **Phase 0 writes exactly six files** under
  `specs/features/wave3-v092-architecture-freeze-and-reliability/`:
  `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md`, `05-evidence.md`.
- **No Phase 0 edits** to `src/`, `bin/`, `test/`, `scripts/`, `docs/`,
  `README.md`, `skills/`, `package.json`, `package-lock.json`, `.env.example`,
  `specs/features/cli-onboarding-and-local-hitl/`,
  `specs/features/onboarding-docs-and-packaging/`, or `specs/archive/`.
  (Slice 1/2 implementation PRs explicitly include the relevant user docs and
  SKILL.md updates in their closed allowed scopes to prevent stale MCP tool
  counts or feed-dedup claims. `skills/agent-lark-ui/SKILL.md` edits MUST
  rewrite within existing lines and keep its trimmed line count within `35..50`
  so `test/skill-drift.test.mjs:18-19` stays green; that test file is not in any
  allowed write scope.)
- **Version frozen at `0.9.1`** in Phase 0 and both implementation slices;
  the version bump belongs to release preparation.
- **Zero new runtime dependencies**: `dependencies` remains exactly
  `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`; no parser or UI libraries added.
- **No secrets, real identifiers, personal filesystem paths, or restricted
  markers** anywhere in the capsule, commits, or PR body;
  `scripts/check-leaks.mjs` and the restricted-vocabulary scan must report
  zero findings. This is why operational service-manager identifiers are
  described generically rather than by literal name in the capsule.
- **No gateway-layer idempotency-key/batch-id rotation or blind retry** in any
  slice; consumer Pull/Ack is additive and must not weaken existing CAS.
- **No changes outside the worktree** — main checkout, other workspaces, and
  the global LoopX registry file are read-only; the registry file's SHA-256
  must stay unchanged from the baseline recorded in `05-evidence.md`.
- **PR is Ready (non-draft) and must not be merged** by the worker.

## 4. Out of scope

- Any code, test, doc, script, packaging, or version change in Phase 0.
- npm publishing, release preparation, or version bump (`0.9.1` stays).
- New runtime dependencies or replacing the hand-written JSON-Schema validation,
  MCP stdio loop, or card renderer with third-party libraries.
- Gateway-layer `Idempotency-Key` rotation/attempt-suffix/batch-id rotation (explicitly forbidden).
- Changing callback security gates (allowlist, protocol, `subject_revision`,
  state checks, dedupe, processing lease, card-level allowlist), changing the
  eight template input schemas beyond additive warnings/rendering behavior, or
  changing `send_decision_card` semantics when `feed_dedup` is absent.
- Any network/LLM-based extraction for `context_hint`; any automatic topic
  batching when `AGENT_LARK_INBOUND_BATCH_BY_ROOT` is unset/false.
- Adding MCP tools beyond the three Pull/Ack consumer tools in Slice 1
  (tool count 11 → 14, then fixed for Slice 2 and any release).
- Merging any PR, touching running online services from this repo work, or
  mutating LoopX goals/registry.

## 5. Slice dependency order

| Order | Slice | Depends on | Primary deliverable |
| --- | --- | --- | --- |
| 0 | Phase 0 capsule (this PR) | `origin/main` `638b53c` | Six frozen spec documents under `specs/features/wave3-v092-architecture-freeze-and-reliability/`, Ready PR not merged |
| 1 | Slice 1 — P0 reliability hotfix, Gateway Doorbell + Consumer Pull/Ack closure, Bugs 1/2/3/4/6/7 | Phase 0 Gate 1 approval | Reliability/security fixes, Pull/Ack CLI + MCP tools, tests in `src/`/`bin/`/`test/`, docs sync, evidence update; **priority hot upgrade after merge before Slice 2** |
| 2 | Slice 2 — architecture freeze, inbound contract, L4 unification, `UX-007` (Bug 5), MCP alignment | Slice 1 merged (uses `sanitizeError`, consumer pull grouping integration) | Contract freeze behavior, adaptive Card 2.0 defaults, unified L4 pipeline, MCP opt-in feed-dedup, tests/docs evidence update |

Slice 1 is a prerequisite for Slice 2 because Slice 2's structured fallback and
MCP diagnostics reuse the sanitized error whitelist, and because the Pull/Ack
grouping must already be stable before opt-in topic batching changes claim and
requeue identity.

## 6. Seven-bug closure index

| Bug | Severity | Slice | Requirement | Primary acceptance |
| --- | --- | --- | --- | --- |
| Bug 1 — unacked retry idempotency (corrected: doorbell preserved + Pull/Ack drain) | P0 | Slice 1 | `REQ-W3-004`, `REQ-W3-022`, `REQ-W3-023`, `REQ-W3-024` | `AC-03`, `AC-04`, `AC-25`, `AC-26`, `AC-27` |
| Bug 2 — sweep milliseconds vs seconds | P0 | Slice 1 | `REQ-W3-005` | `AC-07` |
| Bug 3 — raw error/Authorization leak | P0 security | Slice 1 | `REQ-W3-001` | `AC-01`, `AC-02` |
| Bug 4 — inbox logs and revision GC | P1 | Slice 1 | `REQ-W3-002`, `REQ-W3-003` | `AC-05`, `AC-06` |
| Bug 5 — `UX-007` five adaptive regressions | P1 | Slice 2 | `REQ-W3-013`–`REQ-W3-017` | `AC-14`–`AC-19` |
| Bug 6 — same-subject concurrent barrier race | P2 | Slice 1 | `REQ-W3-007` | `AC-09` |
| Bug 7 — hard-coded webhook User-Agent | P2 | Slice 1 | `REQ-W3-006` | `AC-08` |

All seven bugs are mapped; Slice 1 closes six (Bug 1 through the corrected
Doorbell + Pull/Ack design) and Slice 2 closes Bug 5 with five independently
verified acceptance criteria. The Pull/Ack consumer interface is frozen here
for early inclusion from the v1.2.0+ roadmap.
