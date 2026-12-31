# Quickstart

This guide takes you from a clean machine to a first live Card 2.0 and a
running bridge. Every command uses installed bin names or
`npx --yes --package <tarball> -- <bin>`; input is self-contained (stdin
heredocs) or resolved from the installed package root.

## Prerequisites

- **Node.js >= 22** (`package.json#engines.node` is `>=22.0.0`).
- A **Feishu self-built app** with the **Bot** capability enabled, created in
  the Feishu Open Platform console.
- A **target chat id** (`oc_...` placeholder, for example
  `oc_example_chat_001`).
- Your operator **`open_id`** (for `ALLOWED_USER_IDS`; placeholder
  `ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`).
- Operator access to the Feishu Open Platform console to import permissions
  and publish an app version.

## Install, upgrade, and uninstall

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

3. **Tag-tarball fallback** (pinned GitHub tag archive):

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
`AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` instead.

Every installed bin accepts `--version`/`-v` (alone) and `--help`/`-h`
(for example `agent-lark-send --help`). The unified `agent-lark-ui` bin wraps
the same tools as subcommands: `init`, `doctor`, `setup`, `send`, `reply`,
`bridge`, `mcp`, `inbox`, `recall` and `help`.

**Upgrade:** run `npm install -g agent-lark-ui@latest` (or reinstall a newer
tag tarball with the same
`npm install -g https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/<newer-tag>.tar.gz`
command), then restart any long-running `agent-lark-bridge` process.

**Uninstall:**

```sh
npm uninstall -g agent-lark-ui
```

Then delete your operator-owned env file (`/absolute/path/to/agent-lark-ui.env`)
and, if you set it, the runtime/inbox directory
(`AGENT_LARK_INBOUND_INBOX_DIR`).

## Feishu app and permissions

1. **Create the app.** In the Feishu Open Platform console, create a
   self-built app, enable the **Bot** capability, and open **Credentials &
   Basic Info**. Copy the App ID (`cli_xxxxxxxxxxxxxxxx` placeholder) and App
   Secret (`your_app_secret_here` placeholder).
2. **Import scopes.** Open **Permissions & Scopes** and import one of the two
   JSON templates from this repository:
   - [`docs/permissions/feishu-minimal-send.json`](permissions/feishu-minimal-send.json)
     — minimal outbound send only (`im:message:send_as_bot`).
   - [`docs/permissions/feishu-full-bridge.json`](permissions/feishu-full-bridge.json)
     — full bridge, reactions, reads and media.

   Both files use the console scope-import shape
   `{ "scopes": { "tenant": [...], "user": [] } }`.

   **Template selection rule.** `feishu-minimal-send.json` covers the
   outbound message APIs `im.message.create`, `im.message.reply` and
   `im.message.patch` (text, Card 2.0, tables without `--image`, decision
   cards) through `im:message:send_as_bot`, and it does **not** cover image
   upload. `agent-lark-image` (`src/image-send.mjs:331`) and
   `agent-lark-table --image` in wide-fallback mode (`src/table-send.mjs:321`)
   call `uploadImage` → `im.image.create` (`src/media.mjs:646`), which
   requires `im:resource` (or `im:resource:upload`). If you send images, use
   `feishu-full-bridge.json` or append `im:resource` to the minimal template.
3. **Events & Callbacks.** Subscribe to `im.message.receive_v1` with
   **receive events over long connection**, and add the `card.action.trigger`
   callback with **receive callbacks over long connection**. For durable
   inbound recall handling, also subscribe `im.message.recalled_v1` over long
   connection (requires a read scope such as `im:message:readonly`, included
   in the full-bridge template; the minimal-send template does not include it).
   One `WSClient` handles both (`src/bridge.mjs:1035-1044`); no public inbound
   webhook URL is needed for this delivery (`docs/protocol.md:1136-1139`).
4. **Publish.** Create and publish an app version so the scopes and event
   subscriptions take effect.

### Verified onboarding research boundary

Feishu's SDK `registerApp` flow (OAuth 2.0 Device Authorization Grant) can
pre-fill public configuration on its single confirmation page through two
separate parameters: `appPreset` (app name, description and avatar URL(s)) and
`addons` (only `preset`, tenant/user scopes, tenant/user event subscriptions
and callbacks), for a new app or an existing self-built app
(`appId` shows a diff; `createOnly` hides existing-app selection). It returns
a **URL**, not a QR image, and its hard limits are real:

- **No sensitive config:** event subscription mode (long connection vs
  webhook), request URL, encrypt key/verification token, security and
  visibility settings cannot be carried by `addons` and must be set in the
  console.
