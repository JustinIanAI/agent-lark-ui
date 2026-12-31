# Integrations

This guide configures external agents and MCP clients against `agent-lark-ui`,
installs the agent skill, and runs the bridge as a long-lived process. Every
path and credential below is a placeholder.

## Before you start

1. Install the published package from the npm registry (or use the pinned
   `v1.2.2` tag-tarball fallback):

   ```sh
   npm install -g agent-lark-ui
   ```

   ```sh
   npm install -g https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz
   ```

2. Create an operator-owned env file outside any repository, then lock it
   down:

   ```sh
   cp "$(npm root -g)/agent-lark-ui/.env.example" /absolute/path/to/agent-lark-ui.env
   chmod 600 /absolute/path/to/agent-lark-ui.env
   ```

   Fill in `LARK_APP_ID`, `LARK_APP_SECRET`, `AGENT_WEBHOOK_URL` (required for
   the default bridge, optional with `agent-lark-bridge --local-hitl`) and
   `ALLOWED_USER_IDS`; optionally set `FEISHU_DOMAIN=feishu|lark` (`feishu`
   default → `open.feishu.cn`; `lark` → `open.larksuite.com`),
   `AGENT_LARK_INBOUND_INBOX_DIR` for Durable Inbound Delivery,
   `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` to partition inbox dispatch and
   consumer peek/claim by trimmed thread root, and
   `AGENT_LARK_INBOUND_EARLY_FLUSH` / `AGENT_LARK_INBOUND_APPEND_MERGE`
   (default `true` when the inbox is enabled; steer Early Flush and
   `append_of` linkage). For recall handling subscribe
   `im.message.recalled_v1` over long connection and read the event/permission
   notes in [`QUICKSTART.md`](QUICKSTART.md); outbound recall is
   `agent-lark-ui recall --message-id <id> [--json]`.

