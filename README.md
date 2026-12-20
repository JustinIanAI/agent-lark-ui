# agent-lark-ui

> Feishu / Lark human-in-the-loop decision UI toolkit for AI agents — adaptive
> Card 2.0 decision cards, desktop + mobile three-tier adaptive buttons
> (including owner-selected A1 row-split), a fail-closed three-tier adaptive
> Card 2.0 native table renderer (`native_table` / `kv_cards` / `wide_fallback`),
> a fast-ACK callback loop that never trips `200672`, a cross-process hot-sync
> store, CLI senders and a WebSocket bridge.
>
> 面向飞书 / Lark AI Agent 的人机决策 UI 工具包：自适应 Card 2.0 决策卡、桌面端与移动端三级自适应按钮布局（含 A1 左说明右短按钮行拆分）、三级自适应 Card 2.0 原生表格渲染器（原生表格 / 卡片分条 / 宽表降级）、fast-ACK 杜绝 `200672` 回调超时、跨进程热同步状态存储、CLI 与长连接桥接。

- Node.js **≥ 22** (ESM, zero extra runtime dependencies beyond the official `@larksuiteoapi/node-sdk`)
- Single WebSocket long connection for both `im.message.receive_v1` and `card.action.trigger`
- Fail-closed allowlists by default
- Wire protocol `agent_hitl_v1` (legacy `orca_hitl_v1` callback values accepted)
- Unified reaction lifecycle: bridge adds `OnIt` on accepted messages; outbound replies replace the bot's own working reaction with `DONE`
- MIT licensed

## Why `agent-lark-ui` exists

AI agents are great at producing work, but asking a human to make a decision
inside Feishu/Lark chat is still painful in practice:

| Pain point | What `agent-lark-ui` does |
| --- | --- |
| **Plain-text walls** — agents dump Markdown into chat and wait for "yes". | One canonical `DecisionRequest` renders a structured **Card 2.0** (`approval`, `single_choice`, `action_trigger`) with long details folded into a `collapsible_panel`. |
| **Squashed desktop & mobile buttons** — side-by-side columns clip long labels on desktop, and Mobile buttons ellipsize single-line text after ~14–16 CJK chars. | Three-tier adaptive layout: A1 `row_split` whenever any option has a `description` or a label > 28 visual units (left multi-line markdown `weight: 4` + right short `width: "default"` button, `hr` separated); otherwise `<= 2` short labels (`<= 20` units) use one horizontal flow `column_set`; `3–4` options or labels 21–28 units stack as direct `width: "fill"` buttons; `> 4` options use a `select_static` form. |
| **Wide / long tables** — Card 2.0 tables overflow horizontally on Mobile, and long explanations get truncated or cramped. | Fail-closed `TableSpec` renderer with three tiers: `native_table` for `<= 5` columns whose cells are all `<= 32` visual units with no newline (authentic Card 2.0 `table` + colored `options` pills); `kv_cards` for long/newline cells (per-row markdown blocks separated by `hr`, zero horizontal scroll, zero truncation); `wide_fallback` for `> 5` columns (optional pre-uploaded zoomable `wide_image` + metadata note, or an honest notice followed by full per-row summaries). |
| **`200672` callback timeouts** — Feishu kills card callbacks after ~3s if the handler awaits slow work. | The callback handler **fast-ACKs synchronously** (<50ms) with a locked processing card and delivers to your webhook in the background. |
| **Double clicks, duplicates & transient delivery failures** — race conditions cause duplicate actions, and network blips can drop or duplicate webhook delivery. | Atomic store transitions (`pending → processing → resolved / pending`), event dedupe and a single-winner `beginProcessing` prevent duplicate decision submissions. Transport retries are **at-least-once** with a stable `Idempotency-Key` header (inbound messages derive it from `message_id`/`event_id`; HITL card decisions use `hitl:<request_id>`, so a retry click after rollback reuses the same key), so your webhook can deduplicate safely. |
| **CLI / bridge state desync** — a one-shot CLI sends a card, the resident bridge never sees it. | `HitlRequestStore` hot-syncs from disk using an inode/size/mtime fingerprint, merging requests written by other processes. |
| **Agent-runtime lock-in** | Generic structured webhook payloads by default, with an optional `orca-inbound` adapter for pick-field automations. |

## Architecture

```text
Your Agent / CLI
   │  DecisionRequest JSON (approval | single_choice | action_trigger)
   ├─► bin/agent-lark-send.mjs ──► HitlRequestStore (.runtime/hitl-requests.json)
   │            │
   │            └─► Feishu/Lark im.message.create (Card 2.0)
   │
   └─► bin/agent-lark-bridge.mjs (single WSClient long connection)
                 ├─ im.message.receive_v1 ─► webhook adapter ─► AGENT_WEBHOOK_URL
                 └─ card.action.trigger
                        ├─ sync (<50ms): allowlist → protocol → state → beginProcessing
                        │                → return { toast, locked processing card }
                        └─ background: forward webhook → commitResolved / rollbackPending
                                       → patch card to locked resolved / retryable card
```

## Quick Start

```bash
npm install agent-lark-ui   # or clone and run: npm install
cp .env.example .env
# fill in LARK_APP_ID, LARK_APP_SECRET, AGENT_WEBHOOK_URL, ALLOWED_USER_IDS
chmod 600 .env
```

Preview a card without calling Feishu:

```bash
node bin/agent-lark-send.mjs \
  --request examples/single-choice-request.json \
  --dry-run --json
```

Preview a standalone table card (the resolved `mode` is reported in the result):

```bash
node bin/agent-lark-table.mjs \
  --table examples/table-native-metrics.json \
  --dry-run --json
```

Send it to a chat:

```bash
node bin/agent-lark-send.mjs \
  --chat-id oc_example_chat_001 \
  --request examples/single-choice-request.json \
  --json
```

Start the resident bridge (message forwarding + card callbacks):

```bash
node bin/agent-lark-bridge.mjs
```

### Feishu/Lark Developer Console checklist

1. Create a self-built app at [open.feishu.cn](https://open.feishu.cn/app) (or
   Lark international equivalent).
2. Enable **Bot** capability.
3. Under **Events & Callbacks → Event Subscription**, choose **long connection**
   and add `im.message.receive_v1`.
4. Under **Events & Callbacks → Callback Configuration**, add the **card
   callback interaction** (`card.action.trigger`) and choose **receive callbacks
   over long connection**. One `WSClient` handles both.
5. Under **Permissions**, grant `im:message:readonly`, the send/reply
   permissions used by `agent-lark-reply`, and `im:resource` if you use the
   bidirectional image channel (download inbound message images and upload
   outbound images).
6. Create and publish an app version so the event/callback configuration takes
   effect.
7. Send a message to the bot, copy the logged `sender_open_id`, and add it to
   `ALLOWED_USER_IDS` (an empty allowlist is fail-closed).

Full details, payload shapes and rollout steps: [`docs/protocol.md`](./docs/protocol.md).

## CLI