- **Additive only:** base-template permissions/events cannot be removed;
  unknown names are silently ignored; the extra-config behavior depends on
  platform gray-scale availability.
- **No publish/review:** app versions still need to be created, published and
  reviewed where applicable before scopes/events take effect, and long
  connection mode still needs the console Events & Callbacks setting.

No automatic QR onboarding command is shipped in this release; the manual
console path above (steps 1–4) remains the supported and verified path.

### Scope table

Official permission requirement rows were retrieved on 2026-12-20 from the
Feishu Open Platform server docs under
`https://open.feishu.cn/document/server-docs/im-v1/`.

| Scope ID | Template membership | Grants | Official requirement (retrieved 2026-12-20) | Verified `src/` call sites |
| --- | --- | --- | --- | --- |
| `im:message:send_as_bot` | minimal + full | Send messages/cards as the bot; reply; patch cards | `message/create`, `message/reply`: any one of `im:message`, `im:message:send_as_bot`, `im:message:send`; `message-card/patch`: any one of `im:message`, `im:message:send_as_bot`, `im:message:update` | `client.im.message.create` at `src/reply.mjs:1434`, `src/table-send.mjs:369`, `src/image-send.mjs:373`, `src/decision-send.mjs:1595`, `src/channels/feishu.mjs:177`; `client.im.message.reply` at `src/reply.mjs:1429`, `src/table-send.mjs:364`, `src/image-send.mjs:368`; `client.im.message.patch` at `src/decision-send.mjs:712`, `src/decision-send.mjs:1005`, `src/bridge.mjs:986`, `src/channels/feishu.mjs:216` |
| `im:message:readonly` | full only | Read message content; read history; list chat messages | `message/get`, `message/list`: any one of `im:message`, `im:message:readonly`, `im:message.history:readonly`; group-chat reads additionally require `im:message.group_msg` | `client.im.message.get` at `src/bridge.mjs:233`, `src/bridge.mjs:628` (`merge_forward` expansion); `client.im.message.list` at `src/bridge.mjs:819` (history sweep) |
| `im:message.group_msg` | full only | Read all group-chat message content and history (sensitive) | Required in addition to the read scope for group-chat `message/get` and `message/list`; also the receive scope for all group messages | Same read call sites (`src/bridge.mjs:233`, `src/bridge.mjs:628`, `src/bridge.mjs:819`) and the bridge WS receiver (`src/bridge.mjs:1035-1044`) |
| `im:message.p2p_msg:readonly` | full only | Receive P2P messages over the long connection | `message/events/receive` (`im.message.receive_v1`): P2P any one of `im:message.p2p_msg`, `im:message.p2p_msg:readonly` | `sdk.WSClient` + `EventDispatcher` registering `im.message.receive_v1` at `src/bridge.mjs:1032-1044` |
| `im:message.group_at_msg:readonly` | full only | Receive group messages that mention the bot | `im.message.receive_v1`: group @-bot any one of `im:message.group_at_msg`, `im:message.group_at_msg:readonly` | Same WS receiver (`src/bridge.mjs:1035-1044`) |
| `im:message.reactions:write_only` | full only | Add and delete emoji reactions (fast-ACK and done reactions) | `message-reaction/create`, `message-reaction/delete`: any one of `im:message`, `im:message.reactions:write_only` | `api.create` at `src/reactions.mjs:42`; `api.delete` at `src/reactions.mjs:66` |
| `im:message.reactions:read` | full only | List reactions on a message | `message-reaction/list`: any one of `im:message.reactions:read`, `im:message:readonly` | `api.list` at `src/reactions.mjs:103` |
| `im:resource` | full only | Upload images (`im.image.create`) for `agent-lark-image` and `agent-lark-table --image` (wide fallback); historically also described for downloads | `image/create`: any one of `im:resource`, `im:resource:upload`; `message-resource/get` lists `im:message`, `im:message:readonly`, `im:message.history:readonly` (download is covered in full-bridge by `im:message:readonly` and `im:resource`) | Upload: `uploadImage` called at `src/image-send.mjs:331` and `src/table-send.mjs:321` → `client.im.image.create` at `src/media.mjs:646`; download: `client.im.messageResource.get` at `src/media.mjs:381` |

**Footnotes and known discrepancies.**

- `card.action.trigger` is a console **Events & Callbacks** setting
  (`src/bridge.mjs:1036`); the verified permission rows do not list a
  separate callback scope, so none is added to either template.
- `.env.example:130-131` still names older reaction scopes
  (`im:message.reaction:write` and `im:message.reaction:read`) that do not
  match the official catalog and are not used by either template; the
  canonical names are `im:message.reactions:write_only` and
  `im:message.reactions:read`.
