# agent-lark-ui

Feishu / Lark human-in-the-loop decision UI toolkit for AI agents: adaptive
Card 2.0 decision cards, adaptive buttons and tables, CLI senders, a WebSocket
bridge, and a local stdio MCP server.

- Repository: <https://github.com/JustinIanAI/agent-lark-ui>
- Releases: <https://github.com/JustinIanAI/agent-lark-ui/releases>

## Why this exists — Human-Centered Information Presentation

Agent output arrives as plain chat text: decisions get lost between lines,
long messages raise parsing cost, and nothing guides the reader to the
decision that needs an answer. `agent-lark-ui` applies one five-layer
vocabulary to the problem, and every layer is grounded in a capability that
already ships in `v1.2.2`.

| Layer | English | Chinese | Grounding in shipped `v1.2.2` capability |
| --- | --- | --- | --- |
| Problem | Attention Fragmentation | 注意力碎片化 | Agent output scatters decisions across plain-text lines and lost threads |
| Theory | Extraneous Cognitive Load | 外在认知负荷 | Unstructured long messages and flat tables raise reading and parsing cost |
| Design means | Attentional Guidance | 注意力引导 | Card 2.0 header/body hierarchy, three-tier adaptive buttons, semantic tables, eight templates, fast-ACK reaction, feed de-duplication |
| Design goal | Attentional Focus | 注意力聚焦 | Deterministic Compositional UI Runtime (`src/ui-composer.mjs`, `src/im-capability.mjs`, `src/card-budget.mjs`, `src/feed-dedup.mjs`) and Durable Inbound Delivery (`v1.2.2`) |
| Overall philosophy | Human-Centered Information Presentation | 以人为中心的信息呈现 | MCP server + CLI + bridge present decisions, status and receipts as structured UI |

- **Attention Fragmentation** is the problem: an agent's decision request, status
  and receipt are scattered across plain-text chat lines and lost threads.
  `agent-lark-send` turns one `DecisionRequest` into a structured **Card 2.0**
  card instead of prose.
- **Extraneous Cognitive Load** is the theory: unstructured long messages and
  flat tables raise the reading and parsing cost. The adaptive table renderer
  and semantic blocks format evidence deterministically.
- **Attentional Guidance** is the design means: Card 2.0 header/body hierarchy,
  three-tier adaptive buttons, semantic tables, the eight built-in templates,
  fast-ACK reactions and feed de-duplication steer the reader to the choice.
- **Attentional Focus** is the design goal: the deterministic Compositional UI
  Runtime (`src/ui-composer.mjs`, `src/im-capability.mjs`,
  `src/card-budget.mjs`, `src/feed-dedup.mjs`) plus Durable Inbound Delivery
  (`v1.2.2`, `src/inbound-inbox.mjs`) keep decisions and replies ordered.
- **Human-Centered Information Presentation** is the overall philosophy: the
  MCP server, the seven CLI bins (the unified `agent-lark-ui` dispatcher plus
  the six entrypoints) and the resident bridge present every decision, status
  and receipt as structured UI.

## Unreleased

- **Fullwidth-pipe table nudge**: Card replies and decision
  `summary`/`detail_markdown` fields now emit a non-blocking
  `FULLWIDTH_PIPE_PSEUDO_TABLE` warning for hand-built fullwidth-bar
  pseudo-tables, pointing to a narrow ASCII GFM pipe table or
  `request.tables[]` (`TableSpec`); see
  [`docs/cases/fullwidth-pipe-pseudo-table.md`](docs/cases/fullwidth-pipe-pseudo-table.md).

## What ships in v1.2.2

- **Card 2.0** decision cards for `approval`, `single_choice` and
  `action_trigger` requests, with three-tier adaptive buttons and semantic
  tables (`native_table`, `kv_cards`, `wide_fallback`).
- **Eight built-in templates**: `pr-review`, `contract-change`,
  `tech-decision`, `execution-blocked`, `info-request`,
  `resource-coordination`, `risk-authorization`, `release-approval`.
- **Compositional UI Runtime**: deterministic composition
  (`src/ui-composer.mjs`), capability profiles (`src/im-capability.mjs`),
  card budgets (`src/card-budget.mjs`), the unified L4 pipeline
  (`src/l4-pipeline.mjs`: validate → compose → guarded render/fold → budget →
  Card 2.0) across all eight built-in templates, external templates and raw
  block surfaces, and feed de-duplication (`src/feed-dedup.mjs`). Every stage
  reads limits from `FEISHU_CARD_V2_PROFILE` (or a supplied profile); stage
  exceptions degrade to a valid Card 2.0 fallback element with a sanitized
  `L4_PIPELINE_FALLBACK` warning (`stage` `validate|compose|render|budget`)
  and never throw out of compile/render. Warnings propagate through compile
  results using the frozen warning-key whitelist.
