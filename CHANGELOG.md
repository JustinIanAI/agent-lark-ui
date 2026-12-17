# Changelog

All notable changes to `agent-lark-ui` are documented here. Each release
leads with **Why** the change exists and **What** changed for users.

## v0.6.0 — 2026-12-17

**Why v0.6.0 exists.** `agent-lark-ui` is being upgraded from basic HITL cards to
a self-describing, AI-native Decision UI toolkit: agents can now emit safe
semantic blocks and reusable templates (including a first-class `pr-review`
Gate 2 template) without hand-authoring Card 2.0 JSON, discover those
capabilities progressively through a concise Skill and a zero-dependency stdio
MCP server, and rely on a crash-safe decision lifecycle that locks stale
revisions and never strands a card in `processing`.

### Safe semantic blocks and reusable `pr-review` template (Slice 1)

**Why.** Raw `agent_hitl_v1` requests forced every agent to hand-author Card 2.0
JSON, and nothing prevented an approval card from being sent without the
evidence a reviewer needs to decide.

**What.**

- Added a fail-closed 7-block semantic IR (`src/blocks.mjs`): `summary`, `table`,
  `callout` (`info` / `warning` / `danger` / `success`), `collapsible`, `image`,
  `divider`, and `actions`. Unknown block types/fields, control characters,
  and nesting deeper than 2 are rejected; rendering emits only allowlisted
  Card 2.0 elements (no raw HTML or scripts). Exports `BLOCKS_SCHEMA`,
  `validateBlocks`, and `renderBlocksToElements`.
- Added a pluggable template registry (`src/templates/index.mjs`) with
  `registerTemplate`, `getTemplate`, `listTemplates`, and `compileTemplate`;
  unknown templates return structured `UNKNOWN_TEMPLATE` with the available
  names.
- Added the built-in `pr-review` v1.0 template (`src/templates/pr-review.mjs`)
  for PR Review / Gate 2 approvals. Required evidence (PR repo/number/`head_sha`,
  `verdict_summary`, `ci_status.state`) fails closed with structured
  `MISSING_REQUIRED_EVIDENCE` (`{ field, why, hint }`) so an agent can collect
  the missing evidence instead of inventing it. It compiles to safe blocks and
  a normalized `DecisionRequest` compatible with `HitlRequestStore` and the
  existing callback handler, auto-populates `subject_id` (`pr:<repo>#<number>`)
  and `subject_revision` (`head_sha`), and offers `approve_merge` / `hold`
  defaults plus a self-describing JSON Schema + minimal example.
- `agent-lark-send` now supports `--template <name>`, `--schema` (with
  `--template`), and `--blocks-schema`; all three work without credentials.
- `allow_input` now defaults to `false` for every card kind (including
  `approval`), so mobile approvals stay plain one-click callbacks without an
  input modal. Pass `allow_input: true` explicitly to opt into the desktop
  remark `form`.

### Progressive-disclosure Skill, local stdio MCP server, and channel seam (Slice 2)

**Why.** Agents previously had to read a long README to learn how to send a
card, had no machine-discoverable tool interface, and were hard-wired to the
Feishu transport.

**What.**

- Added `skills/agent-lark-ui/SKILL.md` as a concise task-routing index, with
  two drift-locked references (`references/pr-review.json` and
  `references/blocks-schema.json`) generated from the runtime schemas.
- Added `agent-lark-mcp` (`bin/agent-lark-mcp.mjs`, `src/mcp-server.mjs`): a
  zero-dependency newline-delimited JSON-RPC 2.0 stdio server exposing
  `list_decision_templates`, `get_decision_template_schema`,
  `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`, and
  `cancel_decision_card`. Tool arguments are validated fail-closed
  (`INVALID_TOOL_ARGUMENTS`), requests are capped at 1 MiB per line,
  `dry_run: true` renders Card 2.0 without credentials, and logs/errors scrub
  app secrets. `serverInfo.version` now reports `0.6.0`.
- Added the fail-closed `ChannelAdapter` contract (`src/channels/index.mjs`,
  `CHANNEL_INTERFACE_VERSION = '1.0'`) covering `sendCard`, `patchCard`,
  `reply`, `addReaction`, `removeReaction`, and `completeReaction`, plus
  `defineChannelAdapter`, `assertChannelAdapter`, `createChannelRegistry`, and
  reserved `wecom` / `dingtalk` slots. `createFeishuChannel()` wraps the
  existing Feishu send/patch/reply/reaction APIs without changing behavior.

### Crash-safe decision lifecycle: revisions, terminal states, and lease (Slice 3)

**Why.** A newer PR revision left older pending cards clickable, stale or
withdrawn decisions could still be acted on, and a bridge crash during
`processing` stranded a card permanently.