- `.env.example:127` and the legacy `docs/protocol.md:1136-1138` describe
  `im:resource` as the download scope; the official `message-resource/get`
  row lists the message read scopes instead. The full-bridge template includes
  both `im:resource` and `im:message:readonly`, so it covers the call site
  under either reading. `.env.example` is unchanged.
- No scope outside this table is used in either template, and no scope is
  invented.
- **Recall permissions:** the inbound `im.message.recalled_v1` event is
  covered by a read scope (`im:message` or `im:message:readonly`; the
  full-bridge template includes `im:message:readonly`). Outbound recall
  (`agent-lark-ui recall`, calling `im.message.delete`) is covered by
  `im:message:send_as_bot`, already present in both templates;
  `im:message:recall` is the least-privilege alternative if you prefer not to
  grant the broader `im:message` umbrella (which also satisfies it).
  Neither permission template JSON changes.

## Create the .env file

Create an operator-owned env file outside any repository and lock its
permissions:

```sh
cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env
chmod 600 /absolute/path/to/agent-lark-ui.env
```

If you installed from an extracted tarball or a clone, copy `.env.example`
from that directory instead. `.env.example` ships inside the package, so
every global install has it at `$(npm root -g)/agent-lark-ui/.env.example`.

Alternatively, let the unified CLI create it atomically with mode `0600`
(prompts for the app id and secret on a TTY, or accepts flags):

```sh
agent-lark-ui init --env-file /absolute/path/to/agent-lark-ui.env --dry-run
agent-lark-ui init --env-file /absolute/path/to/agent-lark-ui.env
```

`init` refuses to overwrite an existing file unless you pass `--force`; it
never echoes the secret.

Then fill in:

- `LARK_APP_ID` / `FEISHU_APP_ID` — from Credentials & Basic Info
  (`cli_xxxxxxxxxxxxxxxx` placeholder).
- `LARK_APP_SECRET` / `FEISHU_APP_SECRET` — from Credentials & Basic Info
  (`your_app_secret_here` placeholder).
- `AGENT_WEBHOOK_URL` — required by the default bridge for inbound forwarding
  and webhook-delivered card decisions; optional in local-hitl mode
  (`agent-lark-bridge --local-hitl` / `AGENT_HITL_LOCAL_ONLY=1`), where a
  reachable webhook URL still enables inbound forwarding. When set, use a
  reachable HTTPS endpoint.
- `ALLOWED_USER_IDS` — fail-closed comma-separated `open_id` allowlist
  (`ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` placeholder).
- Optional: `FEISHU_DOMAIN` (`feishu` default → `open.feishu.cn`; `lark` for
  international Lark → `open.larksuite.com`; any other value fails closed),
  `AGENT_HITL_LOCAL_ONLY` (`true`/`1`/`yes`/`on` for a local-only card-callback
  loop, equivalent to `--local-hitl`), `FEISHU_CHAT_ID` (fallback
  `LARK_CHAT_ID`) as the default target chat id when `--chat-id` / `chat_id`
  is omitted (an explicit `--chat-id` always wins), `ALLOWED_CHAT_IDS`,
  `AGENT_ENV_FILE`, and the optional Durable Inbound Delivery keys
  `AGENT_LARK_INBOUND_INBOX_DIR`, `AGENT_LARK_INBOUND_BATCH_BY_ROOT`
  (default `false`; `true` partitions dispatch and consumer peek/claim by
  trimmed thread root), `AGENT_LARK_INBOUND_EARLY_FLUSH` (default `true` when
  the inbox is enabled; steer messages bypass the coalesce window),
  `AGENT_LARK_INBOUND_APPEND_MERGE` (default `true` when the inbox is enabled;
  fresh follow-up batches in the same thread root carry `append_of`),
  `AGENT_LARK_INBOUND_COALESCE_MS`,
  `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS`, `AGENT_LARK_INBOUND_MAX_RETRIES`,
  `AGENT_LARK_INBOUND_SWEEP_MS`, `AGENT_LARK_INBOUND_RETENTION_MS`,
  `AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS` and
  `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES`.

Pass the file explicitly:

- `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` works for every
  entrypoint (CLI, MCP and bridge).
- `--env-file /absolute/path/to/agent-lark-ui.env` works on every bin:
  `agent-lark-send`, `agent-lark-reply`, `agent-lark-table`,
  `agent-lark-image`, `agent-lark-bridge`, `agent-lark-mcp` and the global
  `agent-lark-ui` option; an explicit flag wins over `AGENT_ENV_FILE`.