- **`UX-007` / `UX-008` / `UX-009` card defaults**: Card 2.0 config is
  `{ width_mode: 'fill', update_multi: true }` on every emitter (no
  `wide_screen_mode`); UX-009 "a table is a table" splits the IM-agnostic
  `TableSpec` from the lower-layer `ImCapabilityProfile.table`
  (`native_table_supported: true`, `width_strategy: 'px_scroll'`,
  `column_px_bounds: { min: 100, max: 260 }`,
  `freeze_first_column: { supported: true, auto_min_columns: 3 }`,
  `pagination: { supported: true, default_page_size: 10, max_page_size: 10 }`,
  `row_height: 'auto'`, `row_max_height: null`, `header_lines: 2`,
  `cell_rich_text: 'lark_md'`,
  `hard_limits: { max_columns: 50, max_rows: 100, max_tables_per_card: 5,
  disallow_code_fence: true }`). Ordinary medium/long text stays a native
  table; `kv_cards` is only used for explicit `mode: "kv_cards"`, profiles
  with `native_table_supported: false`, or hard-limit violations (> 50 columns,
  > 100 rows, > 5 tables per card, code fence). Auto columns map visual width
  into px bounds (`px_scroll`), `percent_fit` keeps the `UX-008` damped
  weights and largest-remainder percentages, and `auto` leaves widths to the
  client; explicit widths stay verbatim. `freeze_first_column` auto-enables at
  3+ columns (explicit boolean override; profile `supported: false` forces
  false); markdown tables default to `lark_md` rich cells while a
  `plain_text` profile strips bare backticks; `row_max_height` is omitted by
  default (no `120px` cap); `metric_row` uses weighted `bisect`/`trisect`
  columns; `img` elements carry `scale_type: 'fit_horizontal'` alongside
  `mode`; long replies (`format: 'card'`) fold fenced code/appendix sections
  over 2048 UTF-8 bytes into collapsible panels (`LONG_REPLY_BLOCK_FOLDED`),
  pack chunks to the 28,672-byte card budget without the 8,000-char default
  cap, and degrade pathological over-budget cards with
  `CARD_PAYLOAD_OVER_BUDGET`.
- **Card fidelity & store readback (Wave 3.5)**: `pr-review` adds structured
  `review_rounds[]` (auto-aggregated five-column `review_round_matrix` with
  sum-consistent summary prose and safe links), `plan_summary` and
  `change_highlights[]` (collapsible details) plus deterministic
  `LOW_SIGNAL_SUMMARY` warnings propagated through compile, CLI JSON/stderr
  and MCP; semantic header `--intent success|info|warning|error` (mapped via
  `ImCapabilityProfile.intent_header_templates`, overriding explicit
  `--template`/`headerTemplate` with `INTENT_OVERRIDES_HEADER_TEMPLATE`);
  option `recommended: true` first-wins primary highlight; mobile
  `row_split` button copy attenuation over 28 visual units while preserving
  callback `choice_id`; canonical Store resolution (`resolveHitlStorePath`)
  with post-write readback verification and fail-closed orphan-card locking
  (`STORE_PERSIST_FAILED` / `STORE_READBACK_FAILED`).
- **Inbound context and topic batching**: every derived inbound payload and
  inbox record carries additive `context_hint` (`has_explicit_mention`,
  `thread_root_id`, `related_request_id`); opt-in
  `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` partitions fresh and requeued
  messages by trimmed thread root for dispatch and consumer peek/claim while
  ACK stays by `message_id` (default `false` keeps chat-level batching).
- **Durable Inbound Delivery** (`v1.2.2`): opt-in local inbox
  (`src/inbound-inbox.mjs`) with per-chat coalescing, immutable revision files,
  idempotent dispatch and acknowledgement, and the Doorbell + Pull/Ack drain
  (`agent-lark-ui inbox pull|ack`) backed by shared-lease all-or-nothing
  claims, lease-fenced ACKs and bounded revision retention (newest two per
  record by default, with active leases deferred).
- **MCP server**: local stdio JSON-RPC server exposing fourteen tools:
  the decision tools, `wait_for_decision` for pure-local polling of a local
  decision, and `peek_inbound_inbox`, `claim_inbound_batch` and
  `ack_inbound_messages` for the local durable inbox (same semantics as
  `agent-lark-ui inbox pull|ack`). `send_decision_card` supports opt-in
  `feed_dedup` (same suppression/coalescing semantics as the CLI), optional
  `intent` (success/info/warning/error mapped to a Card 2.0 header color),
  and keeps subtraction-default parity: omitted `allow_input` normalizes to
  `false` and template-provided recommended `style: 'primary'` options are
  never reordered or rewritten; option `recommended: true` highlights the
  first flagged option as `primary` without reordering.