3. Set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` in every client
   configuration and every bridge process.

The canonical MCP launch command is the installed bin or the published npm
package:

```sh
npx --yes --package agent-lark-ui -- agent-lark-mcp
```

The pinned `v1.2.2` tag-tarball fallback is:

```sh
npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz -- agent-lark-mcp
```

On Node.js 26+, `npx` itself runs under Node and scans its own options; keep
the `--` separator before the bin name (as shown) so any `--env-file` in
`args` reaches `agent-lark-mcp` instead of Node's `npx` launcher. A global or
local install avoids this entirely, and `AGENT_ENV_FILE` in the client `env`
block needs no `--env-file` on argv.

`agent-lark-mcp` is a stdio JSON-RPC 2.0 server: newline-delimited messages
on stdin and stdout. On argv it accepts only `--version`/`-v`,
`--help`/`-h` and `--env-file <path>` (plus `--env-file=<path>`). All other
configuration is injected by the client through its `env` map (`--env` for
`codex mcp add`, `-e` for `claude mcp add`, or the JSON/TOML `env` block), or
by adding `--env-file /absolute/path/to/agent-lark-ui.env` to its `args`
(after `-- agent-lark-mcp`).

Env files resolve in one unified order for every entrypoint: explicit
`--env-file` → `AGENT_ENV_FILE` → `FEISHU_ENV_FILE` → legacy
`FEISHU_BRIDGE_ENV_FILE` → `<cwd>/.env` → legacy `<package-root>/.env`.
Missing optional candidates are skipped and non-empty process environment
values win over file values.

## Automated setup with `agent-lark-ui setup`

Instead of editing the client files by hand, run the unified CLI:

```sh
agent-lark-ui setup --client codex --env-file /absolute/path/to/agent-lark-ui.env --install-skill --dry-run
agent-lark-ui setup --client codex --env-file /absolute/path/to/agent-lark-ui.env --install-skill
```

- `--client codex|claude|cursor` is required and selects the config target:
  `~/.codex/config.toml` (Codex), `./.mcp.json` (Claude Code, project-local)
  or `~/.cursor/mcp.json` (Cursor).
- `--env-file <path>` records the path in `AGENT_ENV_FILE` (when omitted,
  setup uses a non-empty `AGENT_ENV_FILE` or `FEISHU_ENV_FILE`, then an
  existing env file from the unified resolution).
- `--install-skill` copies `SKILL.md` and `references/*.json` into the
  client skill directory.
- `--dry-run` previews every planned change without writing; `--force`
  replaces a differing canonical `agent-lark-ui` entry; `--json` prints one
  compact result object. `--command`, `--out` and `--skill-dir` override the
  defaults when needed.

## Codex CLI

Register the server with the CLI:

```sh
codex mcp add agent-lark-ui \
  --env AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env \
  -- npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz -- agent-lark-mcp
```

Or edit `~/.codex/config.toml` directly:

```toml
[mcp_servers.agent-lark-ui]
command = "npx"
args = ["--yes", "--package", "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz", "--", "agent-lark-mcp"]
env = { AGENT_ENV_FILE = "/absolute/path/to/agent-lark-ui.env" }
```

If `agent-lark-mcp` is on your `PATH` from the global install, `command` can
be `"agent-lark-mcp"` with an empty `args` array; keep `AGENT_ENV_FILE` in
`env`. `agent-lark-ui setup --client codex --env-file /absolute/path/to/agent-lark-ui.env`
writes the same canonical `[mcp_servers.agent-lark-ui]` block to
`~/.codex/config.toml` (and preserves unrelated settings).

## Claude Code

Register the server with the CLI:

```sh
claude mcp add --transport stdio agent-lark-ui \
  -e AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env \
  -- npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz -- agent-lark-mcp
```

Or commit a project-local `.mcp.json`:

```json
{
  "mcpServers": {
    "agent-lark-ui": {
      "command": "npx",
      "args": [
        "--yes",
        "--package",
        "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz",
        "--",
        "agent-lark-mcp"
      ],
      "env": {
        "AGENT_ENV_FILE": "/absolute/path/to/agent-lark-ui.env"
      }
    }
  }
}
```

Do not commit real credentials; `.mcp.json` carries only the env file path.
`agent-lark-ui setup --client claude --env-file /absolute/path/to/agent-lark-ui.env`
writes the same entry into `./.mcp.json` and prints the equivalent
`claude mcp add` command.

## Cursor and other stdio MCP clients

Add the same `mcpServers` entry to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agent-lark-ui": {
      "command": "npx",
      "args": [
        "--yes",
        "--package",
        "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz",
        "--",
        "agent-lark-mcp"
      ],
      "env": {
        "AGENT_ENV_FILE": "/absolute/path/to/agent-lark-ui.env"
      }
    }
  }
}
```

`agent-lark-ui setup --client cursor --env-file /absolute/path/to/agent-lark-ui.env`
writes the same entry into `~/.cursor/mcp.json`. Any client that accepts a
stdio server `command`, an `args` array and an `env` map works the same way.
The server exposes fourteen MCP tools:
`list_decision_templates`, `get_decision_template_schema`,
`get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
`cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`,
`get_decision_status`, `get_decision_metrics`, `wait_for_decision`
(pure-local credential-free polling of the shared HITL store; poll interval
`10..5000` ms, timeout default `30000` ms up to `600000` ms; concurrent
waiters capped by `AGENT_LARK_MCP_MAX_CONCURRENT_WAITERS`, default `128`,
returning `TOO_MANY_WAITERS` with `max_concurrent_waiters` and `active_waiters`
when saturated),
`peek_inbound_inbox` (read-only preview; optional `chat_id`, `limit` 1..500
default 50), `claim_inbound_batch` (optional `chat_id`, `limit` 1..50 default
1), and `ack_inbound_messages` (required `message_ids` 1..500, optional
`lease_id`). All input schemas are closed (`additionalProperties: false`).

`send_decision_card` accepts one additive optional property `feed_dedup`
(`{ file_path, dedup_key?, cooldown_ms?, burst_window_ms?,
burst_cap_per_window? }`) for opt-in live-send feed dedup/coalescing, plus
optional `ack_message_id` (≤ 256 chars) and `ack_lease_id` (≤ 128 chars, only
with `ack_message_id`) to close the inbound inbox record and reaction in one
step after a successful live send and store readback; an already-acked target
returns an idempotent no-op with no duplicate card. `feed_dedup` is
never auto-enabled from `AGENT_LARK_FEED_DEDUP_PATH` or config; `dry_run:
true`, malformed values, unknown keys, blank/control paths and
`burst_window_ms < cooldown_ms` return `INVALID_TOOL_ARGUMENTS` before compile,
channel init or filesystem writes. When present, suppression happens before
Feishu send and HITL store persistence: the result is `{ ok: true, dry_run:
false, template, request_id, card_schema: "2.0", warnings: [{ code:
"FEED_SUPPRESSED" | "FEED_COALESCED", reason, suppressed_count,
next_allowed_at }] }` (plus compiled warnings, no `message_id`), and a
suppressed/coalesced send never ACKs the inbox or completes the reaction.
Approval priority bypasses suppression; omitted `feed_dedup` leaves behavior,
response shape and disk writes unchanged. The same surface is available in CLI
as `--feed-dedup-path <path>`; the one-step CLI equivalent is
`agent-lark-send --ack-message-id <id> [--ack-lease-id <lease>] [--no-reaction]`
(ACK last, after send + persist/readback; failures never ACK or hide the
outcome).

MCP subtraction defaults match templates and CLI: omitted `allow_input`
resolves to `false` with no rendered input control across all eight built-ins,
external templates and raw requests, recommended options keep
`style: "primary"` in template order, and explicit option styles are preserved
without MCP rewriting. `send_decision_card` accepts optional `intent`
(`success|info|warning|error`) and option `recommended: true` selects the
first flagged option as the primary highlight without reordering; the MCP
`store_path` precedence is explicit `store_path` > server `storePath` >
configured `hitlStorePath` > `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` >
`<packageRoot>/.runtime/hitl-requests.json`, and live sends verify persisted
state via readback (failing closed with orphan-card locking). Card output uses
`{ width_mode: "fill", update_multi: true }` and UX-009 tables driven by
`ImCapabilityProfile.table`: native by default, `px_scroll` widths within
`100px..260px` (or `percent_fit`'s `UX-008` damped weights
`min(max(1, maxVisualWidth), 48) ^ 0.65` and largest-remainder percentages,
or `auto` leaving widths to the client), explicit widths verbatim,
`freeze_first_column` auto at 3+ columns with explicit override, pagination
default/max 10, `row_height: "auto"` without a default `row_max_height`,
`header_lines: 2`, `lark_md` cells (plain-text profiles emit `text` and strip
bare backticks), and `kv_cards` only for explicit mode, unsupported profiles,
or hard limits (> 50 columns, > 100 rows, > 5 tables per card, code fences),
weighted `metric_row` columns, and `img` `scale_type: "fit_horizontal"`. All surfaces run the unified L4 pipeline
whose sanitized warnings propagate and whose stage failures degrade to a valid
Card 2.0 fallback element (`L4_PIPELINE_FALLBACK`); long card replies fold
fenced code/appendix sections over 2048 UTF-8 bytes
(`LONG_REPLY_BLOCK_FOLDED`) and chunk to 28,672 UTF-8 bytes
(`CARD_PAYLOAD_OVER_BUDGET` degradation never throws). In `v1.2.2`, reply
normalization preserves CommonMark fenced code blocks (` ``` ` / `~~~`)
verbatim and emits non-blocking, non-mutating format warnings
(`MALFORMED_TABLE`, `TITLE_HEADING_MISMATCH`, `MULTIPLE_H1_HEADINGS`,
`LITERAL_ESCAPED_NEWLINE`, `LONG_UNSTRUCTURED_MARKDOWN`); unreleased builds
additionally emit `FULLWIDTH_PIPE_PSEUDO_TABLE` for hand-built fullwidth
vertical bar pseudo-tables. Prefer
`--text-file <path>` or stdin `--text-file -` for multi-line `agent-lark-reply`
messages.

The three inbox tools share the same consumer logic as
`agent-lark-ui inbox pull|ack` and need no Feishu credentials; an unset
`AGENT_LARK_INBOUND_INBOX_DIR` returns `INBOX_NOT_CONFIGURED` with zero writes.
Peek never creates directories or leases; claim returns whole dispatchable
groups under one shared lease per group in deterministic
`(received_at, message_id)` order; ACK is idempotent and requires the matching
unexpired `lease_id` for `in_flight` records. With
`AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` (default `false`), peek and claim use
the same `(chat_id, trimmed root_id)` topic partitions as bridge dispatch
(`deriveTopicBatchId`, empty-root fallback last, ACK stays by `message_id`).
Derived inbound payloads and inbox records include additive deterministic
`context_hint` (`has_explicit_mention`, `thread_root_id`,
`related_request_id`, `delivery_intent` = `steer` | `queue`, default `queue`),
and batch payloads propagate the first ordered record's hint. Steer intents
(`/steer`, `!steer`, `/stop`, explicit mention or matched `related_request_id`)
bypass the coalesce window under Early Flush (`AGENT_LARK_INBOUND_EARLY_FLUSH`,
default `true` when the inbox is enabled), and fresh follow-up batches in the
same thread root carry additive `append_of` (`AGENT_LARK_INBOUND_APPEND_MERGE`,
default `true`). Incoming `im.message.recalled_v1` events mark matching inbox
records `recalled` (terminal, excluded from claim/peek/retry/sweep/GC-resurrect;
`ackInboundMessages`, MCP `ack_inbound_messages`, and CLI
`agent-lark-ui inbox ack` all return a `recalled` bucket (in both JSON and
text output), never `acked`); outbound
`agent-lark-ui recall` calls `im.message.delete` once and fails closed with
sanitized `FEISHU_API_ERROR`. New `recalled` records are one-way compatible:
do not share the inbox directory with a 1.0.0 reader or downgrade in place;
quiesce, drain/archive or delete the records, then start the older reader on
a clean inbox. The gateway remains a v1.2.2
Doorbell: its `Idempotency-Key` and `batch_id` never rotate, and delivery is
at-least-once. Inbox logs are structured (`inbound_dispatch` /
`inbound_dead_letter`) with sanitized errors; all errors use the closed
whitelist `{name,message,status,code,feishu_code}` plus secret and
Authorization/Bearer scrubbing. Revision GC keeps the newest two files per
record by default, validates the whole group first and defers active delivery
leases. History sweep `start_time` is floored to Unix seconds while cursors
stay in milliseconds, and webhook requests use
`User-Agent: agent-lark-ui/<package version>` from `package.json`.

## Install the agent skill

Copy or symlink `skills/agent-lark-ui` into your client's skills directory,
or let `agent-lark-ui setup --client codex|claude|cursor --install-skill`
copy `SKILL.md` and `references/*.json` for you (pass `--skill-dir <dir>` to
override the destination). The per-client defaults are
`~/.codex/skills/agent-lark-ui` (or `$CODEX_HOME/skills/agent-lark-ui`),
`~/.claude/skills/agent-lark-ui` and `~/.cursor/skills/agent-lark-ui`.
`SKILL.md` is the concise routing index; the `references/` directory holds the
generated template and blocks schemas. From a global install the skill lives
at `$(npm root -g)/agent-lark-ui/skills/agent-lark-ui`. Do not edit `SKILL.md`
manually.

## Run the bridge persistently

`agent-lark-bridge` is a long-running foreground process with graceful
SIGINT/SIGTERM shutdown. It needs an env file (`AGENT_ENV_FILE`, or
`--env-file /absolute/path/to/agent-lark-ui.env`, or the unified env order)
and, by default, a reachable `AGENT_WEBHOOK_URL`; card clicks resolve back to
your webhook only while it runs. It also accepts `--version`/`-v` and
`--help`/`-h`.

For a zero-webhook card-click loop, run `agent-lark-bridge --local-hitl` (or
set `AGENT_HITL_LOCAL_ONLY=1`): no `AGENT_WEBHOOK_URL` is required, card
clicks commit directly to the shared local `AGENT_HITL_STORE`, and the MCP
`wait_for_decision` tool polls that store locally (no network, no
credentials). If a valid `AGENT_WEBHOOK_URL` is also set, inbound message
forwarding and Durable Inbound Delivery timers/sweeps keep working while card
clicks still commit locally. Without a webhook, inbound forwarding and durable
inbox dispatch are disabled (with one sanitized startup warning when an inbox
directory is configured and pre-existing inbox files left untouched).
`FEISHU_DOMAIN=feishu` (default) connects to `open.feishu.cn`; set
`FEISHU_DOMAIN=lark` for the international Lark domain
(`open.larksuite.com`).

For a configured durable inbox, drain locally with the unified CLI (or the
matching MCP inbox tools):

```sh
agent-lark-ui inbox pull --peek --json
agent-lark-ui inbox pull --claim --limit 1 --json
agent-lark-ui inbox ack --message-id om_example_inbound_001 --lease-id lease_example_001 --json
```

`pull` defaults to a read-only `--peek`; `--claim` claims whole groups under
shared leases; `ack` is idempotent and lease-fenced for `in_flight` records.
No Feishu credentials are required for inbox consumer commands. Errors and
logs are sanitized and never include app secrets, webhook URLs or
Authorization headers.

Use a user-level process supervisor of your choice (for example a task runner
or supervisor that restarts the process on exit). On Linux with systemd, a
`systemd --user` unit looks like this:

```ini
# ~/.config/systemd/user/agent-lark-bridge.service
[Unit]
Description=agent-lark-ui Feishu bridge
After=network-online.target

[Service]
Environment=AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env
Environment=AGENT_WEBHOOK_URL=https://agent.example.com/api/hooks/lark/xxxxxxxxxxxx
ExecStart=agent-lark-bridge
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now agent-lark-bridge.service
```

On macOS, use your preferred user-level process supervisor with the same
environment variables and `ExecStart` equivalent.

## Troubleshooting

- **Env file not found** — the explicit `--env-file` path does not exist;
  create it at `/absolute/path/to/agent-lark-ui.env` with `chmod 600` or via
  `agent-lark-ui init`, or point `AGENT_ENV_FILE` at the right file.
- **Missing credentials** — neither `LARK_APP_ID`/`LARK_APP_SECRET` nor
  `FEISHU_APP_ID`/`FEISHU_APP_SECRET` is set. Run `agent-lark-ui doctor` to
  see the resolved env file and missing keys; a `.env` in the current working
  directory is read only after explicit/env-var paths, and non-empty process
  environment values win over file values.
- **Client shows no tools** — the client env block is missing `AGENT_ENV_FILE`
  or the `command` is wrong; `agent-lark-mcp` speaks JSON-RPC on stdin and
  parses only `--version`/`-v`, `--help`/`-h` and `--env-file`. Use
  `agent-lark-ui setup --client codex|claude|cursor` to write a known-good
  entry.
- **Bridge exits at startup** — `AGENT_WEBHOOK_URL` is required in default
  mode. For a local-only card-callback loop without a webhook, start
  `agent-lark-bridge --local-hitl` (or set `AGENT_HITL_LOCAL_ONLY=1`) and await
  clicks with the MCP `wait_for_decision` tool against the shared
  `AGENT_HITL_STORE`.
- **Inbox tools or `inbox pull` return `INBOX_NOT_CONFIGURED`** — set
  `AGENT_LARK_INBOUND_INBOX_DIR` in the env file or process environment. Peek
  and other read paths never create the directory; no Feishu credentials are
  required to inspect or drain a configured inbox. Use `inbox pull --claim`
  then `inbox ack --lease-id <lease_id>` (or the MCP `claim_inbound_batch` /
  `ack_inbound_messages`) to complete deliveries; the gateway idempotency key
  does not rotate.
- **Lark international app** — set `FEISHU_DOMAIN=lark` to use
  `sdk.Domain.Lark` and `open.larksuite.com`; the default `feishu` uses
  `open.feishu.cn`.
- **Bridge connects but receives no messages** — publish an app version and
  subscribe to `im.message.receive_v1` over long connection, with the receive
  scopes from [`permissions/feishu-full-bridge.json`](permissions/feishu-full-bridge.json).
- **`node` not found on `PATH`** — install Node.js >= 22 and make sure `node`,
  `npx` and the installed bins are on the `PATH` of the process supervisor or
  MCP client.
- **`npx` on Node.js 26+ intercepts `--env-file`** — keep `--` between the
  package spec and the bin name (as in the commands above, for example
  `npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz -- agent-lark-mcp --env-file /absolute/path/to/agent-lark-ui.env`),
  or use the installed bin / `AGENT_ENV_FILE` instead.
