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

   Fill in `LARK_APP_ID`, `LARK_APP_SECRET`, `AGENT_WEBHOOK_URL` and
   `ALLOWED_USER_IDS` (see [`QUICKSTART.md`](QUICKSTART.md)).

3. Set `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` in every client
   configuration and every bridge process.

The canonical MCP launch command is the installed bin or:

```sh
npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-mcp
```

`agent-lark-mcp` is a stdio JSON-RPC 2.0 server: newline-delimited messages
on stdin and stdout. It does not parse argv, so all configuration is injected
by the client through its `env` map (`--env` for `codex mcp add`, `-e` for
`claude mcp add`, or the JSON/TOML `env` block).

## Codex CLI

Register the server with the CLI:

```sh
codex mcp add agent-lark-ui \
  --env AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env \
  -- npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-mcp
```

Or edit `~/.codex/config.toml` directly:

```toml
[mcp_servers.agent-lark-ui]
command = "npx"
args = ["--package", "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz", "agent-lark-mcp"]
env = { AGENT_ENV_FILE = "/absolute/path/to/agent-lark-ui.env" }
```

If `agent-lark-mcp` is on your `PATH` from the global install, `command` can
be `"agent-lark-mcp"` with an empty `args` array; keep `AGENT_ENV_FILE` in
`env`.

## Claude Code

Register the server with the CLI:

```sh
claude mcp add --transport stdio agent-lark-ui \
  -e AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env \
  -- npx --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz agent-lark-mcp
```

Or commit a project-local `.mcp.json`:

```json
{
  "mcpServers": {
    "agent-lark-ui": {
      "command": "npx",
      "args": [
        "--package",
        "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz",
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

## Cursor and other stdio MCP clients

Add the same `mcpServers` entry to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agent-lark-ui": {
      "command": "npx",
      "args": [
        "--package",
        "https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v0.9.1.tar.gz",
        "agent-lark-mcp"
      ],
      "env": {
        "AGENT_ENV_FILE": "/absolute/path/to/agent-lark-ui.env"
      }
    }
  }
}
```

Any client that accepts a stdio server `command`, an `args` array and an
`env` map works the same way. The server exposes the ten MCP tools:
`list_decision_templates`, `get_decision_template_schema`,
`get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
`cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`,
`get_decision_status`, `get_decision_metrics`.

## Install the agent skill

Copy or symlink `skills/agent-lark-ui` into your client's skills directory.
`SKILL.md` is the concise routing index; the `references/` directory holds the
generated template and blocks schemas. From a global install the skill lives
at `$(npm root -g)/agent-lark-ui/skills/agent-lark-ui`. Do not edit `SKILL.md`
manually.

## Run the bridge persistently

`agent-lark-bridge` is a long-running foreground process with graceful
SIGINT/SIGTERM shutdown. It needs `AGENT_ENV_FILE` and a reachable
`AGENT_WEBHOOK_URL` in its environment; card clicks resolve back to your
webhook only while it runs.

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

- **Env file not found** — the path in `AGENT_ENV_FILE` does not exist; create
  it at `/absolute/path/to/agent-lark-ui.env` with `chmod 600`.
- **Missing credentials** — neither `LARK_APP_ID`/`LARK_APP_SECRET` nor
  `FEISHU_APP_ID`/`FEISHU_APP_SECRET` is set; a `.env` in the current working
  directory is not read.
- **Client shows no tools** — the client env block is missing `AGENT_ENV_FILE`
  or the `command` is wrong; `agent-lark-mcp` speaks JSON-RPC on stdin and
  does not parse argv.
- **Bridge exits at startup** — `AGENT_WEBHOOK_URL` is required by the
  bridge.
- **Bridge connects but receives no messages** — publish an app version and
  subscribe to `im.message.receive_v1` over long connection, with the receive
  scopes from [`permissions/feishu-full-bridge.json`](permissions/feishu-full-bridge.json).
- **`node` not found on `PATH`** — install Node.js >= 22 and make sure `node`,
  `npx` and the installed bins are on the `PATH` of the process supervisor or
  MCP client.