- **Reliability**: error/log output uses a closed error whitelist
  (`name`, `message`, `status`, `code`, `feishu_code`) plus secret and
  Authorization/Bearer scrubbing; inbox dispatch and dead-letter logs are
  structured (`inbound_dispatch`, `inbound_dead_letter`); history sweep
  `start_time` is floored to Unix seconds while cursors stay in milliseconds;
  the webhook `User-Agent` is derived from `package.json`
  (`agent-lark-ui/<package version>`); and concurrent HITL store binds
  converge without losing processing records or terminal states.
- **Local HITL loop (`--local-hitl`)**: `agent-lark-bridge --local-hitl` (or
  `AGENT_HITL_LOCAL_ONLY=1`) commits card clicks directly to the shared local
  `AGENT_HITL_STORE` without `AGENT_WEBHOOK_URL`; pair it with MCP
  `wait_for_decision` for a zero-webhook click loop (inbound message forwarding
  still needs a valid webhook).
- **Optional `FEISHU_DOMAIN=feishu|lark`**: defaults to `feishu`
  (`sdk.Domain.Feishu`, `open.feishu.cn`); set `lark` for international Lark
  (`sdk.Domain.Lark`, `open.larksuite.com`).
- **CLI**: seven bins — the unified `agent-lark-ui` dispatcher (subcommands
  `init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`, `inbox`,
  `help`) and `agent-lark-send`, `agent-lark-reply`, `agent-lark-bridge`,
  `agent-lark-image`, `agent-lark-table`, `agent-lark-mcp`.
- **Onboarding helpers**: `agent-lark-ui init` (safe atomic `0600` env file),
  `agent-lark-ui doctor` (presence-only read-only diagnostics) and
  `agent-lark-ui setup --client codex|claude|cursor` (MCP client config and
  optional skill install).
- A bidirectional image channel, `merge_forward` expansion, a best-effort
  reaction lifecycle, and a resident WebSocket bridge.

## Install

Install the published `v1.2.2` release from the npm registry:

1. **One-off run with `npx`** (no global install):

   ```sh
   npx --yes --package agent-lark-ui -- agent-lark-send --help
   ```

2. **Global install from the npm registry**:

   ```sh
   npm install -g agent-lark-ui
   agent-lark-send --help
   ```

3. **Tag-tarball fallback** (if you prefer a pinned GitHub tag archive):

   ```sh
   npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz -- agent-lark-send --help
   npm install -g https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz
   ```

4. **Clone** (for contributors and running the test suite):

   ```sh
   git clone --branch v1.2.2 https://github.com/JustinIanAI/agent-lark-ui.git && cd agent-lark-ui && npm install && npm test
   ```

On Node.js 26+, `npx` itself runs under Node and can intercept `--env-file`
before the package bin starts. Keep `--` between the package spec and the bin
name as shown above, or use a global/local install or
`AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` instead. For example,
`npx --yes --package agent-lark-ui -- agent-lark-ui doctor --env-file /absolute/path/to/agent-lark-ui.env`
delivers `--env-file` to `agent-lark-ui`, not to the `npx` launcher.

Upgrade with `npm install -g agent-lark-ui@latest` (or reinstall a newer tag
tarball) and restart long-running processes; uninstall with
`npm uninstall -g agent-lark-ui`. See
[`docs/QUICKSTART.md`](docs/QUICKSTART.md) for the full upgrade and uninstall
steps.

## Configure the env file

`AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` works for every
entrypoint: CLI, MCP and bridge. Every bin also accepts
`--env-file /absolute/path/to/agent-lark-ui.env`; an explicit flag wins over
`AGENT_ENV_FILE`.

- Unified resolution order: explicit `--env-file` → `AGENT_ENV_FILE` →
  `FEISHU_ENV_FILE` → legacy `FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` (when it
  exists) → legacy `<package-root>/.env`. Missing optional candidates are
  skipped, and non-empty process environment values win over file values.
- `--env-file` is accepted by `agent-lark-send`, `agent-lark-reply`,
  `agent-lark-table`, `agent-lark-image`, `agent-lark-bridge`,
  `agent-lark-mcp` and `agent-lark-ui` (global option before the
  subcommand). `agent-lark-bridge` and `agent-lark-mcp` also accept
  `--version`/`-v` and `--help`/`-h`.
- A `.env` file in the current working directory is read after the explicit
  flag and env variables; keep real credentials in an operator-owned file
  outside repositories and pass it with `AGENT_ENV_FILE` or `--env-file`.
- Optional helpers: `agent-lark-ui init` creates a `0600` env file atomically
  (flags or interactive prompts; `--dry-run`, `--force`, `--json`),
  `agent-lark-ui doctor` runs presence-only, read-only checks (`--json`,
  optional `--live` tenant token probe) and `agent-lark-ui setup --client
  codex|claude|cursor` writes MCP client configuration (optional
  `--install-skill`).