**What.**

- `DecisionRequest` accepts optional `subject_id` **and** `subject_revision`.
  Sending a new revision for the same subject invalidates older pending
  requests (`invalidateSuperseded`), best-effort patches their cards to locked
  invalidated views, and reports `superseded_request_ids` in `--json` output.
- Lifecycle states are now `pending` → `processing` → `resolved` | `expired` |
  `invalidated` | `cancelled`. `invalidated` and `cancelled` are terminal,
  render zero interactive controls, and are never overwritten by `resolve`;
  a `resolved` record is never overwritten by `invalidate` or `cancel`.
  Callbacks against `invalidated`, `cancelled`, or a `subject_revision`
  mismatch fail closed and never call the webhook.
- A `processing` reservation carries a crash-recovery `lease_id` with
  `DEFAULT_PROCESSING_LEASE_MS = 120000`. Reservations older than the lease
  are reclaimed back to `pending` (including crash-left file locks), while
  active reservations keep the idempotent fast-ACK behavior. Historical v0.5.1
  store records without a `lease_id` remain readable.
- `agent-lark-send` adds `--invalidate <request_id>`, `--cancel <request_id>`,
  and optional `--reason <text>`; the MCP server exposes matching
  `invalidate_decision_card` / `cancel_decision_card` tools. Cross-process
  hot-sync now also covers the new lifecycle mutations.

### Lock-free per-request atomic store — Slice 1 (`STORE_VERSION = 2`)

**Why.** The v0.6.0 store kept all requests in one JSON file guarded by lock
files and whole-file rewrites; a crash or stale lock could block writers, and
concurrent lifecycle transitions raced on the same file. Revision slots per
request make every state transition an immutable, kernel-atomic publish with
fail-closed reconciliation and crash-safe subject supersede.

**What.**

- `HitlRequestStore` (`src/hitl-store.mjs`) now stores each request as
  immutable revision files `<file>.d/r-<sha256(request_id)>.r<6-digit>.json`
  (`STORE_VERSION = 2`, mode `0600`, dir `0700`) published with temp file +
  `linkSync` CAS. Every publish performs a mandatory post-link highest-revision
  re-scan: a dominated lower slot returns `{ ok: false, reason:
  'compacted' | 'revision_conflict' }` and never `ok: true`. Normal active
  lifecycle writes retain all revision slots (`r000001..r(k)`); corrupt or
  mismatched revision files fail closed with `HitlStoreError` (`/corrupt/i`).
- Removed all lock/reclaim/claim files and helpers. Processing reservations are
  inline in each `processing` record with `lease_id`, `started_at`, and
  `lease_expires_at` (`DEFAULT_PROCESSING_LEASE_MS = 120000`); stale leases can
  be reclaimed by a CAS revision, active leases return `already_processing`, and
  `commitResolved` / `rollbackPending` strictly fence on the current lease.
- Subject supersede is register-first with `subject_generation`. A new subject
  publishes unbound revision 1, allocates `s-<sha256(subject_id)>.g<6-digit>.json`
  via temp + `linkSync`, and binds the generation on a later revision. Bound-only
  `Gmax` ignores orphan/mismatched generation files; only records bound below
  the chosen threshold are invalidated (`invalidated`, `superseded_by`).
  Duplicate bound sends allocate no generation; duplicate unbound `r000001`
  races converge on one rev2 winner, losers adopt `G_winner`, and generation
  files are never pruned or reused. Crash-point retries (CP1/CP2/CP3) are
  idempotent.
- `get` / `list` / `getStatus` are pure-read zero-write (no directory, marker,
  import, temp, or compaction writes). The legacy single-file v1 format remains
  read-only-import compatible only and is never modified; the first write lazily
  imports missing records as revision 1 with `execution: null` and writes a
  non-authoritative `.migration-v2.json` marker. `migrate()` returns
  `{ ok, imported, skipped, legacy_found }`. Corrupt legacy data fails closed
  before any import.
- Terminal-threshold compaction (`COMPACT_AFTER_RECORDS = 2000`) runs after a
  successful write only when distinct revision groups exceed 2000 and
  `terminalCount > 2000` (1500 pending + 1000 terminal does not compact).
  `COMPACT_MIN_AGE_MS = 60000`; `resolved` additionally requires 24h
  (`RESOLVED_COMPACT_MIN_AGE_MS = 86400000`). Candidates are re-verified before
  publishing a `compacted` tombstone at the next revision; only after a
  successful tombstone CAS are exact enumerated old slots `r000001..r<k>`
  unlinked. EEXIST/higher-revision races abort without unlink; readers treat
  tombstones as absent and mutations return `compacted`; lagging writers
  recreating lower slots fail closed via the post-link re-scan. Orphan `.tmp-*`
  files older than 10 minutes are removed on write paths only, and a one-time
  crash cleanup unlinks enumerated revisions below a published tombstone.
