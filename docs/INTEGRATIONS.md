# Integrations

This guide configures external agents and MCP clients against `agent-lark-ui`,
installs the agent skill, and runs the bridge as a long-lived process. Every
path and credential below is a placeholder.

## Before you start

1. Install the package from the current tag tarball:

   ```sh
   npm install -g https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz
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
   default → `open.feishu.cn`; `lark` → `open.larksuite.com`) (see
   [`QUICKSTART.md`](QUICKSTART.md)).

3. Set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` in every client
   configuration and every bridge process.

The canonical MCP launch command is the installed bin or:

```sh
npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz -- agent-lark-mcp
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
  -- npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz -- agent-lark-mcp
```

Or edit `~/.codex/config.toml` directly:

```toml
[mcp_servers.agent-lark-ui]
command = "npx"
args = ["--yes", "--package", "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz", "--", "agent-lark-mcp"]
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
  -- npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz -- agent-lark-mcp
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
        "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz",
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
        "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz",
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
The server exposes the eleven MCP tools:
`list_decision_templates`, `get_decision_template_schema`,
`get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
`cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`,
`get_decision_status`, `get_decision_metrics`, and `wait_for_decision`
(pure-local credential-free polling of the shared HITL store; poll interval
`10..5000` ms, timeout default `30000` ms up to `600000` ms).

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
  `npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz -- agent-lark-mcp --env-file /absolute/path/to/agent-lark-ui.env`),
  or use the installed bin / `AGENT_ENV_FILE` instead.