- Resolution order: explicit `--env-file` → `AGENT_ENV_FILE` →
  `FEISHU_ENV_FILE` → legacy `FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` (when it
  exists) → legacy `<package-root>/.env`. Missing optional candidates are
  skipped, and non-empty process environment values win over file values.
- A `.env` file in the current working directory is read after the explicit
  flag and env variables; keep real credentials in an operator-owned file
  outside repositories.
- Verify configuration without sending anything with the read-only
  `agent-lark-ui doctor --env-file /absolute/path/to/agent-lark-ui.env`
  (add `--json` for machine output or `--live` for a tenant token probe).

## Offline verification (--dry-run)

`--dry-run` sends nothing to Feishu and needs no network or credentials. All
of these commands run from any working directory for a global install (or via
`npx --yes --package <tarball> -- <bin>`):

```sh
agent-lark-send --request - --dry-run --json <<'JSON'
{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
JSON
```

```sh
agent-lark-table --table - --dry-run --json <<'JSON'
{"title":"Example metrics","columns":[{"name":"service","display_name":"Service"},{"name":"status","display_name":"Status"}],"rows":[{"service":"api","status":"ok"}]}
JSON
```

```sh
agent-lark-reply --chat-id oc_example_chat_001 --text "hello" --dry-run --json
```

For multi-line Markdown replies, prefer `--text-file <path>` or stdin
(`--text-file -`) over inline `--text` so literal `\n` sequences are not sent
verbatim:

```sh
printf '# Summary\n\n- item 1\n- item 2\n' | agent-lark-reply --chat-id oc_example_chat_001 --text-file - --format card --dry-run --json
```