- Exports added in `src/index.mjs`: `COMPACTED_STATUS`, `COMPACT_AFTER_RECORDS`,
  `COMPACT_MIN_AGE_MS`, `RESOLVED_COMPACT_MIN_AGE_MS`, `isDecisionResolved`,
  alongside `STORE_VERSION = 2`, `HitlRequestStore`, `HitlStoreError`, and
  `DEFAULT_PROCESSING_LEASE_MS`. `docs/protocol.md` §3 documents the layout,
  algorithms, compaction fences, and clean-cutover/rollback runbook
  (`README.md` intentionally unchanged for this slice).
- Tests: added `test/hitl-store-v2.test.mjs` covering layout/sha256/case
  collision/static no-lock invariants, EEXIST/post-link re-scan, child-process
  beginProcessing and terminal-winner barriers, zero-write pure reads, lazy and
  explicit migration, generation/CP1-CP3 and duplicate unbound races, bound-only
  `Gmax`, mixed-threshold and eligibility compaction, re-verify/EEXIST/higher-rev
  tombstone aborts, lagging writers, crash cleanup, modes, and kill-before-link
  recovery; adapted baseline lock/layout tests accordingly.

### Tri-state execution receipts — Slice 2 (`resolved → applied | failed`)

**Why.** A resolved choice only means the operator clicked; downstream work can
still succeed or fail. Recording the real execution outcome lets cards,
callbacks, status queries, and webhooks distinguish "chosen" from "executed".

**What.**

- Extended lifecycle states with `applied` and `failed` while keeping
  `resolution` immutable and `decision_resolved` true for
  `resolved`/`applied`/`failed`. `HitlRequestStore` adds `recordExecution` /
  `markApplied` / `markFailed` / `recordExecutionPatch` and exposes `execution`
  (`outcome`, `summary`, `execution_id`, `reported_by`, `reported_at`,
  `card_patched_at`, `card_patch_error`; `null` before a receipt or on legacy
  records). Same-outcome matching `(status, execution_id)` retries are
  idempotent with zero writes; unequal ids return `execution_conflict`;
  opposite outcomes return `already_applied`/`already_failed`; non-resolved
  targets return `not_resolved`. `execution_id` is deduplication/correlation
  only (non-fencing). Scrub-before-validate redacts service config/env secrets
  and built-in token/URL patterns before length/control-char checks.
- Added locked `renderAppliedDecisionCard` / `renderFailedDecisionCard`
  (`✅ 已执行` / `⚠️ 执行失败`, `[已执行 · <bot>] ` / `[执行失败 · <bot>] `, no
  controls, escaped/truncated text ≤ 500). Callback clicks on `applied`/`failed`
  records return the matching locked receipt card + toast with zero store
  writes, webhook forwards, or dedupe entries; late `commitResolved` refusals
  patch the receipt card instead of a resolved card.
- Added service `updateDecisionExecution` / `getDecisionStatus` and CLI flags
  `--apply <id>`, `--fail <id>`, `--status <id>`, `--summary <text>`,
  `--execution-id <id>`, `--reported-by <label>` (mutual exclusions, `--dry-run`
  credential-free preview, `EXECUTION_CONFLICT` mapping, exit codes 0/1/2,
  pure-read zero-write `--status`). After commit (or idempotent retry repair),
  best-effort `im.message.patch` updates the card; patch failure is non-fatal
  and recorded as scrubbed metadata.
- MCP `agent-lark-mcp` now lists 9 tools: added `mark_decision_applied`,
  `mark_decision_failed`, and pure-read `get_decision_status` with strict
  `additionalProperties: false` schemas, credential-free `dry_run: true`,
  scrubbed single-line error envelopes, and updated `initialize` instructions
  noting that `resolved` is not execution success.
- Updated `docs/protocol.md`, `README.md`, and `skills/agent-lark-ui/SKILL.md`
  (kept within the 35–50 line Skill budget) plus `test/hitl-receipt.test.mjs`,
  card/callback/CLI/MCP tests including a multi-process applied-vs-failed
  barrier. No package version bump, runtime registry change, or live
  deployment side effects.

### Round 1 review hardening (R4-F1, R4-F2)

- Crash-cleanup compaction now validates the full tombstone envelope plus the
  filename-hash / `record.request_id` binding for the highest revision and
  every lower member of the group before unlinking any old revision; a corrupt
  or hash-mismatched tombstone fails closed `corrupt` with zero deletions.