- `.env.example` ships inside the package. Copy the template from the
  installed package and lock it down:

  ```sh
  cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env
  chmod 600 /absolute/path/to/agent-lark-ui.env
  ```

Fill in `LARK_APP_ID` (or `FEISHU_APP_ID`), `LARK_APP_SECRET` (or
`FEISHU_APP_SECRET`), `AGENT_WEBHOOK_URL` (required by the bridge) and
`ALLOWED_USER_IDS` (fail-closed allowlist). Optionally set `FEISHU_CHAT_ID`
(fallback `LARK_CHAT_ID`) as the default chat id; an explicit `--chat-id`
always wins. Never commit the env file, and keep its permissions at
`chmod 600`.

## Five-minute quick start

Preview a Card 2.0 decision card offline (`--dry-run` sends nothing to Feishu
and needs no network):

```sh
agent-lark-send --request - --dry-run --json <<'JSON'
{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
JSON
```

Send the same card to a chat:

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'
{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
JSON
```

Preview a table card:

```sh
agent-lark-table --table - --dry-run --json <<'JSON'
{"title":"Example metrics","columns":[{"name":"service","display_name":"Service"},{"name":"status","display_name":"Status"}],"rows":[{"service":"api","status":"ok"}]}
JSON
```

Start the resident bridge (it requires `AGENT_WEBHOOK_URL`; add
`--local-hitl` for a card-click loop that commits locally without a webhook):

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-bridge
```

Or, for a zero-webhook local loop, start `agent-lark-bridge --local-hitl`
(or set `AGENT_HITL_LOCAL_ONLY=1`), send a decision card through
`agent-lark-mcp` (`send_decision_card`), and await the click with the
`wait_for_decision` tool; the same shared store resolves via
`AGENT_HITL_STORE`. Set `FEISHU_DOMAIN=lark` for international Lark
(`open.larksuite.com`); the default `feishu` uses `open.feishu.cn`.

Drain the optional durable inbound inbox locally (no Feishu credentials are
needed when `AGENT_LARK_INBOUND_INBOX_DIR` is configured; the gateway stays a
Doorbell and its idempotency keys do not rotate):

```sh
agent-lark-ui inbox pull --peek --json
agent-lark-ui inbox pull --claim --chat-id oc_example_chat_001 --limit 1 --json
agent-lark-ui inbox ack --message-id om_example_inbound_001 --lease-id lease_example_001 --json
```

The unified CLI wraps onboarding and the existing bins:

```sh
agent-lark-ui init --env-file /absolute/path/to/agent-lark-ui.env
agent-lark-ui doctor --env-file /absolute/path/to/agent-lark-ui.env
agent-lark-ui setup --client codex --env-file /absolute/path/to/agent-lark-ui.env --install-skill --dry-run
```

For a global install, the shipped sample files resolve from the installed
package root, for example
`--request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json"`
or `--table "$(npm root -g)/agent-lark-ui/examples/table-native-metrics.json"`.

Start here:

- [`docs/QUICKSTART.md`](docs/QUICKSTART.md) — install, Feishu permissions,
  `.env`, dry-run, first live send, bridge, limitations and troubleshooting.
- [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) — Codex CLI, Claude Code,
  Cursor and generic stdio MCP clients, skill installation, persistent bridge.
- [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md) — copy-pasteable
  prompts for a human and for an agent.
- [`docs/permissions/feishu-minimal-send.json`](docs/permissions/feishu-minimal-send.json)
  — minimal outbound message-send permission template.
- [`docs/permissions/feishu-full-bridge.json`](docs/permissions/feishu-full-bridge.json)
  — full-bridge permission template.

## Documentation map

| Document | Purpose |
| --- | --- |
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | Operator quickstart from install to first live card and the bridge |
| [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) | MCP client configuration, skill install, persistent bridge operation |
| [`docs/AGENT-ONBOARDING.md`](docs/AGENT-ONBOARDING.md) | Safe human/agent onboarding prompts |
| [`docs/permissions/feishu-minimal-send.json`](docs/permissions/feishu-minimal-send.json) | Importable minimal Feishu scope template |
| [`docs/permissions/feishu-full-bridge.json`](docs/permissions/feishu-full-bridge.json) | Importable full-bridge Feishu scope template |
| [`docs/protocol.md`](docs/protocol.md) | Full wire protocol, callback and rollout specification |
| [`docs/card-previews.md`](docs/card-previews.md) | Generated Card 2.0 JSON previews |
| [`skills/agent-lark-ui/SKILL.md`](skills/agent-lark-ui/SKILL.md) | Progressive-disclosure routing index for agents |
| [`CHANGELOG.md`](CHANGELOG.md) | Release history |

## CLI reference

| Bin | Purpose |
| --- | --- |
| `agent-lark-ui` | Unified dispatcher with subcommands `init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`, `inbox` and `help`; `inbox pull` previews or claims local durable inbox groups and `inbox ack` acknowledges message ids idempotently |
| `agent-lark-send` | Send or preview a `DecisionRequest` as Card 2.0; compile built-in and external templates; manage lifecycle and execution receipts |
| `agent-lark-reply` | Send or reply with text or Card 2.0 Markdown (prefer `--text-file <path>` or stdin `--text-file -` for multi-line replies; isolates CommonMark fences and emits non-blocking v1.2.2 format warnings), with optional working→done reaction transition |
| `agent-lark-bridge` | Resident WebSocket long-connection bridge for `im.message.receive_v1` forwarding and `card.action.trigger` callbacks |
| `agent-lark-image` | Upload and send an image message or Card 2.0 `img` embed |
| `agent-lark-table` | Render and send a three-tier adaptive Card 2.0 table |
| `agent-lark-mcp` | Local stdio MCP server entrypoint (newline-delimited JSON-RPC 2.0) |

Every bin accepts `--version`/`-v` (alone) and `--help`/`-h`, printing usage or
the package version from `package.json`. `agent-lark-send`,
`agent-lark-reply`, `agent-lark-image`, `agent-lark-table`,
`agent-lark-bridge`, `agent-lark-mcp` and `agent-lark-ui` also accept
`--env-file <path>`. `agent-lark-mcp` speaks JSON-RPC over stdin/stdout after
its argv handling; `agent-lark-bridge` and `agent-lark-mcp` read their
remaining configuration from the environment and the resolved env file.

## MCP server

`agent-lark-mcp` exposes fourteen local tools:

- `list_decision_templates`
- `get_decision_template_schema`
- `get_ui_blocks_schema`
- `send_decision_card`
- `invalidate_decision_card`
- `cancel_decision_card`
- `mark_decision_applied`
- `mark_decision_failed`
- `get_decision_status`
- `get_decision_metrics`
- `wait_for_decision`
- `peek_inbound_inbox`
- `claim_inbound_batch`
- `ack_inbound_messages`

`send_decision_card` uses `FEISHU_CHAT_ID` (fallback `LARK_CHAT_ID`) as the
default `chat_id` when it is omitted; an explicit `chat_id` always wins. The
shared HITL store path resolves through `AGENT_HITL_STORE` (see the
Configuration table).

`send_decision_card` accepts one additive optional property `feed_dedup`
(`{ file_path, dedup_key?, cooldown_ms?, burst_window_ms?,
burst_cap_per_window? }`; `file_path` 1..4096 chars, `dedup_key` 1..256,
`cooldown_ms` 0..86400000 default 30000, `burst_window_ms` 0..604800000
default 300000, `burst_cap_per_window` 1..1000 default 5, with
`burst_window_ms >= cooldown_ms`). It is live-only: `dry_run: true`, malformed
values, unknown keys, control characters and blank paths fail with
`INVALID_TOOL_ARGUMENTS` before compile, channel init or filesystem writes.
When present, the guard runs before Feishu send; suppressed/coalesced sends
return `{ ok: true, dry_run: false, template, request_id, card_schema: '2.0',
warnings: [{ code: 'FEED_SUPPRESSED' | 'FEED_COALESCED', reason,
suppressed_count, next_allowed_at }] }` (plus compiled warnings, no
`message_id`, no HITL store persistence). Approval priority bypasses
suppression. When absent, behavior, output shape and disk writes are
unchanged and MCP never auto-enables feed-dedup from environment/config.
Subtraction defaults are identical across built-ins, external templates and
raw requests: omitted `allow_input` is `false` (no rendered input control) and
default recommended options remain `style: 'primary'` in their original
order.

`wait_for_decision` is a pure-local, credential-free poll of that shared
store (`request_id`, optional `store_path`, `timeout_ms` default `30000` ms up
to `600000` ms, `poll_interval_ms` default `500` ms within `10..5000` ms). It
never calls Feishu or a webhook and returns a terminal `resolved`, `applied`,
`failed`, `cancelled`, `invalidated` or `expired` status immediately; on
timeout it returns `timed_out: true` with `code: "TIMEOUT"` and the latest
status so callers can keep the timeout short and re-call. Combined with
`agent-lark-bridge --local-hitl` it completes the card-click loop without
`AGENT_WEBHOOK_URL`.

`peek_inbound_inbox` (`chat_id`, `limit` 1..500 default 50),
`claim_inbound_batch` (`chat_id`, `limit` 1..50 default 1) and
`ack_inbound_messages` (`message_ids` 1..500, optional `lease_id`) share the
same consumer logic as `agent-lark-ui inbox pull|ack`. Peek is strictly
read-only; claim returns whole dispatchable groups under one shared lease per
group in deterministic `(received_at, message_id)` order and leaves no partial
subset on a lost CAS; ACK is idempotent and requires the matching unexpired
`lease_id` to complete `in_flight` records. A missing
`AGENT_LARK_INBOUND_INBOX_DIR` returns `INBOX_NOT_CONFIGURED` with zero writes
even when no Feishu credentials are configured. The gateway remains a
Doorbell: `Idempotency-Key` and `batch_id` never rotate, and delivery stays
at-least-once.

When `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` (default `false`), inbox
dispatch and consumer peek/claim partition batches by trimmed thread root
(`deriveTopicBatchId`, never mixing non-empty roots with each other or the
empty-root fallback; ACK remains by `message_id`). Inbound payloads and inbox
records carry the additive deterministic `context_hint`
(`has_explicit_mention`, `thread_root_id`, `related_request_id`), and
`buildBatchPayload` propagates the first ordered record's hint.

Inbox reliability details: `inbound_dispatch` logs the dispatch outcome
(`succeeded` / `failed_retry`), `inbound_dead_letter` logs `dispatch_failed`
or `ack_timeout` (errors sanitized, no credential fields); a history sweep
sends `start_time` as floored Unix seconds while the stored cursor remains
milliseconds; revision GC keeps the newest two files per record by default,
validates the whole group first and defers active delivery leases. The webhook
request `User-Agent` is `agent-lark-ui/<version>` read from the installed
`package.json`.

See [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) for copy-pasteable Codex
CLI, Claude Code, Cursor and generic stdio MCP client configuration, always
with `AGENT_ENV_FILE` in the client env block, or run
`agent-lark-ui setup --client codex|claude|cursor` to write the same entries.

## External templates (declarative JSON v1) security

External templates are pure declarative JSON — no JavaScript, `eval`, dynamic
import or raw Card JSON. They load only in template modes (`--list-templates`,
`--template-file`, `--templates-dir`, and the `AGENT_LARK_TEMPLATES_DIR`
environment fallback):

- Format v1 is marked by `template_schema_version: "1.0"` and requires
  `template`, `version`, `description`, `title_template`, `summary_template`,
  `fields`, `blocks` and a compiling `minimal_example`. Caps: template strings
  ≤ 20000 UTF-16 code units and ≤ 64 placeholders; `string_list` ≤ 20 items;
  input/render caps 262144 chars; external files ≤ 262144 bytes.
- External templates compile through the same L4 pipeline
  (validate → compose → guarded render/fold → budget → Card 2.0),
  `validateDecisionRequest()` and the allowlisted block renderer only. They
  default to `allow_input: false` and fail closed with
  `MISSING_REQUIRED_EVIDENCE` when required evidence is absent.
- Unknown or forbidden keys, reserved input field names, raw `actions`/`table`
  blocks, `payload` options and raw Card/HTML bypasses fail with
  `INVALID_EXTERNAL_TEMPLATE`.
- Atomic loading: collisions with built-ins, registered templates or duplicate
  external names return `TEMPLATE_NAME_CONFLICT` with zero templates loaded.
- Path hardening returns `TEMPLATE_PATH_UNSAFE` for NUL/C0/DEL controls
  (U+0000–U+001F, U+007F), `..` segments, path escapes, final leaf/root
  symlinks and non-regular files (FIFOs, devices, sockets). The canonical root
  uses `realpathSync`, entries are checked with `lstatSync`, candidates are
  opened once with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, size/type are checked with
  `fstatSync`, and reads are bounded 64 KiB chunks from that fd only. C1
  controls (U+0080–U+009F) are not rejected as path characters.
- Loader failures throw `ExternalTemplateLoadError` in MCP startup and print
  scrubbed diagnostics; descriptors, schemas, examples, compile results and
  errors are sanitized with active secrets and clean `http(s)` URLs are
  preserved. Clean, deterministic `scrub` rules keep diagnostics single-line.

## Configuration

`.env.example` is the canonical template shipped in the package; copy it to
your operator-owned path (see the env-file section above) and keep it at
`chmod 600`. Placeholders are shown only; never commit real credentials.

| Variable | Purpose |
| --- | --- |
| `AGENT_LARK_DEFAULT_TITLE` | Fallback Card 2.0 header title for `agent-lark-reply --format card` replies that have neither `--title` nor a leading heading (default `通知`; not in `.env.example`). An invalid value falls through to `通知`. |
| `LARK_APP_ID` / `FEISHU_APP_ID` | App ID (either name works; `cli_xxxxxxxxxxxxxxxx` placeholder). |
| `LARK_APP_SECRET` / `FEISHU_APP_SECRET` | App Secret (placeholder `your_app_secret_here`). |
| `AGENT_WEBHOOK_URL` | Required for the default bridge (inbound forwarding and webhook-delivered decisions); optional with `agent-lark-bridge --local-hitl` / `AGENT_HITL_LOCAL_ONLY=1`, where a valid URL still enables inbound forwarding. POST target for events and decisions. |
| `AGENT_HITL_LOCAL_ONLY` | Bridge local-only card-callback mode: `true`/`1`/`yes`/`on` enables (same as `--local-hitl`), `false`/`0`/`no`/`off`/empty disables; invalid values fail closed. Card clicks commit directly to `AGENT_HITL_STORE`; inbound messages still need `AGENT_WEBHOOK_URL`. |
| `FEISHU_DOMAIN` | Optional SDK domain: `feishu` (default, `sdk.Domain.Feishu`, connected log `open.feishu.cn`) or `lark` (international, `sdk.Domain.Lark`, `open.larksuite.com`); trimmed/lowercased, invalid values fail closed. |
| `AGENT_WEBHOOK_FORMAT` | `generic` (default) or `orca-inbound`. |
| `WEBHOOK_MAX_RETRIES` | Retries for transient webhook failures (network errors, HTTP `429`/`5xx`); integer `0..5`, default `2`. |
| `ALLOWED_USER_IDS` | Fail-closed comma-separated operator `open_id` allowlist (`FEISHU_ALLOWED_OPEN_IDS` fallback). |
| `ALLOWED_CHAT_IDS` | Optional chat allowlist; empty allows all chats. |
| `AGENT_GROUP_REQUIRE_MENTION` | Group messages must mention the bot (default `true`). |
| `FEISHU_ACK_EMOJI` / `AGENT_ACK_EMOJI` | Working reaction on accepted messages (default `OnIt`; `none`/`off`/`false` disables). |
| `FEISHU_DONE_EMOJI` / `AGENT_DONE_EMOJI` | Completion reaction after a `--message-id` reply (default `DONE`; `none`/`off`/`false` disables). |
| `AGENT_TARGET_LABEL` | Target label on processing / retry cards (default `Agent`). |
| `AGENT_LARK_TIMEZONE` | Optional IANA timezone for timestamps displayed on decision cards; defaults to the host local timezone. |
| `AGENT_HITL_STORE` | Shared HITL request store path used by the CLI, the bridge and the MCP server (precedence: explicit `--store` where supported → `AGENT_HITL_STORE` → legacy `FEISHU_HITL_STORE` → `<package-root>/.runtime/hitl-requests.json`; relative values resolve against the working directory, and process env wins over file values). |
| `AGENT_MEDIA_ENABLED` | Download inbound message images (default `true`). |
| `AGENT_MEDIA_DIR` | Media cache directory (default `.runtime/media`). |
| `AGENT_MEDIA_MAX_BYTES` / `MEDIA_MAX_BYTES` | Max inbound download size in bytes (default `10485760`). |
| `AGENT_MEDIA_UPLOAD_MAX_BYTES` | Max outbound upload size in bytes (default `10485760`). |
| `AGENT_MEDIA_TTL_MS` / `MEDIA_TTL_MS` | Media cache TTL in ms (default `86400000`). |
| `AGENT_MEDIA_MAX_FILES` / `MEDIA_MAX_FILES` | Max cached media files (default `200`). |
| `AGENT_MERGE_FORWARD_MAX_DEPTH` | merge_forward nesting depth cap (default `3`). |
| `AGENT_MERGE_FORWARD_MAX_MESSAGES` | Max expanded leaf messages (default `50`). |
| `AGENT_MERGE_FORWARD_MAX_ITEM_CHARS` | Per-message char cap (default `2000`). |
| `AGENT_MERGE_FORWARD_MAX_TOTAL_CHARS` | Whole transcript char cap, footer included (default `12000`). |
| `AGENT_MERGE_FORWARD_TIMEOUT_MS` | Total deadline shared by expansion API calls (default `10000`). |
| `AGENT_LARK_INBOUND_INBOX_DIR` | Opt-in durable inbound inbox directory; unset keeps the direct-forward path and makes `inbox pull|ack` / inbox MCP tools return `INBOX_NOT_CONFIGURED`. |
| `AGENT_LARK_INBOUND_BATCH_BY_ROOT` | Boolean (default `false`): when the inbox is enabled and `true`, partition batches by `(chat_id, trimmed root_id)` for dispatch and consumer peek/claim; ACK stays by `message_id`, and empty roots use the existing chat-level batch id. |
| `AGENT_LARK_INBOUND_COALESCE_MS` | Same-chat burst window in ms (default `1500` when the inbox is on; `0` disables coalescing). |
| `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` | End-to-end ACK timeout in ms (default `60000`; `0` disables retry). |
| `AGENT_LARK_INBOUND_MAX_RETRIES` | Additional dispatch attempts after the first (default `5`). |
| `AGENT_LARK_INBOUND_SWEEP_MS` | Watermark sweep interval in ms (default `60000`). |
| `AGENT_LARK_INBOUND_RETENTION_MS` | Acked-record GC window in ms (default `86400000`). |
| `AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS` | First-cursor look-back in ms (default `86400000`). |
| `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES` | Max `im.message.list` pages per chat per sweep (default `20`). |
| `AGENT_ENV_FILE` | Explicit env file path. Unified resolution: `--env-file` → `AGENT_ENV_FILE` → `FEISHU_ENV_FILE` → legacy `FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` → `<package-root>/.env`; non-empty process env wins over file values. |
| `FEISHU_CHAT_ID` / `LARK_CHAT_ID` | Optional default target chat id (`oc_...`) used when `--chat-id` (CLI) or `chat_id` (MCP `send_decision_card`) is omitted; `FEISHU_CHAT_ID` is primary and `LARK_CHAT_ID` is the fallback. An explicit flag or argument always wins. |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error` \| `silent`. |
| `AGENT_LARK_TEMPLATES_DIR` | External template directory used when no explicit template flag is present (template modes only). |

## Current limitations (v1.2.2)

- **Inbound delivery still needs a webhook; card clicks do not.** The default
  `agent-lark-bridge` mode resolves card clicks through `AGENT_WEBHOOK_URL`
  and forwards inbound messages there. For a zero-webhook card-click loop run
  `agent-lark-bridge --local-hitl` (or set `AGENT_HITL_LOCAL_ONLY=1`): clicks
  commit directly to the shared local store and the MCP
  `wait_for_decision` tool polls it locally without network or credentials.
  Without a valid `AGENT_WEBHOOK_URL`, inbound message forwarding and the
  durable inbox are skipped (inbox files stay untouched; a startup warning is
  logged) until a webhook is configured. A configured local queue can be
  inspected or drained with `agent-lark-ui inbox pull|ack` or the three inbox
  MCP tools; the gateway is a Doorbell only and its `Idempotency-Key` /
  `batch_id` do not rotate.
- **`FEISHU_CHAT_ID` is only an optional default.** `FEISHU_CHAT_ID` (fallback
  `LARK_CHAT_ID`) supplies the target chat only when `--chat-id` (CLI) or
  `chat_id` (MCP tool) is omitted; an explicit `--chat-id` or `chat_id` always
  wins. Env default chat ids are never injected into any dry-run: targetless
  `send`/`reply`/`table` dry-runs need no target, but `agent-lark-image
  --dry-run` still requires an explicit `--chat-id` or `--message-id`.
- **Feishu mainland is the default domain.** `FEISHU_DOMAIN` defaults to
  `feishu` (`sdk.Domain.Feishu`, connected log `open.feishu.cn`); set
  `FEISHU_DOMAIN=lark` for international Lark (`sdk.Domain.Lark`,
  `open.larksuite.com`). Any other value fails closed, and `lark` fails
  closed if the installed SDK lacks that domain enum.

## Repository layout

```text
agent-lark-ui/
├── bin/                          # CLI entrypoints and the stdio MCP server
├── docs/
│   ├── QUICKSTART.md
│   ├── INTEGRATIONS.md
│   ├── AGENT-ONBOARDING.md
│   ├── permissions/
│   │   ├── feishu-minimal-send.json
│   │   └── feishu-full-bridge.json
│   ├── protocol.md
│   └── card-previews.md
├── examples/                     # synthetic DecisionRequest, TableSpec and Markdown samples
├── scripts/
│   ├── check-leaks.mjs
│   └── user-docs-onboarding-guard.mjs
├── skills/agent-lark-ui/SKILL.md
├── src/
├── test/
├── .env.example
├── LICENSE
└── README.md
```

## Development and tests

```sh
npm test
npm run lint
npm run typecheck
npm run build
npm run gate:release -- --stage all-offline --json
```

The suite uses Node's built-in `node:test` runner (Node.js `>=22.0.0`).
See [AGENTS.md](AGENTS.md) for the full local verification guide and individual
guard scripts (`check:leaks`, `check:docs-onboarding`, `check:links`,
`check:arch`, `check:version`, and `check:tarball`), and
[docs/release-process.md](docs/release-process.md) for release-gate stages.
Contributor shortcuts use npm scripts only: `npm test`, `npm run lint`,
`npm run typecheck`, `npm run build`, `npm run gate:release`, `npm run send`,
`npm run reply`, `npm run table`, and `npm run start`.

## License

MIT © 2026 JustinIanAI