Each exits 0 and prints JSON with `"ok": true`; the table command also
reports `"mode": "native_table"`. In `v1.2.2`, Card 2.0 reply normalization
isolates CommonMark fenced code blocks (` ``` ` / `~~~`, including unclosed
fences at EOF) verbatim and emits non-blocking, non-mutating warnings
(`MALFORMED_TABLE`, `TITLE_HEADING_MISMATCH`, `MULTIPLE_H1_HEADINGS`,
`LITERAL_ESCAPED_NEWLINE`, `LONG_UNSTRUCTURED_MARKDOWN` over 1800 prose chars)
to `stderr` and `result.warnings[]` without failing delivery (`ok: true`, exit
`0`). Upcoming releases additionally emit `FULLWIDTH_PIPE_PSEUDO_TABLE` for
hand-built fullwidth vertical bar pseudo-tables; use a narrow ASCII GFM pipe
table in replies or `request.tables[]` in decision/receipt cards.

Card rendering defaults are shared by every emitter (CLI, MCP, bridge and
templates): Card 2.0 config is `{ width_mode: "fill", update_multi: true }`
(no `wide_screen_mode`); UX-009 tables follow `ImCapabilityProfile.table`
(`native_table_supported: true`, `width_strategy: "px_scroll"`,
`column_px_bounds` 100–260 px, `freeze_first_column` auto at 3+ columns,
`pagination` default/max 10, `row_height: "auto"` with no default
`row_max_height`, `header_lines: 2`, `cell_rich_text: "lark_md"`,
`hard_limits` 50 columns / 100 rows / 5 tables per card / no code fences).
Medium/long text stays native; `kv_cards` is used only for explicit
`mode: "kv_cards"`, `native_table_supported: false`, or hard-limit violations.
`percent_fit` keeps the `UX-008` damped weights
`min(max(1, maxVisualWidth), 48) ^ 0.65`, total-N floor/cap bounds, mixed
explicit/auto budget closure (`B = max(A, 100 - min(99, E))`), bounded
proportional water-filling and largest-remainder rounding; explicit widths
stay verbatim. Markdown tables generate `lark_md` columns (a `plain_text`
profile emits `text` and strips bare backticks); `metric_row` uses weighted
`bisect`/`trisect` columns; `img` elements include
`scale_type: "fit_horizontal"`. All eight built-in templates, external
templates and raw block surfaces run the unified L4 pipeline with sanitized
warnings and never-throw `L4_PIPELINE_FALLBACK` degradation. Omitted
`allow_input` stays `false` (no input control rendered) and recommended
options retain `style: "primary"` in their original order; explicit styles
are preserved.

With a global install you can also use the shipped sample files from the
installed package root:

```sh
agent-lark-send --request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json" --dry-run --json
agent-lark-table --table "$(npm root -g)/agent-lark-ui/examples/table-native-metrics.json" --dry-run --json
```

`--request` and `--table` resolve file paths from the current working
directory (`src/decision-send.mjs:667`, `src/table-send.mjs:207`), so a
clone-relative path under `examples/` fails outside a clone with exit 2
(`Request file not found: ...`). Use stdin (`--request -` / `--table -`) or
the installed package root as shown above.

## Send your first live Card 2.0

Send the same self-contained request to your test chat:

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'
{"request_id":"req_example_001","source_bot":"assistant","goal_id":"goal_example","item_id":1,"kind":"single_choice","title":"Pick one","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
JSON
```

Replace `--chat-id` with your target chat id, or use
`--env-file /absolute/path/to/agent-lark-ui.env` instead of the
`AGENT_ENV_FILE=` prefix. On success the JSON output has `"ok": true` and the
Feishu message id; the card appears in the chat.

MCP `send_decision_card` supports opt-in feed dedup on live sends with
`feed_dedup: { file_path, dedup_key?, cooldown_ms?, burst_window_ms?,
burst_cap_per_window? }` (defaults 30000 ms cooldown, 300000 ms window, cap 5;
`burst_window_ms >= cooldown_ms`). It is rejected with `INVALID_TOOL_ARGUMENTS`
when malformed or combined with `dry_run: true`, and is never auto-enabled
from `AGENT_LARK_FEED_DEDUP_PATH` or config. A suppressed/coalesced send
returns `ok: true`, `dry_run: false`, `template`, `request_id`,
`card_schema: "2.0"` and `warnings: [{ code: "FEED_SUPPRESSED" |
"FEED_COALESCED", reason, suppressed_count, next_allowed_at }]` with no
`message_id` and no store persistence; approval-kind sends bypass suppression.
The CLI equivalent is `--feed-dedup-path <path>` (or
`AGENT_LARK_FEED_DEDUP_PATH`). Long card replies fold fenced code/appendix
sections over 2048 UTF-8 bytes (`LONG_REPLY_BLOCK_FOLDED`) and chunk to
28,672 UTF-8 bytes without the 8,000-character default text cap; pathological
cards degrade with `CARD_PAYLOAD_OVER_BUDGET`.

For a global install you can also pass the shipped sample:
`--request "$(npm root -g)/agent-lark-ui/examples/single-choice-request.json"`.

More sample requests live under
`$(npm root -g)/agent-lark-ui/examples/`, and previews of every built-in
template are in [`card-previews.md`](card-previews.md).

## Run the bridge

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-bridge
```

`agent-lark-bridge --env-file /absolute/path/to/agent-lark-ui.env` is
equivalent; the bridge also accepts `--version`/`-v` and `--help`/`-h`.

- By default `AGENT_WEBHOOK_URL` is required and must be reachable; the bridge
  exits at startup without it. Use `--local-hitl` (or
  `AGENT_HITL_LOCAL_ONLY=1`) for a zero-webhook card-click loop.
- The bridge runs a single WebSocket long connection (`WSClient`) for
  `im.message.receive_v1`, `im.message.recalled_v1` and `card.action.trigger`,
  with graceful shutdown on SIGINT/SIGTERM.
- If it has not logged a connection within 10 seconds, check the app
  credentials and that the event subscription uses long connection.
- `FEISHU_DOMAIN` selects the SDK domain: `feishu` (default, connected log
  `open.feishu.cn`) or `lark` (international, `open.larksuite.com`).
- **Optional Durable Inbound Delivery** (`v1.2.2`): set
  `AGENT_LARK_INBOUND_INBOX_DIR` to persist inbound events locally as immutable
  revision files before dispatch, coalesce bursts per chat, dispatch with an
  `Idempotency-Key`, and acknowledge with `agent-lark-reply`
  (`--ack-message-id`) or the Pull/Ack tools below. Every derived inbound
  payload and inbox record carries the additive deterministic `context_hint`
  (`has_explicit_mention`, `thread_root_id`, `related_request_id`,
  `delivery_intent` = `steer` | `queue`, default `queue`; the batch payload
  propagates the first ordered record's hint). `delivery_intent` is `steer`
  for an explicit mention, a matched `related_request_id`, or message text
  starting with `/steer`, `!steer` or `/stop` (end of text or whitespace
  next); otherwise `queue`. With `AGENT_LARK_INBOUND_EARLY_FLUSH` (default
  `true` when the inbox is enabled), steer records bypass the coalesce window
  and drain first (`steerOnly`); queue records keep the window and normal
  priority ordering is existing steer → fresh steer → existing queue → fresh
  queue. Pending merges stay deterministic; once a prior batch in the same
  non-empty thread root is `in_flight`/`dispatched`/`acked`, a fresh follow-up
  batch carries additive `append_of: { batch_id, message_ids, root_id }`
  (disabled with `AGENT_LARK_INBOUND_APPEND_MERGE=false`; earlier delivered
  batches are never mutated or re-keyed). Inbound `im.message.recalled_v1`
  events mark matching records terminal `recalled` (or annotate without
  resurrecting); recalled records are never dispatched, retried, requeued or
  ACKed as delivered. Set
  `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` to partition fresh/requeued messages
  and consumer peek/claim by `(chat_id, trimmed root_id)` using
  `deriveTopicBatchId`; non-empty roots never mix, empty roots keep the
  existing chat-level batch id, and ACK stays by `message_id`. Dispatch drains
  all claimable groups in a bounded loop on success and stops at the first
  failure; gateway keys remain `inbound:<batchId>`. Dispatch logs are
  structured (`inbound_dispatch` / `inbound_dead_letter`, errors sanitized);
  revision GC keeps the newest two files per record by default, validates the
  whole group first and defers active delivery leases. Its tuning keys are
  listed in the env-file section above.
- Error and bridge logs pass through the closed whitelist sanitizer
  (`name`, `message`, `status`, `code`, `feishu_code`) plus configured-secret
  and Authorization/Bearer scrubbing. Webhook requests send
  `User-Agent: agent-lark-ui/<version>` from `package.json`; history sweeps
  send `start_time` in floored Unix seconds while stored cursors stay in
  milliseconds.
- Card callback delivery does not need a public inbound webhook URL
  (`docs/protocol.md:1136-1139`).
- To run the bridge persistently as a user-level service, see
  [`INTEGRATIONS.md`](INTEGRATIONS.md).

### Durable inbound Pull/Ack drain (`agent-lark-ui inbox pull|ack`)

With `AGENT_LARK_INBOUND_INBOX_DIR` set, drain the local queue from the unified
CLI or the three inbox MCP tools (`peek_inbound_inbox`,
`claim_inbound_batch`, `ack_inbound_messages`). Inbox consumers need no Feishu
credentials; an unset inbox directory fails with `INBOX_NOT_CONFIGURED` (exit
`2`) and zero writes.

```sh
agent-lark-ui inbox pull --peek --json
agent-lark-ui inbox pull --claim --chat-id oc_example_chat_001 --limit 1 --json
agent-lark-ui inbox ack --message-id om_example_inbound_001 --lease-id lease_example_001 --json
```

- `pull` defaults to `--peek`, a strictly read-only preview that never creates
  the inbox directory (`--limit` 1..500, default 50); `--claim` claims whole
  dispatchable groups under one shared lease per group (`--limit` 1..50,
  default 1). `--peek` and `--claim` are mutually exclusive; `--chat-id`
  filters one chat. Peek shows `received`, `in_flight` and `dispatched` batches
  with enrichment/`claimable` fields, including preview-only pending-enrichment
  groups.
- `ack` accepts repeatable `--message-id` and/or `--message-ids a,b`,
  optional `--lease-id`, and deduplicates ids in order. It is idempotent
  (`already_acked`), treats `dead_letter` as a no-op, reports unknown ids in
  `unknown` without failing `ok`, and returns `ok: true` when `errors` is
  empty. `dispatched` ids are acknowledged directly. A matching unexpired
  `--lease-id` is required to complete an `in_flight` claim (`ackClaimed`);
  `received` ids and lease-less, mismatched or expired `in_flight` claims stay
  in their buckets, append typed entries to `errors`, and set `ok: false`.
  Exit is `0` only when `ok: true`, otherwise `1` (usage errors exit `2`).
- **Doorbell + Pull/Ack invariant:** the gateway stays a v1.2.2 Doorbell.
  `Idempotency-Key` and `batch_id` never rotate, and delivery remains
  at-least-once; claim is all-or-nothing in deterministic
  `(received_at, message_id)` order with lease-expiry recovery and no partial
  subset, so consumers should acknowledge with the returned lease id and
  remain idempotent. See [`protocol.md`](protocol.md) for the wire and
  state-machine details.
- `ackInboundMessages`, MCP `ack_inbound_messages`, and CLI
  `agent-lark-ui inbox ack` all include a terminal `recalled` bucket for
  recalled targets in both JSON and text output (never counted as `acked` or
  reported in `errors`). Repeated recall
  events are idempotent and never add unbounded revisions.

### Outbound recall (`agent-lark-ui recall`)

Recall one of the bot's own outbound messages with the official
`im.message.delete` API:

```sh
agent-lark-ui recall --message-id om_example_msg_001 --json
agent-lark-ui recall --message-id om_example_msg_001 --env-file /absolute/path/to/agent-lark-ui.env
```

- `--message-id` is required (1–256 characters, trimmed non-empty, no control
  characters); `--json` prints `{ "ok": true, "message_id": "..." }` and exits
  `0`. Usage, invalid id or config errors exit `2` before any Feishu call.
- Feishu rejections or transport failures print flat sanitized
  `{ "ok": false, "code": "FEISHU_API_ERROR", "message_id": "...", "message":
  "..." }` with `--json` (or one sanitized stderr line) and exit `1`; secrets
  and raw SDK error fields are never echoed.
- The command calls `im.message.delete` once, never edits messages, and never
  mutates the HITL request store. Feishu limits apply: the bot can recall its
  own messages (subject to bot capability, user availability and any
  admin-configured time limit); batch-sent messages are not supported by the
  single-message delete API.
- With the durable inbox configured, the bridge handles incoming
  `im.message.recalled_v1` events locally (no content fetch or forwarding) and
  marks matching records `recalled`. A recall observed before dispatch aborts
  the affected group; a recall during a webhook POST is finalized as
  `recalled` without re-sending peers.

### One-step card send + inbox ACK

Close an inbound message with one card send instead of a separate reply call:

```sh
agent-lark-send --request /tmp/decision.json --chat-id oc_example_chat_001 \
  --ack-message-id om_example_inbound_001 --ack-lease-id lease_example_001 \
  --no-reaction --json
```

- Without `--ack-message-id`, output and behavior are unchanged. With it, the
  inbox target is preflighted read-only before any Feishu call:
  `dispatched` targets ACK after the card is sent and its store write/readback
  succeeds; `in_flight` targets require a matching unexpired `--ack-lease-id`
  (or a bounded wait for the bridge to dispatch); already `acked` targets
  short-circuit idempotently with no duplicate card; `recalled`, `received`,
  unknown or `dead_letter` targets fail closed with exit `2`.
- `--ack-lease-id` is valid only with `--ack-message-id`; `--no-reaction`
  skips the working→done reaction cleanup (which otherwise runs best-effort
  after the ACK). Ack happens last: send/persist/orphan failure, `--dry-run`
  or feed suppression/coalescing never ACKs and never adds the done reaction.
  A post-send ACK failure still leaves the card delivered (exit `0`) and
  reports `ack.ok: false` with an `INBOUND_ACK_FAILED` warning.
- MCP `send_decision_card` accepts the same additive optional
  `ack_message_id` / `ack_lease_id` fields. `agent-lark-reply --lease-id`
  completes a leased `in_flight` record and reports `ack` outcomes with the
  same bounded-wait rules.

**One-way inbox compatibility / downgrade:** 1.0.0-style records stay
readable by newer releases, but a 1.0.0 reader rejects the new `recalled`
state as corrupt. Do not share an inbox directory containing new
`recalled`/annotated records with 1.0.0 or downgrade in place; to downgrade,
quiesce the bridge and workers, drain/archive or delete the inbox records
(preserving required audit externally), then start 1.0.0 on a clean inbox.

### Local zero-webhook loop (`--local-hitl`)

Run the bridge without `AGENT_WEBHOOK_URL` to commit card clicks locally into
the shared `AGENT_HITL_STORE`:

```sh
AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-bridge --local-hitl
```

- `--local-hitl` (or `AGENT_HITL_LOCAL_ONLY=1`) skips the webhook requirement;
  a valid `AGENT_WEBHOOK_URL` if also present still enables inbound message
  forwarding and the durable inbox.
- Card clicks keep every callback security gate and commit directly to the
  store; the MCP tool `wait_for_decision` polls that store locally with no
  network or credentials (`timeout_ms` default `30000`, max `600000`,
  `poll_interval_ms` default `500`, range `10..5000`). Start with a short
  timeout and re-call if needed.
- Without a valid webhook, inbound `im.message.receive_v1` forwarding is
  skipped with a sanitized warning, no tick/sweep timers are scheduled, and
  pre-existing durable inbox files remain untouched. If
  `AGENT_LARK_INBOUND_INBOX_DIR` is configured in that mode, startup logs one
  sanitized warning that inbound inbox delivery is disabled until
  `AGENT_WEBHOOK_URL` is configured.
- `FEISHU_DOMAIN=lark` switches to the international Lark domain
  (`open.larksuite.com`); the default is `feishu` (`open.feishu.cn`).

## Current limitations (v1.2.2)

- **Inbound delivery still needs a webhook; card clicks do not.** The default
  `agent-lark-bridge` mode resolves card clicks through `AGENT_WEBHOOK_URL`
  and forwards inbound messages there. For a zero-webhook card-click loop run
  `agent-lark-bridge --local-hitl` (or set `AGENT_HITL_LOCAL_ONLY=1`): clicks
  commit directly to the shared local store and the MCP `wait_for_decision`
  tool polls it locally without network or credentials. Without a valid
  `AGENT_WEBHOOK_URL`, inbound message forwarding and the durable inbox are
  skipped (inbox files stay untouched; a startup warning is logged) until a
  webhook is configured. A configured local queue can be previewed, claimed or
  acknowledged with `agent-lark-ui inbox pull|ack` or the inbox MCP tools; the
  gateway's idempotency keys do not rotate.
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
- **Recall needs the event subscription and official API limits.**
  `im.message.recalled_v1` only arrives after it is subscribed over long
  connection with a read scope and the app version is published. Outbound
  `agent-lark-ui recall` only recalls bot messages allowed by Feishu (own
  messages; batch-sent messages unsupported; admin time limits apply), and
  there is no edit-event subscription.
- **Inbox records are one-way compatible.** Newer `recalled` annotations are
  not readable by a 1.0.0 reader; to downgrade, quiesce the bridge and
  workers, drain/archive or delete the inbox records (preserving required audit
  externally), then start 1.0.0 on a clean inbox.
- **Onboarding is manual; QR binding is only partial.** Feishu `registerApp`
  `addons` can pre-fill public scopes/events/callbacks on its confirm page
  (returns a URL, not a QR image; additive only; platform gray-scale
  dependent), but cannot set long-connection mode, request URL, encrypt keys,
  security or visibility, and cannot publish/review an app version. No
  automatic onboarding command is shipped; complete the console steps above
  and publish.

## Troubleshooting

- **`Env file not found`** — the explicit `--env-file` path does not exist.
  Create `/absolute/path/to/agent-lark-ui.env` with `chmod 600` or point
  `AGENT_ENV_FILE` at the right file.
- **`npx` on Node.js 26+ intercepts `--env-file`** — `npx` itself is a
  Node.js CLI, so keep `--` between the package spec and the bin name (for
  example `npx --yes --package agent-lark-ui -- agent-lark-ui doctor --env-file /absolute/path/to/agent-lark-ui.env`).
  Otherwise use a global/local install or set
  `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` and omit `--env-file`.
- **Config missing credentials** — neither `LARK_APP_ID`/`FEISHU_APP_ID` nor
  the `LARK_APP_SECRET`/`FEISHU_APP_SECRET` pair is set. Run
  `agent-lark-ui doctor` to see which key is missing; set `AGENT_ENV_FILE`,
  pass `--env-file` to any bin, or place `.env` in the working directory
  (read after env vars; non-empty process environment values win over file
  values).
- **Bridge exits at startup** — default mode requires `AGENT_WEBHOOK_URL`.
  For a local-only card-callback loop without a webhook, run
  `agent-lark-bridge --local-hitl` (or set `AGENT_HITL_LOCAL_ONLY=1`); inbound
  message forwarding stays disabled until a valid webhook is configured.
- **No decision comes back from a card click** — run `agent-lark-bridge` with
  either a reachable `AGENT_WEBHOOK_URL` or `--local-hitl`; with `--local-hitl`
  have the agent call MCP `wait_for_decision` against the shared
  `AGENT_HITL_STORE` (local polling, no network).
- **Lark international app fails or connects to the wrong host** — set
  `FEISHU_DOMAIN=lark` so the bridge uses `sdk.Domain.Lark` and
  `open.larksuite.com`; omit it (or set `feishu`) for `open.feishu.cn`.
- **Bridge connects but receives no messages** — publish a new app version,
  subscribe `im.message.receive_v1` over long connection, and grant the
  receive scopes (`im:message.p2p_msg:readonly`,
  `im:message.group_at_msg:readonly`, `im:message.group_msg` for all group
  messages).
- **Cards send but reactions or reads fail** — grant
  `im:message.reactions:write_only` and `im:message.reactions:read`, plus
  `im:message:readonly` (and `im:message.group_msg` for group reads).
- **Recalled messages still arrive or recall fails** — subscribe
  `im.message.recalled_v1` over long connection (full-bridge scope
  `im:message:readonly`), publish the app version, and remember `agent-lark-ui
  recall` uses `im.message.delete` subject to Feishu's message-recall limits.
- **MCP client shows no tools** — the client config has the wrong `command`
  or is missing `AGENT_ENV_FILE`; `agent-lark-mcp` speaks JSON-RPC on stdin
  and only parses `--version`/`-v`, `--help`/`-h` and `--env-file`. See
  [`INTEGRATIONS.md`](INTEGRATIONS.md).