- Legacy migration rev 1 import now publishes through the unified
  temp+`linkSync` path with the mandatory post-link highest-revision/tombstone
  re-scan; a dominated import returns `{ ok: false, reason: 'compacted' |
  'revision_conflict', imported, skipped, legacy_found: true }`, is never
  counted as imported, leaves the tombstone intact, and writes no success
  marker. Regression tests `R4-F1` / `R4-F2` added in
  `test/hitl-store-v2.test.mjs`.

### `loopx-flow` v1.2.4 workflow onboarding (PR #1, `7bde8afe`)

**Why.** The repository needed an explicit single-owner review workflow and
runtime-ignore guardrails before cutting releases.

**What.** Added `loopx-workflow.config.json`
(`schema_version: "loopx_workflow_config_v0"`, `authorization_mode: "single_owner"`,
`review.max_rounds: 3`, recorded `single_owner_risk_acceptance`) and
`.gitignore` entries for generated workflow state (`.loopx/`, `qa-acceptance/`,
`.cache/`, `*.tmp`, `*.swp`).

### Packaging and verification

- Bumped `package.json`, `package-lock.json`, and `MCP_SERVER_VERSION` from
  `0.5.1` to `0.6.0`; the lockfile now records the `agent-lark-mcp` binary
  already declared in `package.json`, and the `skills` directory is included in
  the published package.
- `npm test`: 480/480 passing; `npm run check:leaks`: 0 findings;
  `agent-lark-ui-0.6.0.tgz` packs cleanly with no governance, test, or dotfile
  assets.

## v0.5.1 — 2026-12-16

### Card 2.0 `inForm` buttons now send their callback payload

**Why.** On Feishu Card 2.0 (`schema: "2.0"`), buttons rendered inside a
`form` (for example an `approval` card with `allow_input: true`, or a
`single_choice` card with more than 4 options and a `submit_choice` button)
only set the legacy `button.value` field. Clicking them sent an empty
`action.value: {}` (`protocol: null`), so approvals and dropdown selections
could not be resolved.

**What.** Every interactive button rendered by `src/hitl-card.mjs` — inside
or outside a form, across `approval`, `single_choice` option buttons,
`single_choice` `submit_choice`, and `action_trigger` — now carries
`behaviors: [{ type: "callback", value }]` alongside `value`. Form buttons
keep `name` and `form_action_type: "submit"` for backward compatibility.
`docs/protocol.md` and `docs/card-previews.md` were updated to match.

### Bounded exponential-backoff retry for transient webhook failures

**Why.** Forwarding inbound messages to `AGENT_WEBHOOK_URL` failed and dropped
the message immediately on a transient network blip (`fetch failed`,
`ECONNRESET`, `ETIMEDOUT`, ...) or an upstream `5xx` / `429` response.

**What.** `forwardWebhook()` now retries transient failures up to
`WEBHOOK_MAX_RETRIES` times (default `2`, i.e. 3 total attempts; `0` disables
retries; accepted digits `0..5` with strict no-whitespace validation at config
load). Backoff is bounded exponential (`500ms * 2^attempt`, capped at `8s`).
Network/transport errors, HTTP `429`, and HTTP `5xx` are retried; other `4xx`
responses (`400`, `401`, `403`, `404`, ...) fail immediately without retry.
Delivery is at-least-once: every attempt for the same logical event carries a
stable `Idempotency-Key` header (inbound messages from `message_id`/`event_id`;
HITL card decisions use the strict logical identity `hitl:<request_id>`, never
`event_id`, so a retry click after rollback reuses the same key), so receivers
should deduplicate on that key. Inbound dedupe keys are released after final
forward failure so a later legitimate Feishu redelivery can recover the
message. Retry logs and errors never expose the `appSecret`, full webhook URL,
URL userinfo, short/percent-encoded query tokens, equivalent encoding variants
(any mixed percent hex case at arbitrary escape count, matched linearly;
`encodeURIComponent(decoded)`; `+`/`%20` interchange) or
secrets crossing the 300-char error-snippet boundary (the full body is scrubbed
before truncation); raw fetch errors are never attached as `WebhookError.cause`.
`forwardWebhook` accepts injectable `sleep` / `retryDelayMs` / `maxRetries` for
deterministic tests.

### Tests

- Added card-rendering tests asserting every button across all card kinds
  carries `behaviors: [{ type: "callback", value }]`.
- Added webhook retry tests for network errors, `503`, `429`, non-retryable
  `4xx`, exhausted retries, `maxRetries=0`, exponential backoff, invalid
  values, and secret-free retry logs.
- Added `WEBHOOK_MAX_RETRIES` config defaults and fail-closed validation tests.