### `agent-lark-send` — send a DecisionRequest as Card 2.0

```sh
agent-lark-send --request examples/approval-request.json --chat-id oc_example_chat_001 --json
agent-lark-send --request examples/single-choice-request.json --dry-run --json
```

Options: `--request <path|->`, `--chat-id <oc_...>`, `--store <path>`,
`--env-file <path>`, `--dry-run`, `--json`, `--help`, plus the lifecycle flags
`--invalidate`, `--cancel`, `--reason` and receipt flags `--apply`, `--fail`,
`--status`, `--summary`, `--execution-id`, `--reported-by` described below.

**Lifecycle & revision staleness**:

```sh
# Lock a pending decision as invalidated/cancelled and patch its card in place
agent-lark-send --invalidate req_old --reason "superseded by rev 2" --store .runtime/hitl-requests.json --json
agent-lark-send --cancel req_old --reason "withdrawn" --dry-run --json
```

- `DecisionRequest` supports optional `subject_id` and `subject_revision`
  (the `pr-review` template auto-populates `pr:<repo>#<number>` and the PR
  `head_sha`). Sending a new revision invalidates older pending requests for
  the same subject, best-effort patches their cards to a locked invalidated
  view, and reports `superseded_request_ids` in `--json` output.
- Lifecycle states: `pending` → `processing` → `resolved` | `expired` |
  `invalidated` | `cancelled`, with execution receipts extending `resolved`
  to `applied` | `failed`. Resolved decisions are never overwritten, and
  `invalidated` / `cancelled` cards carry zero interactive controls.
- A `processing` reservation carries a crash-recovery lease
  (`DEFAULT_PROCESSING_LEASE_MS = 120000`); stale reservations are reclaimed
  back to `pending` automatically so a bridge restart never strands a card.

**Tri-state execution receipts (`resolved → applied | failed`)**:

```sh
# Report that the operator's resolved choice actually executed
agent-lark-send --apply req_example --summary "deployed" \
  --execution-id deploy-20261217-1 --reported-by ci-bot --json
# Report failure (non-fatal if the second card patch fails)
agent-lark-send --fail req_example --summary "deploy failed" --json
# Pure-read status: prints status, resolution and execution receipt
agent-lark-send --status req_example --json
# Credential-free preview of the locked receipt card
agent-lark-send --apply req_example --dry-run --json
```

- **`resolved` is not execution success.** `--apply <request_id>` /
  `--fail <request_id>` (and MCP `mark_decision_applied` /
  `mark_decision_failed`) record a nullable `execution` receipt
  (`outcome`, `summary`, `execution_id`, `reported_by`, `reported_at`,
  `card_patched_at`, `card_patch_error`) while leaving `resolution` immutable.
  Same-outcome retries with the same `execution_id` (both `null` counts as
  equal) are idempotent; a different `execution_id` returns
  `EXECUTION_CONFLICT`; an opposite outcome returns `ALREADY_APPLIED` /
  `ALREADY_FAILED`. `execution_id` is deduplication/correlation only and is
  never an authentication or fencing token.
- After committing `applied`/`failed`, the existing card is best-effort patched
  to a locked receipt Card 2.0 (`✅ 已执行` / `⚠️ 执行失败`, title
  `[已执行 · <bot>] ` / `[执行失败 · <bot>] `, no buttons). Patch failure is
  non-fatal: the state remains committed, metadata is recorded, and output
  reports `patched: false` plus a single-line scrubbed `patch_error`.
- `--summary`, `--execution-id`, and `--reported-by` are valid only with
  `--apply`/`--fail`; `--apply`/`--fail`/`--status`/`--invalidate`/`--cancel`
  are mutually exclusive and do not require `--request`. CLI exit codes are
  `0` success/idempotent/found, `1` conflict/not-found/not-resolved/store
  error, and `2` usage/validation error. Free-text fields (`summary`,
  `reported_by`, `patch_error`) are scrubbed with loaded config/env secrets and
  built-in token/URL redaction **before** length (≤500/≤128) and control-char
  validation.
- `--status <request_id>` and MCP `get_decision_status` are pure reads: they
  never write to disk, load credentials, or call Feishu; legacy-only records
  report `execution: null`. Clicking a card already in `applied`/`failed`
  returns its locked receipt card and toast with zero store writes, webhook
  forwards, or dedupe entries.

**Composer flags (Slice 2)**: `--layout-hint <compact|executive|detailed>`
controls card composition density (default `detailed`; `compact` folds
callouts/tables/collapsibles away — summary → `metric_row` when KPI evidence is
present → actions, `executive` folds review/risks/evidence into one logical
fold — a single collapsible, or per-chunk collapsibles when evidence exceeds
one block's markdown limit),
`--capability-profile <name>` selects the capability profile the template
compiles against (default `feishu_card_v2`; unknown names fail closed), and
`--composer-timeout <ms>` bounds async adapter composition (default 250 ms,
hard-capped at 10 000 ms). All three require `--template`, validate fail-closed
(exit 2 before any Feishu call), and are CLI-only — the shipped CLI exposes no
adapter flag (adapters are a programmatic JS/ESM seam, registered with
`registerComposerAdapter` and passed by reference).

**Templates & safe blocks** (`--template`, `--schema`, `--list-templates`, `--template-file`, `--templates-dir`, `--blocks-schema`):

```sh
# Discover built-in templates (no credentials/network)
agent-lark-send --list-templates

# Compile and preview pr-review (Gate 2) / contract-change (Gate 1) / tech-decision
agent-lark-send --template pr-review --request examples/pr-review-request.json --dry-run --json
agent-lark-send --template contract-change --request examples/contract-change-request.json --dry-run --json
agent-lark-send --template tech-decision --request examples/tech-decision-request.json --dry-run --json

# Compile and preview execution-blocked / info-request / resource-coordination / risk-authorization / release-approval
agent-lark-send --template execution-blocked --request examples/execution-blocked-request.json --dry-run --json
agent-lark-send --template info-request --request examples/info-request-request.json --dry-run --json
agent-lark-send --template resource-coordination --request examples/resource-coordination-request.json --dry-run --json
agent-lark-send --template risk-authorization --request examples/risk-authorization-request.json --dry-run --json
agent-lark-send --template release-approval --request examples/release-approval-request.json --dry-run --json

# Self-describing template JSON Schema + minimal example (no credentials)
agent-lark-send --template pr-review --schema
agent-lark-send --template contract-change --schema
agent-lark-send --template tech-decision --schema
agent-lark-send --template execution-blocked --schema
agent-lark-send --template info-request --schema
agent-lark-send --template resource-coordination --schema
agent-lark-send --template risk-authorization --schema
agent-lark-send --template release-approval --schema

# 11-block safe semantic blocks catalog JSON Schema (no credentials)
agent-lark-send --blocks-schema

# External declarative JSON v1 templates (one file or a directory of *.json)
agent-lark-send --list-templates --template-file ./release-readiness.json
agent-lark-send --list-templates --templates-dir ./templates
AGENT_LARK_TEMPLATES_DIR=./templates agent-lark-send --template release-readiness --schema
agent-lark-send --template release-readiness --request input.json --dry-run --json --template-file ./release-readiness.json
```

Built-in templates share `{ name, version: "1.0", description, validate,
compile, getSchema }` and compile to safe semantic `blocks[]` plus a
`DecisionRequest` for `HitlRequestStore` and the live callback handler:

- `pr-review` — PR Review / Gate 2 approval; defaults to two buttons
  (`approve_merge`, `hold`) and `allow_input: false`. Optional evidence slots:
  `review_bug_matrix` (`{ categories: [{ category, p0, p1, p2 }] }` renders a
  table with an auto-summed total column and total row) and `review_links`
  (`[{ label, url }]` renders safe-protocol clickable links beside the matrix;
  unsafe URL schemes are dropped with a warning and labels preserved. Card
  density is selectable via `--layout-hint compact|executive|detailed`
  (default `detailed` reproduces the classic evidence-dense layout).
- `contract-change` — Contract Change / Gate 1 approval for PRD v2 contract
  revisions; defaults to `approve_contract` / `revise_contract` /
  `reject_contract` and `allow_input: false`.
- `tech-decision` — Tech Decision approval with alternatives comparison table,
  recommendation callout and reversibility/constraint callouts; defaults to
  `approve_decision` / `revise_decision` / `reject_decision` and
  `allow_input: false`.
- `execution-blocked` — Execution Blocked / unblock plan approval with blocked
  stage, root cause, attempted recovery steps and an unblock options comparison
  table; defaults to `retry_execution` / `switch_approach` / `escalate_manual` /
  `abort_operation` and `allow_input: false`.
- `risk-authorization` — Risk Authorization approval for high-impact production
  operations (risk level, blast radius, rollback plan, compliance); defaults to
  `approve_scoped` / `deny_operation` / `defer_decision` and `allow_input: false`.
- `info-request` — Info Request approval for information gathering (question,
  missing context, usage purpose, existing info and candidate choices); defaults to
  `choose_option_1` / `choose_option_2` / `reply_in_chat` and `allow_input: false`.
- `resource-coordination` — Resource Coordination approval with requested
  resource, owning team, urgency note and allocation options comparison table
  (pros/cons/risk); defaults to `approve_allocation` / `propose_alternative` /
  `defer_allocation` and `allow_input: false`.
- `release-approval` — Release Approval with verification gate table, breaking
  changes disclosure, rollout/rollback plans and acceptance evidence; defaults to
  `approve_release` / `hold_release` / `rollback_release` and `allow_input: false`.

- `--list-templates` prints 2-space pretty JSON `{ "ok": true, "templates":
  [{ "name", "version", "description", "source": "builtin" }] }` sorted by
  name, with no credentials/network; it is standalone and cannot be combined
  with `--request`, `--template`, `--schema`, `--blocks-schema`,
  `--invalidate`, `--cancel`, `--apply`, `--fail` or `--status`.
- `--template <name>` validates template input fail-closed; missing required
  evidence prints structured `{ "ok": false, "code": "MISSING_REQUIRED_EVIDENCE",
  "template": "<name>", "missing": [{ "field", "why", "hint" }] }` JSON and
  exits non-zero so an agent can retry with the right evidence. Unknown
  templates return structured `UNKNOWN_TEMPLATE` with sorted
  `available_templates`. All templates emit a neutral Card 2.0 with the 11
  safe block types (`summary`, `table`, `callout`, `collapsible`, `image`,
  `divider`, `actions`, `metric_row`, `checklist`, `diff_summary`,
  `review_bug_matrix`) and never raw Card JSON.
- `--schema` (with `--template <name>`) prints `{ template, schema_version,
  json_schema, minimal_example }` as JSON and exits 0.
- `--blocks-schema` prints the `BLOCKS_SCHEMA` JSON Schema for the 11 safe block
  types and exits 0.
- `approval` cards default to `allow_input: false` (plain one-click callback
  buttons on mobile); pass `allow_input: true` explicitly to opt into the
  remark `form`.
- **Scrub & control policy:** template results, descriptors, schemas and
  diagnostics are sanitized with active configured secrets before output;
  configured secrets are scrubbed first, built-in Bearer/token/credential
  patterns are redacted, clean `http(s)` URLs and `$schema`/`$id` literals are
  preserved byte-identical, sensitive URL query/fragment parameters and
  userinfo are removed, and CRLF/CR are normalized. Control characters are
  rejected by validation or normalized in diagnostics/payloads so emitted
  cards and errors stay single-line-safe and never leak credentials.

**External declarative JSON v1 templates (zero-code extension).**

External templates are pure declarative JSON — no JavaScript, `eval`, dynamic
import, or raw Card JSON. Load them in template modes only (`--list-templates`,
`--schema`, `--template`):

- `--template-file <path>` loads one `.json` declaration; `--templates-dir
  <dir>` loads direct regular `*.json` files sorted by basename. Both may be
  combined (file first, then sorted directory entries). Explicit flags override
  `AGENT_LARK_TEMPLATES_DIR`, which is used only when neither explicit flag is
  present and only in template modes; empty env loads nothing and invalid env
  fails closed. Loader flags outside template modes are `UsageError` exit 2
  with no file reads; repeated flags are last-wins; missing/empty values are
  `UsageError` exit 2.
- Format v1 (`template_schema_version: "1.0"`) required keys: `template`
  (lowercase slug), `version`, `description`, `title_template`,
  `summary_template`, `fields` (1–32 `string` or `string_list` declarations,
  unique non-reserved names), `blocks` (1–32 declarative `summary`/`callout`/
  `collapsible`/`divider`/`image` templates), and `minimal_example` (a compact
  compiling input object). Optional keys: `kind` (`approval` default,
  `single_choice`, `action_trigger`), static `options` (`approval`: omitted
  uses protocol defaults or 2–4; `single_choice`/`action_trigger`: required
  1–10; allowed keys `id`, `label`, `style`, `description`, `button_label`
  only — no `payload`), and `subject` (`id_template`,
  `revision_template`). Placeholders are `{{field}}`; raw template strings are
  ≤20000 UTF-16 code units and ≤64 placeholders, `string_list` max 20 items,
  input/render caps 262144 chars. Unknown/forbidden keys (`__proto__`,
  `constructor`, `prototype`), reserved input field names, raw `actions` /
  `table` blocks, `payload` options, or raw Card/HTML bypasses fail closed
  with structured `INVALID_EXTERNAL_TEMPLATE` errors. External templates
  compile only through `validateDecisionRequest()` + allowlisted
  `src/blocks.mjs` + existing Card 2.0 rendering, default `allow_input: false`,
  and fail with self-healing `MISSING_REQUIRED_EVIDENCE` when evidence is
  absent.
- Loader security & limits: strict JSON parser (no comments, trailing commas,
  duplicate keys, or BOM; fatal UTF-8 decode); ≤262144 bytes per file, JSON
  depth ≤32, ≤1024 directory entries, ≤64 matching files. Paths reject
  NUL/C0/DEL controls (U+0000–U+001F, U+007F), `..` segments and path
  escapes, final leaf/root/candidate symlinks, FIFOs/devices/sockets, and
  directories named `*.json`; benign `.` segments such as `./templates` are
  allowed, intermediate symlinks in an explicit file's parent path are
  canonicalized with `realpathSync(path.dirname(...))` rather than rejected,
  and C1 controls (U+0080–U+009F) are not rejected as path characters. The canonical root is resolved with `realpathSync`, entries
  checked with `lstatSync`, and each candidate opened once with
  `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`; size/type are checked with `fstatSync`,
  reads use bounded 64 KiB chunks from that fd only, fstat is re-checked, and
  the fd is closed in `finally` (never `readFileSync(path)`/path reopen).
  Loads are atomic/fail-fast: collisions with built-ins, registered templates,
  or duplicate external names return `TEMPLATE_NAME_CONFLICT` with zero
  templates; built-ins are never shadowed. Structured error categories include
  `TEMPLATE_PATH_UNSAFE`, `TEMPLATE_IO_ERROR`, `TEMPLATE_FILE_TOO_LARGE`,
  `TEMPLATE_DIR_TOO_MANY_ENTRIES`, `TEMPLATE_DIR_TOO_MANY_FILES`,
  `TEMPLATE_DIR_EMPTY`, `INVALID_JSON`, `FORBIDDEN_KEY`,
  `INVALID_EXTERNAL_TEMPLATE`, and `TEMPLATE_NAME_CONFLICT`. Diagnostics never
  contain absolute paths, env values, file contents, or raw secrets. A macOS same-UID concurrent
  parent-directory swap-and-restore is documented residual risk for this local
  single-user loader; Linux is supported natively without `/proc/self/fd`.
- Failure and sanitization: CLI loader failure prints compact JSON loader
  diagnostics to stdout, one scrubbed `agent-lark-send: external template load
  failed (<code>).` line to stderr, and exits 2 (no credentials/network).
  Unknown templates include sorted `available_templates` (built-ins +
  externals). All descriptors, schemas, examples, compile results/errors,
  loader errors and diagnostics are scrubbed with active secrets
  configured-first and C0/C1 normalized; clean `http(s)` URLs and `$schema`
  literals are preserved.
- MCP startup: `createMcpServer({ templateFile, templatesDir, env })` (or
  `AGENT_LARK_TEMPLATES_DIR` from `env`/`process.env` when no explicit option)
  loads once at construction into a per-server isolated catalog; explicit
  options override env. Load failure throws `ExternalTemplateLoadError`
  (`.name="ExternalTemplateLoadError"`, `.code="EXTERNAL_TEMPLATE_LOAD_ERROR"`,
  `.cause_code`, scrubbed `.errors`, single-line `.message`); `runMcpStdio`
  writes one scrubbed diagnostic to stderr only, emits zero JSON-RPC stdout,
  and returns exit code 1. The 8 existing tool names/input schemas are
  unchanged plus 1 additive pure-read tool (`get_decision_metrics`) — 10 tools
  total (no runtime reload/path arguments); descriptors gain `source:
  "external"` and all tools use active secrets.

### `agent-lark-mcp` — local zero-dependency stdio MCP server

```sh
# Launch over stdio (newline-delimited JSON-RPC 2.0); no extra npm deps
agent-lark-mcp
node bin/agent-lark-mcp.mjs

# Example tools (10 = 8 existing unchanged + 1 additive read-only):
# list_decision_templates, get_decision_template_schema,
# get_ui_blocks_schema, send_decision_card ({ template, input, request, chat_id, dry_run,
# allowed_approvers }),
# invalidate_decision_card, cancel_decision_card ({ request_id, reason, store_path, dry_run }),
# mark_decision_applied, mark_decision_failed ({ request_id, summary, execution_id,
# reported_by, store_path, dry_run }), get_decision_status ({ request_id, store_path }),
# get_decision_metrics ({ store_path, since, reconcile })
```

`send_decision_card` accepts a registered `--template` input or a raw
`agent_hitl_v1` `request`, plus the optional post-compilation
`allowed_approvers` open_id allowlist. Set `dry_run: true` for a zero-credential
Card 2.0 preview; missing template evidence returns structured
`MISSING_REQUIRED_EVIDENCE`, and live sends scrub app secrets from errors/logs.
`get_decision_metrics` ({ store_path?, since?, reconcile? }) is pure-read: it
computes counts_by_state, closed_loop_rate, latency percentiles, outbox backlog
and unauthorized_attempts from the audit log, never loads credentials or calls
Feishu, and `reconcile: true` backfills missing terminal events first. It
validates ALL arguments before any side effect — invalid `since`/`reconcile`
returns `INVALID_TOOL_ARGUMENTS` with zero disk writes — and when
`AGENT_OUTBOX_PATH` is configured it reads REAL outbox counts via a pure
read-only store (`createOutboxStore({ readOnly: true }).status()`).
`invalidate_decision_card` / `cancel_decision_card` lock pending decisions and
best-effort patch their cards; both support `dry_run: true` and never overwrite
a resolved decision. `mark_decision_applied` / `mark_decision_failed` record
the execution receipt after a resolved choice (`resolved` is not execution
success), return `EXECUTION_CONFLICT` on conflicting `execution_id`, and support
credential-free `dry_run: true`. `get_decision_status` is always pure-read,
credential-free, network-free and zero-write. Tool arguments are validated
fail-closed (`INVALID_TOOL_ARGUMENTS`) with strict `additionalProperties: false`
schemas, and error envelopes scrub secrets to single-line messages.

## Progressive-disclosure Skill

`skills/agent-lark-ui/SKILL.md` is a concise routing index. It only points to
task-specific references: `references/pr-review.json`,
`references/contract-change.json`, `references/tech-decision.json`,
`references/execution-blocked.json`, `references/info-request.json`,
`references/resource-coordination.json`, `references/risk-authorization.json`,
`references/release-approval.json` (generated from each template's
`getSchema()` via `--template <name> --schema`), and
`references/blocks-schema.json` (generated from `BLOCKS_SCHEMA` via
`--blocks-schema`). A drift-lock test asserts the on-disk references strictly
deep-equal the runtime exports; `SKILL.md` stays a 35–50 line routing index
including the external loader flags/env.

## Channel adapters

`src/channels/index.mjs` defines a thin fail-closed `ChannelAdapter` contract
(`CHANNEL_INTERFACE_VERSION = '1.0'`): required methods `sendCard`, `patchCard`,
`reply`, `addReaction`, `removeReaction`, `completeReaction`, plus frozen
capability descriptors. `createFeishuChannel()` wraps the existing Feishu
send/patch/reply/reaction APIs; `CHANNEL_SLOTS` reserves `wecom` and `dingtalk`
extension slots, and `createChannelRegistry()` registers additional adapters
without changing existing behavior.

### `agent-lark-reply` — send or reply with text / Card 2.0 Markdown

```sh
# Card 2.0 reply: a leading "# 周报" heading is auto-promoted into the header
agent-lark-reply --message-id om_example_msg_001 \
  --text-file examples/reply-card2-markdown.md \
  --format card --template blue --json

# Inspect the rendered Card 2.0 payload JSON without .env or network access
agent-lark-reply --chat-id oc_example_chat_001 \
  --format card --title "Demo" \
  --text-file examples/reply-card2-markdown.md --dry-run --json

# A genuinely headerless Card 2.0 (explicit opt-out)
agent-lark-reply --chat-id oc_example_chat_001 \
  --format card --no-header --text "plain body" --dry-run --json

printf 'deploy finished' | agent-lark-reply --chat-id oc_example_chat_001 --text-file -
```

Options: `--message-id <om_...>` or `--chat-id <oc_...>` (optional with
`--dry-run`), `--ack-message-id <om_...>` (acks a persisted inbound record
without sending; requires `AGENT_LARK_INBOUND_INBOX_DIR`; exclusive with
`--message-id` / `--chat-id` / `--text` / `--text-file` / `--dry-run`),
`--text` or `--text-file <path|->`, `--format <text|card>`,
`--title <string>`, `--template <color>`, `--no-header`, `--strict`,
`--env-file`, `--no-reaction`, `--done-emoji <type|none>`, `--dry-run`,
`--json`, `--help`. Oversized text is chunked safely on line boundaries; a
titled multi-chunk card appends `(1/N)` to each chunk's header.

`--format card` never silently degrades to a headerless card and never blocks a
real reply: without `--title`, a leading `#`/`##`/`###` heading is auto-promoted
into `header.title` (and stripped from the body whenever body content remains;
for heading-only messages the original heading line is kept as body text so
the card always has a non-empty body), `--no-header` explicitly opts out, and
otherwise (Strategy B never-block fallback) a fallback header title is derived
from the first prose line so delivery succeeds — the result carries a
structured `warnings: [{ code: 'IMPLICIT_TITLE_FALLBACK', ... }]` (printed as a
non-fatal `[warn]` line on stderr) so the calling Agent learns what happened and
can fix its reply habits. The fallback title comes from that first prose line
(UTF-16-safe truncated to ≤ 40 units with `…`); when the first line is inside a
fenced code block or yields empty after stripping, `AGENT_LARK_DEFAULT_TITLE`
(default `通知`, resolved from `--env-file` / `AGENT_ENV_FILE` / the package
root `.env` in that precedence; a non-empty process environment value
overrides the file) is used instead. Pass `--strict` to
restore the old fail-closed `MISSING_CARD_TITLE` contract (rejects `--format
text` / `--no-header`). `AGENT_LARK_DEFAULT_TITLE` is documented in the
Configuration table below.

**Reaction lifecycle** (v0.5.0): when replying to a specific message
(`--message-id`) live, after the reply succeeds the CLI removes the bot's own
working reaction (`FEISHU_ACK_EMOJI`, default `OnIt`) and adds the completion
reaction (`FEISHU_DONE_EMOJI`, default `DONE`). Human reactions are never
removed. The transition is best-effort: a reaction API failure (or a throwing
logger) never rejects and the reply still exits 0. It is skipped for
`--chat-id`, `--dry-run`, `--no-reaction`, and an explicit `--done-emoji`
`none`/`off`/`false` (same skip semantics as `--no-reaction`). Setting
`FEISHU_DONE_EMOJI=none` in config instead removes the working reaction without
adding a done icon. When `workingEmoji === doneEmoji`, one existing app
reaction is kept and only duplicates are removed (a new one is added only when
none exists, and only after a complete paginated listing). If pagination
fails, stalls on a missing/repeated `page_token`, or hits the page cap, the
transition reports `ok: false`; in the same-emoji case it performs no delete or
add.

`--format card` always emits **Feishu Card 2.0** (`schema: "2.0"`,
`config: { wide_screen_mode: true, update_multi: true }`) — there is no Card
1.0 fallback. `parseMarkdownSegments()` deterministically splits the Markdown:

- Fenced code blocks (` ``` ` / `~~~`, matching fence char and length) are kept
  verbatim and never scanned for rules or tables.
- Standalone `---` / `***` / `___` lines become `{ "tag": "hr" }`.
- GitHub-style pipe tables (`header` + alignment delimiter + ≥1 body rows,
  escaped `\|`, CJK and duplicate headers preserved via `col_N` internal names)
  are routed through `renderTableElements()` from the three-tier adaptive
  renderer: `native_table` (≤ 5 columns, short cells), `kv_cards` (long cells)
  or `wide_fallback` (> 5 columns). Malformed pipe blocks stay plain Markdown.
- `--title` / `--template` are card-only and validated fail-closed against the
  official Card 2.0 header templates (`blue` default, `wathet`, `turquoise`,
  `green`, `yellow`, `orange`, `red`, `carmine`, `violet`, `purple`, `indigo`,
  `grey`). `--template` requires `--title`.

### `agent-lark-image` — upload and send an image or Card 2.0 `img` embed

```sh
# Standalone image message (msg_type: "image")
agent-lark-image --image ./report.png --chat-id oc_example_chat_001 --json

# Reply with a Card 2.0 img component + header + Markdown caption
agent-lark-image --image ./chart.png --message-id om_example_msg_001 \
  --mode card --title "Nightly build" --caption "**All green**" --json

# Validate and inspect the planned payload without calling Feishu
agent-lark-image --image ./report.png --chat-id oc_example_chat_001 --dry-run --json
```

Options: `--image <path>` (required; PNG/JPEG/GIF/WebP/BMP, ≤ 10 MB),
`--chat-id <oc_...>` or `--message-id <om_...>`, `--mode <image|card>`,
`--title <string>`, `--caption <string>`, `--env-file`, `--no-reaction`,
`--done-emoji <type|none>`, `--dry-run`, `--json`.
Images are validated by magic bytes before upload and rejected fail-closed.
Image replies to `--message-id` run the same best-effort working→done reaction
transition as `agent-lark-reply` (see above).

#### merge_forward (合并转发) auto-expansion

- **Inbound**: when an authorized, non-duplicate `merge_forward` message passes
  every access-control gate (user allowlist, chat allowlist, group mention
  requirement), the bridge calls Feishu `im.message.get` and expands the
  container's child messages into a clean chronological transcript:
  `[合并转发聊天记录 · N 条]` followed by `[i] <sender> (<type>): <text>` entries,
  with `[image]` / `[file]` / `[card]` placeholders for non-text children.
  The real `im.message.get` contract is honored: a flat `data.items` array
  (root container + all descendants) whose items carry `msg_type`,
  `body.content`, `sender.id` / `sender_type` and `upper_message_id`; the
  tree is rebuilt from `upper_message_id` so depth is real and `maxDepth`
  actually caps nesting. `im.message.get` is **never** called before the gates
  pass, and expansion failures (API error, timeout, empty children) fail
  gracefully — the webhook still delivers `[merge_forward: 展开失败 — <reason>]`
  instead of crashing. Non-zero Feishu API codes are treated as errors, and
  failure reasons are scrubbed of configured secrets before truncation.
- **Safety bounds** (all configurable, fail-closed defaults):
  `AGENT_MERGE_FORWARD_MAX_DEPTH` (3), `AGENT_MERGE_FORWARD_MAX_MESSAGES` (50),
  `AGENT_MERGE_FORWARD_MAX_ITEM_CHARS` (2000),
  `AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS` (12000). The FINAL output string —
  truncation footer included — never exceeds `MAX_TOTAL_CHARS` on any branch.
  An ancestor guard terminates cyclic `upper_message_id` references, all API
  calls share one finite total deadline (`AGENT_MERGE_FORWARD_TIMEOUT_MS`,
  10000) with proper timer cleanup, and truncation is UTF-16-surrogate-safe
  with an explicit `…[已截断]` footer.

#### Bidirectional image channel

- **Inbound**: the bridge parses `image` messages (`{ image_key }`) and `post`
  rich-text `img` nodes. After every access-control gate (user allowlist, chat
  allowlist and group mention requirement) passes, each image is downloaded via
  `im.messageResource.get`, written atomically with mode `0o600` to
  `<AGENT_MEDIA_DIR>/<message_id>_<image_key>.<ext>` (extension sniffed from
  magic bytes; unknown bytes use `.bin`), and pruned by TTL / max file count.
  Forwarded `text` gets one `[image: /abs/path]` line per image (or
  `[image download failed: <image_key> — <reason>]` on failure) and the webhook
  payload carries `attachments: [{ type: "image", image_key, path, bytes, ext }]`
  for both `generic` and `orca-inbound`.
- **Outbound**: `uploadImage()` uploads a local image via `im.image.create`
  (size and magic-byte validated) and returns its `image_key`;
  `sendImageMessage()` sends either a standalone `image` message or a Card 2.0
  message with `buildImageElement({ img_key, alt, mode: "fit_horizontal", preview: true })`.
- **Decision cards**: `DecisionRequest` accepts an optional `images` array
  (≤ 5 × `{ img_key: "img_...", alt? }`, unknown fields rejected fail-closed)
  rendered above the decision buttons on live and locked cards.
- **Safety**: `message_id` / `image_key` are strictly allowlisted
  (`[A-Za-z0-9._-]`, no `..`), downloads are capped by `AGENT_MEDIA_MAX_BYTES`
  (default 10 MB) while streaming, and `AGENT_MEDIA_TTL_MS` (default 24h) /
  `AGENT_MEDIA_MAX_FILES` (default 200) bound the media cache on disk.

### `agent-lark-table` — render and send an adaptive Card 2.0 table

```sh
# Inspect the resolved layout mode without calling Feishu
agent-lark-table --table examples/table-native-metrics.json --dry-run --json
agent-lark-table --table examples/table-long-comparison.json --dry-run --json
agent-lark-table --table examples/table-wide-matrix.json --dry-run --json

# Send a table card to a chat
agent-lark-table --table examples/table-native-metrics.json --chat-id oc_example_chat_001 --json

# Wide tables: upload a local PNG and embed it as a zoomable wide_image
agent-lark-table --table examples/table-wide-matrix.json \
  --image ./matrix.png --chat-id oc_example_chat_001 --title "容量矩阵" --json
```

Options: `--table <path|->`, `--chat-id <oc_...>` or `--message-id <om_...>`
(required unless `--dry-run`), `--title <string>`, `--mode <auto|native_table|kv_cards|wide_fallback>`,
`--image <path>` (uploaded via `uploadImage()` and attached as `wide_image` for
`wide_fallback` tables only), `--env-file`, `--dry-run`, `--json`.

The resolved `mode` is automatic by default:
`mode: "auto"` with `> 5` columns → `wide_fallback`; otherwise any cell
containing `\n` or exceeding `32` visual units → `kv_cards`; otherwise
`native_table`. `TableSpec` is validated fail-closed (unknown fields rejected).

`DecisionRequest` also accepts an optional `tables` array (max 3 `TableSpec`s
per card), rendered after `summary` / `images` and above the decision controls;
locked cards render the same tables with zero interactive components.

### `agent-lark-bridge` — resident long-connection bridge

```sh
node bin/agent-lark-bridge.mjs
```

Handles `im.message.receive_v1` forwarding and `card.action.trigger` card
decisions over one WebSocket connection.

## SDK API

```js
import {
  normalizeDecisionRequest,
  renderDecisionCard,
  HitlRequestStore,
  createCardActionHandler,
  loadConfig,
  forwardWebhook,
} from 'agent-lark-ui';

const request = normalizeDecisionRequest({
  request_id: 'req_release_001',
  source_bot: 'assistant',
  kind: 'approval',
  title: '批准发布 v1.2.0',
  summary: '发布前检查已通过，等待你的批准。',
  detail_markdown: '### 变更摘要\n- ...',
});

const cardJson = renderDecisionCard(request); // Feishu Card 2.0 JSON

import { resolveTableLayoutMode, renderTableCard } from 'agent-lark-ui';

const tableSpec = {
  title: '本周发布指标',
  columns: [
    { name: 'service', display_name: '服务' },
    { name: 'status', display_name: '状态', data_type: 'options' },
  ],
  rows: [
    { service: 'api-gateway', status: { text: '正常', color: 'green' } },
  ],
};

resolveTableLayoutMode(tableSpec); // 'native_table' | 'kv_cards' | 'wide_fallback'
const tableCard = renderTableCard(tableSpec); // standalone Card 2.0 JSON
```

Key exports:

- Protocol: `PROTOCOL_VERSION`, `LEGACY_PROTOCOL_VERSION`, `SUPPORTED_PROTOCOLS`,
  `validateDecisionRequest`, `assertValidDecisionRequest`,
  `normalizeDecisionRequest`, `buildActionValue`, `parseActionValue`
- Rendering: `renderDecisionCard`, `renderProcessingDecisionCard`,
  `renderResolvedDecisionCard`, `renderExpiredDecisionCard`, `headerTemplateFor`,
  `buildImageElement`
- Image channel: `detectImageExtension`, `sanitizeMediaSegment`,
  `downloadMessageImage`, `pruneMediaDir`, `inspectImageFile`, `uploadImage`,
  `sendImageMessage`, `buildImageCard`, `parseImageSendArgs`, `MediaError`,
  `ImageSendError`, `DEFAULT_MEDIA_MAX_BYTES`, `MAX_UPLOAD_BYTES`,
  `DEFAULT_MEDIA_TTL_MS`, `DEFAULT_MEDIA_MAX_FILES`
- Adaptive button layout: `measureVisualWidth`, `resolveButtonLayoutMode`
  (`'horizontal' | 'vertical' | 'row_split'`), `shouldStackButtonsVertically`,
  `HORIZONTAL_BUTTON_MAX_COUNT` (`2`),
  `HORIZONTAL_BUTTON_MAX_VISUAL_WIDTH` (`20`),
  `MOBILE_BUTTON_MAX_VISUAL_WIDTH` (`28`)
- Adaptive table renderer: `NATIVE_TABLE_MAX_COLUMNS` (`5`),
  `NATIVE_TABLE_MAX_CELL_VISUAL_WIDTH` (`32`), `normalizeTableSpec`,
  `assertValidTableSpec`, `validateTableSpec`, `resolveTableLayoutMode`
  (`'native_table' | 'kv_cards' | 'wide_fallback'`), `renderTableElements`,
  `renderTableCard`, `sendTableCard`, `parseTableSendArgs`, `TableSpecError`,
  `TableSendError`, `TABLE_MODES`, `TABLE_OPTION_COLORS`
- State: `HitlRequestStore` (lifecycle states, `invalidate` / `cancel` /
  `invalidateSuperseded`, `DEFAULT_PROCESSING_LEASE_MS`, stale-processing
  recovery)
- Callback: `createCardActionHandler`
- Bridge & config: `startBridge`, `createIncomingHandler`, `loadConfig`,
  `describeConfig`
- Webhook adapters: `forwardWebhook`, `formatWebhookPayload`,
  `resolveWebhookAdapter`, `buildIncomingMessagePayload`, plus the
  `agent-lark-ui/adapters/orca-inbound` subpath
- Safe blocks & templates: `BLOCKS_SCHEMA`, `validateBlocks`,
  `renderBlocksToElements`, `registerTemplate`, `getTemplate`,
  `listTemplates`, `compileTemplate`
- Channels: `CHANNEL_INTERFACE_VERSION`, `CHANNEL_SLOTS`,
  `defineChannelAdapter`, `assertChannelAdapter`, `createChannelRegistry`,
  `createFeishuChannel`
- Local MCP: `MCP_TOOLS`, `createMcpServer`, `runMcpStdio`

## Webhook adapters

Set `AGENT_WEBHOOK_FORMAT`:

- `generic` *(default)* — posts the clean structured `agent_hitl_v1` event.
  Card decisions include `event_type`, `protocol`, `request_id`, `source_bot`,
  `goal_id`, `item_id`, `choice_id`, `choice_label`, `choice_payload`,
  `input_text`, `operator_open_id`, `event_id`, `triggered_at`.
- `orca-inbound` — augments card decisions with `sender_open_id`, `chat_id`,
  `message_id`, `root_id` and a readable `text` summary, and maps incoming
  messages to the flat pick-field shape. All structured `agent_hitl_v1` fields
  remain present.
- Inbound messages with downloaded images include `attachments: [{ type,
  image_key, path, bytes, ext }]` alongside `text` lines like
  `[image: /abs/path/file.png]`; both formats carry them.
- **At-least-once delivery with retries**: transient failures (network/transport
  errors, HTTP `429` and HTTP `5xx`) are retried with bounded exponential
  backoff (`WEBHOOK_MAX_RETRIES`, default `2` → up to 3 total attempts; `0`
  disables retries, accepted range `0..5`). Other `4xx` responses fail
  immediately without retry.
- Every attempt for the same logical event carries the same stable
  `Idempotency-Key` request header — inbound messages derive it from
  `message_id`/`event_id`; HITL card actions use the strict logical decision
  identity `hitl:<request_id>` (never `event_id`), so a retry click after
  rollback to `pending` — even with a brand-new `event_id` — reuses the exact
  same key and cannot repeat upstream side effects that already landed. Because
  a retry is sent after an unacknowledged attempt, a logical event may be
  delivered more than once; receivers MUST deduplicate on `Idempotency-Key`.
- Inbound `im.message.receive_v1` dedupe keys are released when all retries are
  exhausted without acknowledgement, so a subsequent legitimate Feishu
  redelivery can still recover the message. Card-action failures roll the
  request back to `pending` and restore a retryable card.
- Error messages and retry logs never include the full webhook URL, credentials
  or raw error-body secrets: the full response body is scrubbed before the
  300-character snippet is truncated, covering short query tokens,
  percent-encoded path/query forms, URL userinfo and equivalent encoding
  variants (any mixed percent hex case at arbitrary escape count, matched
  linearly; `encodeURIComponent(decoded)`; `+`/`%20` interchange). Raw fetch errors are never attached as `WebhookError.cause`.

## Configuration

| Variable | Purpose |
| --- | --- |
| `LARK_APP_ID` / `FEISHU_APP_ID` | App ID (either name works; `LARK_*` preferred). |
| `LARK_APP_SECRET` / `FEISHU_APP_SECRET` | App Secret. |
| `AGENT_WEBHOOK_URL` | Required for the bridge; POST target for events and decisions. |
| `AGENT_WEBHOOK_FORMAT` | `generic` (default) or `orca-inbound`. |
| `WEBHOOK_MAX_RETRIES` | Retries for transient webhook failures (network errors, HTTP `429`/`5xx`); integer `0..5`, default `2` (0 disables retries). |
| `ALLOWED_USER_IDS` | Fail-closed comma-separated operator `open_id` allowlist (`FEISHU_ALLOWED_OPEN_IDS` fallback). |
| `ALLOWED_CHAT_IDS` | Optional chat allowlist; empty allows all chats. |
| `AGENT_GROUP_REQUIRE_MENTION` | Group messages must mention the bot (default `true`). |
| `FEISHU_ACK_EMOJI` / `AGENT_ACK_EMOJI` | Working reaction added by the bridge on accepted messages (default `OnIt`; `none`/`off`/`false` disables). |
| `FEISHU_DONE_EMOJI` / `AGENT_DONE_EMOJI` | Completion reaction after a `--message-id` reply (default `DONE`; `none`/`off`/`false` disables). |
| `AGENT_TARGET_LABEL` | Target label on processing / retry cards (default `Agent`). |
| `AGENT_LARK_TIMEZONE` | Optional IANA timezone for timestamps displayed on decision cards (e.g. `Asia/Shanghai`); defaults to the host local timezone. Persisted store timestamps stay UTC ISO-8601; invalid values fall back to host local time. |
| `AGENT_LARK_DEFAULT_TITLE` | Fallback Card 2.0 header title for `agent-lark-reply --format card` replies that have neither `--title` nor a leading heading (default `通知`); an invalid value falls through to `通知`.
| `AGENT_HITL_STORE` | Decision store path (default `.runtime/hitl-requests.json`). |
| `AGENT_MEDIA_ENABLED` | Download inbound message images (default `true`). |
| `AGENT_MEDIA_DIR` | Media cache directory (default `.runtime/media`). |
| `AGENT_MEDIA_MAX_BYTES` / `MEDIA_MAX_BYTES` | Max inbound download size in bytes (default `10485760` = 10 MB). |
| `AGENT_MEDIA_UPLOAD_MAX_BYTES` | Max outbound upload size in bytes (default `10485760` = 10 MB). |
| `AGENT_MEDIA_TTL_MS` / `MEDIA_TTL_MS` | Media cache TTL in ms (default `86400000` = 24h). |
| `AGENT_MEDIA_MAX_FILES` / `MEDIA_MAX_FILES` | Max cached media files (default `200`). |
| `AGENT_MERGE_FORWARD_MAX_DEPTH` | merge_forward nesting depth cap (default `3`). |
| `AGENT_MERGE_FORWARD_MAX_MESSAGES` | Max expanded leaf messages (default `50`). |
| `AGENT_MERGE_FORWARD_MAX_ITEM_CHARS` | Per-message char cap (default `2000`). |
| `AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS` | Whole transcript char cap — the final delivered string, footer included, never exceeds it (default `12000`). |
| `AGENT_MERGE_FORWARD_TIMEOUT_MS` | Total deadline shared by all expansion API calls (default `10000`). |
| `AGENT_LARK_INBOUND_INBOX_DIR` | Opt-in durable inbound inbox directory. Unset keeps today's direct-forward path. |
| `AGENT_LARK_INBOUND_COALESCE_MS` | Same-chat burst window in ms (default `1500` when the inbox is on; `0` disables coalescing). |
| `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` | End-to-end ACK timeout in ms (default `60000`; `0` disables retry). |
| `AGENT_LARK_INBOUND_MAX_RETRIES` | Additional dispatch attempts after the first (default `5`; `0` = one attempt). |
| `AGENT_LARK_INBOUND_SWEEP_MS` | Watermark sweep interval in ms (default `60000`; `0` disables `im.message.list`). |
| `AGENT_LARK_INBOUND_RETENTION_MS` | Acked-record GC window in ms (default `86400000`; `0` retains everything). |
| `AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS` | First-cursor look-back in ms (default `86400000`; `0` = newer-than-start only). |
| `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES` | Max `im.message.list` pages per chat per sweep (default `20`; `0` = unbounded). |
| `AGENT_ENV_FILE` | Explicit env file path (legacy `FEISHU_BRIDGE_ENV_FILE` / `FEISHU_ENV_FILE` accepted). |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` \| `silent`. |

## Repository layout

```text
agent-lark-ui/
├── bin/
│   ├── agent-lark-bridge.mjs     # resident WSClient bridge
│   ├── agent-lark-image.mjs      # upload + send image / Card 2.0 img CLI
│   ├── agent-lark-reply.mjs      # text / Card 2.0 Markdown reply CLI
│   ├── agent-lark-send.mjs       # send a DecisionRequest as Card 2.0
│   ├── agent-lark-mcp.mjs        # local stdio MCP server entrypoint
│   └── agent-lark-table.mjs      # three-tier adaptive table Card 2.0 CLI
├── skills/agent-lark-ui/
│   ├── SKILL.md                  # concise progressive-disclosure index
│   └── references/               # drift-locked 8 template + blocks schemas
├── src/
│   ├── mcp-server.mjs            # zero-dependency stdio JSON-RPC MCP server
│   ├── channels/
│   │   ├── index.mjs             # thin ChannelAdapter contract + registry
│   │   └── feishu.mjs            # Feishu implementation of channel methods
│   ├── hitl-protocol.mjs         # agent_hitl_v1 schema + legacy alias
│   ├── hitl-card.mjs             # Card 2.0 adaptive renderer + img helper
│   ├── table-card.mjs            # three-tier adaptive TableSpec renderer
│   ├── table-send.mjs            # table CLI implementation + sendTableCard
│   ├── hitl-store.mjs            # atomic cross-process hot-sync store
│   ├── hitl-callback.mjs         # fast-ACK card.action.trigger engine
│   ├── decision-send.mjs         # send CLI implementation
│   ├── reply.mjs                 # reply CLI implementation
│   ├── media.mjs                 # image sniffing, download, upload, cache prune
│   ├── image-send.mjs            # image CLI implementation + Card 2.0 img card
│   ├── reactions.mjs             # best-effort working→done reaction helpers
│   ├── bridge.mjs                # WSClient wiring + inbound handler
│   ├── config.mjs                # .env parsing + validation
│   ├── messages.mjs / dedupe.mjs / logger.mjs / sdk.mjs
│   ├── merge-forward.mjs          # merge_forward transcript expansion (UX-003)
│   ├── adapters/
│   │   ├── webhook.mjs           # generic webhook transport + registry
│   │   └── orca-inbound.mjs      # optional pick-field adapter
│   └── index.mjs                 # public exports
├── test/                         # node:test suites
├── docs/
│   ├── protocol.md               # full protocol, callback and rollout spec
│   └── card-previews.md          # generated Card 2.0 JSON previews
├── examples/                     # synthetic DecisionRequest + TableSpec + reply Markdown
├── scripts/check-leaks.mjs       # deterministic zero-leak audit
├── .env.example
├── LICENSE
└── README.md
```

## Tests

```sh
npm test
npm run check:leaks
```

The suite uses Node's built-in `node:test` runner and covers protocol validation
(including optional option `description` / `button_label`), Card 2.0 rendering
and the desktop/mobile three-tier adaptive button layout (`horizontal` flow for
`<= 2` short labels; `vertical` `width: "fill"` for `3-4` options or 21–28u
labels; A1 `row_split` left-markdown/right-short-button rows for any
`description` or labels > 28u; `select_static` for `> 4`), atomic store
transitions and cross-process hot-sync, fast-ACK timing (<200ms against a 5s
webhook), rollback/retry, strict Feishu callback responses, webhook adapters,
both CLIs, the bidirectional image channel (magic-byte sniffing, path-traversal
rejection, download caps, TTL/max-file pruning, inbound `image` / `post` `img`
parsing, attachment forwarding, `DecisionRequest.images[]`, `agent-lark-image`
dry-run and Card 2.0 `img` send), the three-tier adaptive table renderer
(`TableSpec` validation, `5`-column / `32`-unit thresholds, native `table` with
`options` pills, `kv_cards` zero-scroll summaries, `wide_fallback` notice and
zoomable `wide_image`), `DecisionRequest.tables[]`, `agent-lark-table`
dry-run/send flows, the Card 2.0 reply Markdown segmenter (fenced code blocks,
`---`/`***`/`___` → `hr`, pipe tables → native table / kv cards / wide
fallback, escaped pipes, alignment, duplicate + CJK headers, malformed blocks,
`--title`/`--template` fail-closed validation and `--dry-run`) and all examples
(including `examples/long-options-row-split.json`, the three
`examples/table-*.json` specs and `examples/reply-card2-markdown.md`). Slice 2
adds local stdio MCP server tests (initialize/ping/tools, strict argument
validation, partial-chunk framing, secret scrubbing), the progressive-disclosure
Skill drift-lock test, and channel adapter contract/Feishu wrapper tests.

## License

MIT © 2026 JustinIanAI
