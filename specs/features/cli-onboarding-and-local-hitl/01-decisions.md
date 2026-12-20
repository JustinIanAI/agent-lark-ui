# 01 — Architecture Decision Records

Scope: Wave 2 (`cli-onboarding-and-local-hitl`), Slice B1 + Slice B2. Every
decision below is frozen for the governed slices unless Gate 1 review reopens
it. Decisions marked "locked" restate a constraint from the Phase 0 task
brief and are not open to renegotiation inside the slices.

---

## ADR-CLH-001 — Two implementation slices, frozen version and dependency set

**Status**: Accepted (locked)

**Context**: Wave 2 bundles two different risk surfaces: (a) a broad but
mostly additive CLI/onboarding and configuration-default surface; and (b) a
callback-semantics, async-polling and SDK-domain surface. Mixing them into
one PR would make review of the local HITL loop depend on CLI parsing,
permission handling and docs churn. The package is `v0.9.1`; Wave 1 just
locked docs and packaging rules on top of it.

**Decision**:
- Deliver **Slice B1** and **Slice B2** as two implementation PRs, in that
  order; B2 depends on B1 (see `00-context.md` §5).
- `package.json#version` stays `0.9.1` in Phase 0, B1 and B2; `package-lock.json`
  is not modified. The only permitted `package.json` change in B1 is one
  `bin` key (`"agent-lark-ui": "bin/agent-lark-ui.mjs"`); B2 changes no
  package metadata.
- `dependencies` stays exactly `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`;
  no `devDependencies` are introduced. All new modules use Node built-ins and
  existing package code only.
- Phase 0 changes exactly the six capsule files and merges nothing.

**Rejected**:
- *One combined B1+B2 PR* — widens the callback-security review surface and
  blocks independent review of CLI onboarding; the brief prefers two clean
  slices.
- *Bump to `0.10.0`* — the version change belongs to release preparation and
  would break docs/skill version locks (`test/security-external-template.test.mjs:511`,
  `test/user-docs-onboarding-guard.test.mjs:1225-1240`).
- *New dependencies (TOML parser, prompt library, CLI framework)* — the
  dependency freeze is explicit and the required TOML/JSON work is small and
  deterministic with `node:fs`, `node:path`, `node:os`, `node:readline`.

**Consequence**: Reviewers verify each PR from its own closed write scope.
Any accidental dependency/version edit fails the contract gates immediately.

---

## ADR-CLH-002 — Unified `agent-lark-ui` dispatcher and bin-level meta flags

**Status**: Accepted

**Context**: Six bins exist today, each with its own top-level file
(`bin/agent-lark-*.mjs`). There is no shared version reporting; `agent-lark-mcp`
never reads argv; `agent-lark-bridge` has no CLI parser. `agent-lark-ui`
must expose `init`, `doctor`, `setup`, `send`, `reply`, `bridge`, `mcp`, `help`
and delegate without duplicating business logic.

**Decision**:
- Add `bin/agent-lark-ui.mjs` (executable, `#!/usr/bin/env node`) calling
  `runAgentLarkUi(argv, io)` from a new `src/cli.mjs`; register it in
  `package.json#bin` as `"agent-lark-ui": "bin/agent-lark-ui.mjs"`.
- Add `src/cli-meta.mjs` with `readPackageVersion()` that reads
  `package.json` relative to `import.meta.url` on every invocation (no
  hard-coded `0.9.1` literal) and shared helpers to detect a sole
  `--version`/`-v` argument and to print it. Output is exactly the version
  string plus `\n`, exit code `0`, no env/config/file reads beyond the
  package's own `package.json`, no network.
- Every bin checks the meta flag **before** loading config or delegating:
  `agent-lark-ui`, `agent-lark-send`, `agent-lark-reply`,
  `agent-lark-bridge`, `agent-lark-image`, `agent-lark-table`,
  `agent-lark-mcp`. `--version`/`-v` is accepted only as the sole argument;
  mixed with other arguments it is a usage error (exit 2) for bins that have
  argument parsing.
- Extract bridge CLI logic into `src/bridge-cli.mjs`
  (`runBridgeCli(argv, io)`) and MCP argv handling into `src/mcp-cli.mjs`
  (`handleMcpCli(argv, io)`), called from both the legacy bin and the unified
  dispatcher. Library `main(argv, io)` functions
  (`src/decision-send.mjs`, `src/reply.mjs`, etc.) remain the delegation
  targets and keep their existing single-argument behavior.
- `bin/agent-lark-mcp.mjs` **must retain the literal substring**
  `process.exitCode = await runMcpStdio();` because
  `test/security-external-template.test.mjs:516` asserts it, and must not
  contain `templateFile` or `templatesDir`. With no argv it takes the exact
  existing stdio path; `--version`/`-v`, `--help`/`-h`, and
  `--env-file <path>` are handled in `src/mcp-cli.mjs` before that call.
- `agent-lark-mcp --help` prints usage plus the current tool names from
  `MCP_TOOLS` (so it reflects 10 tools in B1 and 11 in B2 without a hard-coded
  list) and exits 0; unknown arguments fail closed with exit 2. With zero
  arguments behavior is unchanged.
- Unified subcommands: `init`, `doctor`, `setup` implemented in new modules;
  `send` delegates to `decision-send.main`; `reply` to `reply.main`; `bridge`
  to `runBridgeCli`; `mcp` to `handleMcpCli`; `help` prints usage. No
  arguments prints help and exits 0. `agent-lark-ui <sub> --help` delegates
  to that subcommand's help. Unknown subcommand prints usage to stderr and
  exits 2.
- `agent-lark-ui [--env-file <path>] <subcommand> ...` accepts a leading
  global `--env-file` and forwards it to subcommands that accept it; a
  duplicate `--env-file` at the subcommand level is a usage error (exit 2).
- No `table` or `image` subcommands are added in Wave 2; the brief's
  subcommand list is exact.

**Rejected**:
- *Spawn child processes from the unified CLI* — slower, harder to inject
  streams/tests, and leaks argv handling into shell quoting.
- *Hard-code version constants in each bin* — violates the dynamic-read
  requirement and drifts on release.
- *Rewrite `agent-lark-mcp` bin into a full CLI wrapper* — would break the
  test-locked literal wiring and risk the stdio hot path; a narrow argv
  branch preserves both.

**Consequence**: All bins report the installed package version consistently,
and the unified CLI composes existing library entrypoints without a second
implementation of send/reply/bridge/mcp logic.

---

## ADR-CLH-003 — `doctor` is presence-only, read-only, and structured

**Status**: Accepted

**Context**: Users need a fast way to see which credential, env file, chat
default, webhook, store path and Node version is present before a live send
or bridge start. Diagnostics are a classic secret-leak surface.

**Decision**:
- `agent-lark-ui doctor` runs only presence/format/permission checks and
  never echoes any credential, secret, webhook URL, or env-file value. It
  reports only presence/variant/status, never values for credentials.
- Checks are emitted as an ordered array of
  `{ name, status: "ok"|"warn"|"fail"|"skip", detail, hint? }` with a
  deterministic order (§`02-design.md` §4): `node_version`, `package_version`,
  `env_file`, `app_id`, `app_secret`, `chat_id_default`, `hitl_store`,
  `store_writable`, `webhook_url`, and (only with `--live`) `token_probe`.
- Required minimum checks from the brief: Node major >= 22; env-file
  resolution; presence of `FEISHU_APP_ID`/`FEISHU_APP_SECRET` (and `LARK_*`
  aliases) / `FEISHU_CHAT_ID` or `LARK_CHAT_ID` /
  `AGENT_HITL_STORE` (or `FEISHU_HITL_STORE`) / `AGENT_WEBHOOK_URL`;
  store directory writability. Optional `--live` probes token acquisition
  through the SDK.
- `doctor` never creates or modifies files, never creates directories to
  "test" writability (it checks the nearest existing ancestor's `W_OK`
  access), and does not require credentials to run.
- `--live` requires credentials; if absent it emits a `skip` check with a
  hint and does not fail by itself (the missing credential checks already
  fail). A failed live probe emits `fail` with an actionable hint and a
  sanitized error code/message; the token itself is never printed.
- `--json` prints one JSON object `{ ok, version, env_file, store_path,
  checks }`; human output prints one line per check. Exit code is `0` when no
  check has `status: "fail"`, `1` when at least one check fails, and `2` for
  usage/config errors (unknown flag, unreadable explicit `--env-file`).
- `--env-file <path>` selects the env file for resolution; resolution follows
  the unified order in ADR-CLH-006. Effective credential presence follows
  the existing config rule: process env value wins over env-file value.

**Rejected**:
- *Printing App ID or webhook origin* — not required and creates a leak
  surface; presence-only is stricter and simpler to test.
- *Active write probe (`mkdir` + delete) for store writability* — mutates
  user directories during a diagnostic; `W_OK` on the nearest existing
  ancestor is read-only and sufficient.
- *Failing doctor with exit 1 on warnings* — warnings (e.g., no chat default,
  no webhook) are legitimate configurations when explicit flags are always
  passed.

**Consequence**: `doctor` is safe to run in CI, in support sessions, and on
machines with only partial configuration; tests can assert presence-only
behavior by scanning output for a unique secret sentinel.

---

## ADR-CLH-004 — `init` is fail-closed, `0600`, non-destructive, and silent about secrets

**Status**: Accepted

**Context**: Users need a one-command way to create an env file without
hand-copying `.env.example`, but an onboarding command that prints secrets,
overwrites an existing env file, or creates world-readable files is worse than
no command.

**Decision**:
- `agent-lark-ui init` supports flags
  `--env-file <path>`, `--app-id <id>`, `--app-secret <secret>`,
  `--chat-id <oc_...>`, `--webhook-url <url>`, `--force`, `--dry-run`,
  `--json`, `--help`. Default target path is
  `$XDG_CONFIG_HOME/agent-lark-ui/.env` when `XDG_CONFIG_HOME` is set,
  otherwise `~/.config/agent-lark-ui/.env`.
- On a TTY with missing required values, it prompts interactively for the
  app id and app secret (secret input is not echoed to the terminal) and
  optionally the chat id. On a non-TTY with `--app-id` or `--app-secret`
  missing, it fails closed with exit 2, prints an actionable error, and
  writes nothing.
- If the target exists and `--force` is not set: exit 1 with
  `code: "ENV_FILE_EXISTS"`, zero writes. With `--force`, atomically replace
  via a same-directory temp file created with mode `0600`, `chmod 0600`, then
  `rename`; parent directories are created with mode `0700` (existing parent
  permissions are not loosened).
- Written file content uses canonical `LARK_APP_ID=` / `LARK_APP_SECRET=`
  keys (values as supplied), optional `FEISHU_CHAT_ID=` only when provided,
  optional `AGENT_WEBHOOK_URL=` only when provided, plus a short header
  comment; no other environment keys are copied. Values are validated for
  length/control characters; invalid values fail closed before any write.
- The secret value never appears on stdout or stderr: human output reports
  only the target path and created/overwritten status; `--json` returns
  `{ ok, env_file, created, overwritten, keys: [...] }` with key names only.
  Error messages never include the secret.
- `--dry-run` prints the target path, intended file mode, and key names; it
  writes nothing and creates no directories.

**Rejected**:
- *Copying `.env.example` verbatim and substituting* — the shipped template
  contains unrelated keys and placeholder secrets; a minimal canonical file
  avoids copying stale values into a user's real config.
- *Creating a `0600` file then `chmod` after writing* — a transient window
  with loose mode is possible; write the temp file with `mode: 0o600` and
  `chmod` before rename.
- *Prompting on non-TTY by reading stdin as a fallback* — ambiguous and can
  hang CI; fail closed with explicit flags required.
- *Accepting secret via `--app-secret` only and rejecting interactive input* —
  interactive prompt is needed for the one-command onboarding path; flags
  remain for automation.

**Consequence**: `init` can be tested in isolated `HOME`/`XDG_CONFIG_HOME`
fixtures with mode assertions, overwrite assertions, and secret-sentinel
scans across both streams.

---

## ADR-CLH-005 — `setup` writes client configs idempotently, previews with `--dry-run`, and copies the packaged skill cleanly

**Status**: Accepted

**Context**: Setting up Codex CLI, Claude Code, and Cursor currently requires
manual TOML/JSON editing as documented in `docs/INTEGRATIONS.md`. The setup
command must not corrupt unrelated client settings, must not embed secrets,
and must work without new dependencies. Existing tooling is absent on some
machines, so deterministic file-based setup is safer than shelling out to
client CLIs.

**Decision**:
- Command shape:
  `agent-lark-ui setup --client codex|claude|cursor [--install-skill]
  [--dry-run] [--env-file <path>] [--command <path>] [--out <path>]
  [--skill-dir <dir>] [--force] [--json]`.
- Target files and formats (no shell execution):
  - `codex`: `${CODEX_HOME:-$HOME/.codex}/config.toml`, add/merge the
    `[mcp_servers.agent-lark-ui]` table with `command` (default resolved
    `agent-lark-mcp` bin path or `agent-lark-mcp`), `args = []`, and
    `env = { AGENT_ENV_FILE = "<resolved env file path>" }`.
  - `claude`: `<cwd>/.mcp.json` (project file), add/merge
    `mcpServers.agent-lark-ui` with `command`, `args: []`, and
    `env: { AGENT_ENV_FILE: "<path>" }`; print the equivalent
    `claude mcp add ...` command for reference.
  - `cursor`: `${HOME}/.cursor/mcp.json`, add/merge
    `mcpServers.agent-lark-ui` with the same stdio shape.
  - `--out <path>` overrides the config target path (used by tests and
    custom installs). `--command` overrides the MCP command string.
- `--env-file` precedence for the value written into `env.AGENT_ENV_FILE`:
  explicit `--env-file` → `AGENT_ENV_FILE` → `FEISHU_ENV_FILE` → resolved
  existing env file from the unified order → error (exit 2) if none can be
  determined. No secrets are ever read from or written into the client
  config; only the env-file path is recorded.
- **Default behavior vs preview**: without `--dry-run`, `setup` performs the
  idempotent configuration (and with `--install-skill` installs the skill).
  `--dry-run` is the safe preview mode: it prints the exact planned file
  paths, config snippet/JSON, and skill copy operations, writes nothing,
  creates no directories, and exits 0 only when the plan is valid and
  conflict-free. Dry-run never masks validation errors: invalid existing
  client config, a conflicting or non-canonical `agent-lark-ui` entry,
  missing skill source, or a missing env-file path fails closed with the
  same exit code (1, or 2 for usage/env-path errors) and zero writes as
  without `--dry-run`; `--dry-run --force` previews a forced replacement and
  exits 0. Every mutation first builds the complete new content and
  validates it; on any validation error, zero files are written.
- Idempotency and safety:
  - JSON clients: parse existing file with `JSON.parse`; preserve all
    unrelated top-level keys and all other `mcpServers` entries; preserve key
    order where practical. Invalid JSON, a non-object root, or a non-object
    `mcpServers` fails closed (exit 1, zero writes). If an identical
    `mcpServers.agent-lark-ui` entry already exists, report
    `status: "already_configured"` and exit 0 without rewriting. If a
    different entry exists, fail closed with `code: "MCP_SERVER_EXISTS"`
    unless `--force` is passed (which replaces only that entry).
  - TOML client: zero-dependency TOML key-path-aware line scanner. It decodes
    table headers and dotted/inline key assignments outside comments and
    strings, including bare, basic-quoted (`"..."`) and literal-quoted
    (`'...'`) key segments with arbitrary whitespace around dots/brackets.
    Only the exact canonical bare header `[mcp_servers.agent-lark-ui]` is
    recognized as the managed block: identical normalized block →
    `already_configured`; different → `MCP_SERVER_EXISTS` unless `--force`
    (which replaces only that canonical block up to the next table header).
    Any non-canonical declaration whose decoded key path is exactly
    `['mcp_servers']` (the container itself) or equals/extends
    `['mcp_servers','agent-lark-ui']` fails closed with
    `MCP_SERVER_EXISTS` (exit 1, zero writes), even with `--force`; this
    covers equivalent forms such as `[mcp_servers."agent-lark-ui"]`,
    `[ mcp_servers . 'agent-lark-ui' ]`, `[[mcp_servers.agent-lark-ui]]`,
    `mcp_servers.agent-lark-ui = ...`, `agent-lark-ui = ...` under
    `[mcp_servers]`, an exact `[mcp_servers]` container header, and inline
    container definitions `mcp_servers = { ... }` at root. `--force` never
    edits these non-canonical forms. **Unrelated sibling declarations are
    not conflicts**: decoded paths beginning `['mcp_servers','<other>']`
    (e.g. `[mcp_servers.other]`, `[mcp_servers."other"]`,
    `mcp_servers.other.command = ...`) are preserved byte-for-byte and do not
    block appending the canonical block. Malformed header/key syntax fails
    closed with `INVALID_CLIENT_CONFIG` (exit 1, zero writes). If no
    canonical or conflicting declaration exists, append the canonical block
    at EOF. No other tables/keys are rewritten.
  - Backups: before modifying an existing file, write a backup at
    `<target>.bak` only if that backup does not already exist (never
    overwrite an earlier backup); new files are created `0600`; existing
    files are replaced atomically via same-directory temp + rename preserving
    the existing mode where practical and never widening permissions.
- **`--install-skill`**: copy the packaged `skills/agent-lark-ui/` contents
  (`SKILL.md` and `references/*.json`) into the client skill directory:
  default `${CODEX_HOME:-$HOME/.codex}/skills/agent-lark-ui` for codex,
  `${HOME}/.claude/skills/agent-lark-ui` for claude, and
  `${HOME}/.cursor/skills/agent-lark-ui` for cursor; `--skill-dir <dir>`
  overrides the exact destination directory. Create only the destination
  parent path; copy regular files from the package skill directory; do not
  delete or modify unrelated files already present in the destination; do
  not follow symlinks out of the package skill source. `--dry-run` lists the
  planned copies without creating directories or files.
- Output: human lines describing status/actions/paths; `--json` returns
  `{ ok, client, status, dry_run, config_path, config_changed, skill_path?,
  skill_files?, backup_path?, mcp_command? }`; no secret values. Exit codes:
  0 success/already configured/valid dry-run preview, 1 conflict/IO/validation
  error (including under `--dry-run`), 2 usage/config error.

**Rejected**:
- *Shelling out to `codex mcp add` / `claude mcp add` by default* — exec
  behavior depends on client availability and versions; unsupported clients
  would produce inconsistent state. The spec prints exact equivalent commands
  for users who prefer the client CLI.
- *Requiring a TOML library* — violates the zero-dependency freeze; the
  narrow table block is handled deterministically with line scanning and
  covered by tests.
- *Overwriting the whole config or the whole `mcpServers` map* — would destroy
  unrelated user settings; merge-only is mandatory.
- *Silent overwrite of a conflicting existing `agent-lark-ui` server* —
  fails closed with `--force` opt-in.

**Consequence**: `setup` is deterministic, testable in isolated tmp dirs and
fake `HOME`/`CODEX_HOME`, safe by default, and leaves existing user config
intact except for the single `agent-lark-ui` MCP server entry and the
package-owned skill directory.

---

## ADR-CLH-006 — Unified `.env` discovery order, with legacy aliases and cwd `.env`

**Status**: Accepted (locked precedence core; backward compatibility added)

**Context**: `src/config.mjs` currently resolves explicit → `AGENT_ENV_FILE` →
`FEISHU_BRIDGE_ENV_FILE` → `FEISHU_ENV_FILE` → `<package-root>/.env` and
explicitly ignores `cwd/.env`. The Wave 2 brief fixes the unified order
`--env-file` > `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` > `cwd/.env` across
bridge, send, reply, mcp, and `agent-lark-ui`. Existing tests
(`test/config.test.mjs:74-103`) and docs rely on legacy variables.

**Decision**:
- `resolveEnvFilePath` (single implementation in `src/config.mjs`, reused by
  every entrypoint and by the lightweight default resolver) resolves in this
  exact order:
  1. explicit `--env-file` / `explicitPath` (must exist; missing throws
     `ConfigError`, unchanged);
  2. `AGENT_ENV_FILE`;
  3. `FEISHU_ENV_FILE`;
  4. legacy `FEISHU_BRIDGE_ENV_FILE`;
  5. `<cwd>/.env` (new);
  6. legacy `<package-root>/.env` (last-resort, preserved for compatibility).
- Empty/whitespace env-var values are skipped; a present env-var path that
  does not exist is skipped (existing behavior); only an explicit path is
  required to exist.
- `resolveEnvFilePath` accepts an injectable `cwd` option defaulting to
  `process.cwd()` so tests are deterministic. `loadConfig` passes it through.
- `loadConfig`, lightweight command helpers, and all CLI entrypoints share
  this resolver. Process environment keys override env-file keys as today.
- `agent-lark-bridge` and `agent-lark-mcp` gain `--env-file <path>` and
  `--env-file=<path>` support (and `agent-lark-ui` accepts a leading global
  `--env-file` forwarded to subcommands). Existing `--env-file` support in
  send/reply/table/image is preserved.
- Docs state the new unified order; the old statement "cwd `.env` is not
  read" and "bridge/mcp do not accept `--env-file`" are removed in B1.

**Rejected**:
- *Dropping legacy `FEISHU_BRIDGE_ENV_FILE` or `<package-root>/.env`* — would
  break existing users/tests and violate backward compatibility; they follow
  the brief's core variables in the chain.
- *Keeping package-root `.env` ahead of cwd `.env`* — the unified brief
  requires cwd `.env` support; placing package-root last preserves it as a
  fallback without overriding a user's cwd file.
- *Loading `.env` implicitly in library functions that never loaded one* —
  the resolver remains explicit and opt-in at entrypoints; library behavior
  without env-file inputs is unchanged.

**Consequence**: Every entrypoint agrees on which env file is used; a user
who creates `.env` in the current directory is no longer surprised, while
explicit flags and modern env vars still take priority.

---

## ADR-CLH-007 — One HITL store path resolver across bridge, CLI, and MCP

**Status**: Accepted

**Context**: Today only `loadConfig`/bridge resolve
`AGENT_HITL_STORE`/`FEISHU_HITL_STORE` (`src/config.mjs:441-444`). The send
CLI hard-codes `DEFAULT_STORE_PATH` in its parser and applies
`path.resolve(options.store)` everywhere; MCP tools fall back to
`DEFAULT_STORE_PATH` and ignore env/config. A local loop only works if the
sender, bridge and MCP wait/status tools all read/write the same store.

**Decision**:
- Add a pure, credential-free helper (exported from `src/config.mjs`, also
  re-exported from `src/index.mjs`) that resolves the store path with
  precedence:
  1. explicit tool/CLI path (`--store` / `store_path` / programmatic
     `serverOptions.storePath`);
  2. `AGENT_HITL_STORE`;
  3. `FEISHU_HITL_STORE`;
  4. `<package-root>/.runtime/hitl-requests.json` (`DEFAULT_STORE_PATH`).
  Resolution is absolute (`path.resolve`) and reads process env first, then
  the resolved env file (honoring `--env-file` / env-file env vars).
- The helper must not require credentials, must not create directories or
  files, and must remain safe when no env file exists or an explicit env file
  is missing (missing explicit `--env-file` is a `ConfigError` surfaced as a
  usage/config error by CLI entrypoints that accept it).
- `loadConfig().hitlStorePath` uses the same helper (single source of truth).
- `agent-lark-send` (`--request`, `--status`, outbox, metrics, lifecycle,
  execution paths) resolves its store once in `main` after config-free env
  resolution and uses it in every branch; `--store` remains an explicit
  override. `parseDecisionSendArgs(argv)` alone keeps its current default for
  backward test compatibility; `main(argv)` applies env/default resolution.
- MCP server: `args.store_path` remains highest priority; otherwise
  `serverOptions.storePath` (programmatic injection) → configured
  `serverOptions.config.hitlStorePath`/env/file resolution → default. All
  store-backed tools (`send_decision_card`, lifecycle, status,
  metrics, receipts, and B2 `wait_for_decision`) use the same resolved path.
- Bridge continues to honor `AGENT_HITL_STORE` via `loadConfig()`; it uses
  the same helper for consistency.
- `MCP_SERVER_VERSION` remains `'0.9.1'` (test-locked); its value is not
  changed by this ADR.

**Rejected**:
- *Passing an extra env flag through every CLI call* — leaks the problem to
  users; unified resolution is the point of Wave 2.
- *Making `parseDecisionSendArgs` resolve env itself* — parser functions are
  pure and unit-tested without env; leaving the fallback in `main` preserves
  existing parser tests while making runtime behavior correct.
- *Resolving the store via `loadConfig()`* — `loadConfig` requires app
  credentials; pure-read commands (`--status`, `--outbox-status`,
  `wait_for_decision`) must work without credentials.

**Consequence**: Setting `AGENT_HITL_STORE` once is sufficient for the entire
local loop; explicit `--store`/`store_path` still wins for isolated tests
and multiple stores.

---

## ADR-CLH-008 — `FEISHU_CHAT_ID` / `LARK_CHAT_ID` default chat-id fallback

**Status**: Accepted

**Context**: Every live send currently requires `--chat-id` (or MCP
`chat_id`), which makes one-command onboarding and local agent loops verbose.
The brief requires environment-based default chat-id fallback with explicit
arguments always winning.

**Decision**:
- `loadConfig` exposes `defaultChatId` from `FEISHU_CHAT_ID` (primary) with
  `LARK_CHAT_ID` as fallback, trimmed; empty/unset → `''`. Config loading is
  lenient about format; consumers validate when they actually use the
  fallback (so unrelated dry-run/list/help/status paths never fail because
  of a stray env value).
- Add a lightweight credential-free helper `resolveDefaultChatId({ env,
  envFile, cwd, packageRoot })` that reads process env then env file using
  unified env resolution, and a validator using the existing chat-id shape
  `^oc_[A-Za-z0-9_-]{3,}$`.
- Precedence wherever the fallback applies (live modes below): explicit
  argument (`--chat-id` for send/reply/table/image; MCP `chat_id`) →
  `FEISHU_CHAT_ID` → `LARK_CHAT_ID` → existing error. An explicit argument is
  never overridden. If `--message-id` (or MCP message reply target) is
  supplied, the default chat id is ignored and the existing "exactly one of"
  rules are unchanged.
- Fallback is applied only in live target-required modes: live
  `agent-lark-send` sends (not dry-run, status, lifecycle,
  outbox/metrics/receipts, list/schema/help); live `agent-lark-reply` when
  neither `--message-id` nor `--chat-id` is given and not `--dry-run`; live
  `agent-lark-table` / `agent-lark-image` when neither target is given and
  not `--dry-run`; MCP `send_decision_card` when `dry_run:false` and
  `chat_id` is omitted. **Dry-run never receives the fallback for any
  command**: targetless dry-run previews stay unchanged (reply/table emit
  `target: null`), image dry-run still requires an explicit
  `--message-id`/`--chat-id` exactly as today, and an explicit dry-run target
  stays explicit. No implicit default target is injected into any dry-run
  output.
- If a default is present but invalid and is used, fail closed with a clear
  usage/config error mentioning `FEISHU_CHAT_ID`/`LARK_CHAT_ID` without
  echoing the value. If no default exists, the pre-existing error text is
  preserved.
- CLI parser functions accept an optional `{ defaultChatId }` option so
  direct parser calls without it keep their existing behavior/tests; `main`
  resolves the default via the env helper and passes it in. Because parsers
  must parse `--env-file` before env lookup, `main` performs a narrow
  pre-scan of `--env-file` / `--env-file=` only for default resolution
  (never for other flags), then calls the parser once.
- MCP `send_decision_card` does not change its schema property set; fallback
  is runtime-only. When omitted and no default exists, it keeps the
  `INVALID_TOOL_ARGUMENTS` `arguments.chat_id` error shape.

**Rejected**:
- *Auto-injecting the default into dry-run outputs* — would change existing
  dry-run JSON baselines and hide whether the target was explicit.
- *Validating `FEISHU_CHAT_ID` inside `loadConfig` for all commands* — would
  break help/status/dry-run listing commands for unrelated reasons.
- *Changing MCP schema to require/default `chat_id`* — the schema property
  set is test-locked (`test/mcp-server.test.mjs:1080+`) and dry-run sends do
  not need a chat id.

**Consequence**: Users can set one chat default for all CLIs and MCP, while
every explicit target and every existing error/JSON contract stays stable.

---

## ADR-CLH-009 — `wait_for_decision`: pure-local polling, bounded timeout, structured outcome

**Status**: Accepted (Slice B2)

**Context**: Local Codex CLI / Claude Code agents need to wait for a human
decision card click without a remote webhook. The shared
`HitlRequestStore` already persists resolution state atomically with
cross-process hot-sync. MCP tool calls run over newline-delimited stdio in
`runMcpStdio`, whose current loop awaits each message sequentially. The
audit guidance suggested a timeout and return shape; the brief fixes a hard
cap (for example 600 s) and needs a clean structured payload.

**Decision**:
- Add an 11th MCP tool `wait_for_decision`. Schema (`additionalProperties:
  false`): required `request_id` (same 1–128 pattern as other tools), optional
  `store_path` (1–1024 chars), optional `timeout_ms` (integer, default
  `30000`, minimum `0`, maximum hard cap `600000`), optional
  `poll_interval_ms` (integer, default `500`, minimum `10`, maximum `5000`).
  Out-of-range/non-integer values return the standard
  `INVALID_TOOL_ARGUMENTS` error and perform zero reads/writes beyond
  validation.
- Polling implementation lives in a new pure module `src/mcp-wait.mjs`
  (`waitForDecision({ requestId, storePath, timeoutMs, pollIntervalMs, now,
  sleep, signal })`) using the shared store-path resolver and read-only
  `HitlRequestStore.getStatus()`/record reads. It performs **no network
  calls, no credential lookup, no writes, and no directory creation**; a
  missing store path is treated as an empty store (found:false), not an
  error.
- Terminal detection: `resolved`, `applied`, `failed`, `cancelled`,
  `invalidated`, `expired`. If `expires_at` is in the past while status is
  still active (`pending`/`processing`), return an effective status
  `expired` (`expired: true`) without mutating the store.
- First read: if the request is missing, return immediately with
  `{ ok: false, code: "NOT_FOUND", tool: "wait_for_decision", found: false,
  request_id, status: null, ... }` (no polling for an unknown id; callers
  invoke wait after `send_decision_card` returns, which persists first).
- On terminal state: return `{ ok: true, tool: "wait_for_decision", found:
  true, request_id, status, decision_resolved, resolution, execution,
  message_id, chat_id, created_at, expires_at, updated_at, timed_out: false,
  expired, waited_ms, poll_count }`. `resolution`/`execution` mirror the
  store status fields.
- On timeout: return `ok: true` with `timed_out: true`, `code: "TIMEOUT"`,
  `found: true`, and the latest status payload (never `INTERNAL_ERROR`, never
  an MCP `isError` transport crash) so an agent can distinguish "not decided
  yet" from a failure. `timeout_ms: 0` performs a single immediate read.
- Poll scheduling computes `remaining = max(0, deadline - now())` and sleeps
  `min(poll_interval_ms, remaining)` before the next read; a full
  `poll_interval_ms` sleep happens only while at least that much budget
  remains, and the final sleep is shortened (possibly to zero) to stay
  within `timeout_ms` beyond one event-loop turn. Reads return immediately
  on terminal state. The clock/sleep are injectable for deterministic
  tests.
- Server loop limitation: `runMcpStdio` processes lines sequentially, so a
  long `wait_for_decision` occupies that server until it returns. The tool
  description and initialize instructions recommend short timeouts (e.g.
  default 30 s) and re-issuing; an internal abort `signal` is supported by
  the library function for programmatic embedders, but JSON-RPC
  `notifications/cancelled` interleaving is not added in Wave 2 (it would
  require reworking the stdio loop and ordering tests). This is documented,
  not silently claimed.
- Updates to `MCP_TOOLS`, `toolHandlers`, and the initialize instructions
  string (mention `wait_for_decision` and local loop) are required. Existing
  tests asserting 10 tools and exact tool-name arrays are updated in B2
  (10 → 11; `others.length === 9` → `10`), as is the skill index tool count
  (10 → 11).

**Rejected**:
- *Long-poll blocking forever or unbounded timeouts* — a leaked/stuck agent
  could hold a server indefinitely; the 600 s hard cap bounds the resource.
- *Returning `isError`/`INTERNAL_ERROR` on timeout* — timeout is a normal,
  expected outcome of waiting; a structured `timed_out`/`code: "TIMEOUT"`
  payload is unambiguous and does not look like a tool malfunction.
- *Returning `NOT_FOUND` only after the full timeout* — wastes up to 10
  minutes on a typo; immediate not-found is actionable.
- *Reimplementing store parsing in the tool* — reuse `HitlRequestStore`
  read-only APIs so cross-process hot-sync and revision selection stay
  consistent with bridge/CLI.
- *Adding a network/polling webhook client* — defeats the local zero-webhook
  loop and violates credential-free operation.
- *Processing stdio lines concurrently to support cancellation* — changes
  ordering semantics across the entire MCP server with broad regression
  risk; documented short-timeout guidance is the safer Wave 2 boundary.

**Consequence**: Local Codex/Claude agents get a deterministic, bounded,
credential-free wait tool whose result is a first-class structured payload;
tests cover immediate terminal, delayed resolution, timeout, not-found,
expiry, invalid arguments, store-path resolution and cross-process
visibility.

---

## ADR-CLH-010 — `agent-lark-bridge --local-hitl`: opt-in zero-webhook card resolution with all safety gates

**Status**: Accepted (Slice B2)

**Context**: Today `agent-lark-bridge` always requires `AGENT_WEBHOOK_URL`
(`bin/agent-lark-bridge.mjs:16` calls `loadConfig()` with
`requireWebhook:true`), and the callback handler only commits a resolution
after `forwardToWebhook` succeeds (`src/hitl-callback.mjs:343-430`). A local
agent can receive the human's click through the shared store if the bridge
commits locally, without running a webhook receiver. The callback path also
enforces critical safety gates that must not be weakened.

**Decision**:
- Add CLI flags on the bridge (`src/bridge-cli.mjs`, forwarded by
  `agent-lark-ui bridge`): `--local-hitl` and `--env-file <path>`, plus
  `--help`/`-h`, `--version`/`-v` from B1. Environment equivalent
  `AGENT_HITL_LOCAL_ONLY` accepts the existing boolean vocabulary
  (`true/1/yes/on` vs `false/0/no/off`, case-insensitive; empty/unset =
  false; any other non-empty value fails closed with `ConfigError`). CLI
  `--local-hitl` enables the mode; there is no `--no-local-hitl` in Wave 2.
- `loadConfig` gains `localHitl` (resolved from the option/env) and returns
  it in the frozen config; when `localHitl` is true, `AGENT_WEBHOOK_URL` is
  not required. If a valid webhook URL is also present, it remains available
  for inbound message forwarding; invalid/missing values are ignored in this
  mode (same best-effort parsing as `requireWebhook:false`). When `localHitl`
  is false, behavior is exactly today's: webhook required, required-value
  error preserved.
- Missing-webhook startup error when not in local-hitl mode is improved to
  mention both options, e.g. "Missing required environment variable:
  AGENT_WEBHOOK_URL. Set AGENT_WEBHOOK_URL, or run agent-lark-bridge
  --local-hitl (or set AGENT_HITL_LOCAL_ONLY=1) for a local-only card loop."
  It must still match `/AGENT_WEBHOOK_URL/` for existing tests.
- In `createCardActionHandler`, add a `localHitl` boolean input (from
  `config.localHitl === true`). When false, the delivery path and all logs
  are unchanged. When true, after the existing fast-ACK gates and
  `beginProcessing` lease reservation, the background delivery skips
  `forwardToWebhook` and calls `hitlStore.commitResolved(request.request_id,
  resolution, { lease_id })` directly; on success it patches the card with
  the resolved card exactly as the webhook path does and records the same
  audit event if the audit log is configured. It does **not** enqueue a
  webhook item in the outbox. On a refused commit (e.g., expired or
  concurrently invalidated), it reuses the existing refusal handling (patch
  the appropriate terminal card, log, no webhook). Commit/store errors in
  local mode log and attempt the existing rollback path only if the record
  is still processing; never mark a resolution delivered without commit.
- Every existing security gate remains in force before fast-ACK and local
  commit: allowlist (`ALLOWED_USER_IDS`), card-level `allowed_approvers`,
  protocol validation, `subject_revision`/state checks, dedupe cache,
  expiry, processing lease/stale handling, and card in-place patching. Local
  mode changes only the delivery dependency after gates.
- Inbound events (`im.message.receive_v1` / durable inbox dispatch) still
  require a webhook. In `localHitl` mode with no `AGENT_WEBHOOK_URL`, the
  bridge computes `inboundDisabled = localHitl && !config.webhookUrl` and
  disables the entire inbound path: the inbound handler skips forwarding
  after existing gates with a single sanitized warning and returns a
  non-retrying skipped result; `dispatchChat`/`notify` are no-ops;
  `startBridge` starts neither `tickTimer` nor `sweepTimer`, never calls
  `runSweep()` (including on `onReconnected`), and pre-existing durable inbox
  rows/cursors/attempts remain byte-untouched (no claim, retry, release,
  dead-letter, cursor advance, or outbox enqueue). `runInboundSweep` returns
  immediately without calling `client.im.message.list` when the guard is
  active. If `inboundInboxDir` is configured with no webhook in local mode,
  startup logs one sanitized warning that inbox delivery is disabled until a
  webhook is configured. Card callbacks remain fully functional. If a valid
  webhook URL is present with `--local-hitl`, card clicks still commit
  locally (explicit local opt-in wins for card actions) and normal inbound
  forwarding/timers/sweeps use the webhook.
- `startBridge` receives `config` and passes `localHitl` to the handler; it
  emits sanitized startup log fields including `local_hitl: true/false`
  (`feishu_domain` from ADR-CLH-011) and `webhook: '(not configured)'` when
  absent. Default no-flag bridge behavior (callback ordering, retry,
  rollback, outbox, forwarding, timers, error semantics) is unchanged; the
  only default-mode output differences are these additive sanitized startup
  fields and the non-local missing-webhook error hint (still matching
  `/AGENT_WEBHOOK_URL/`). Existing default-mode tests with fake configs
  missing `localHitl` see `false` and unchanged behavior.

**Rejected**:
- *Making webhook optional whenever it is unset* — would silently change
  failure semantics for existing deployments and hide misconfiguration;
  local mode must be explicit.
- *Adding another inbound-only endpoint/HTTP server in local mode* — the
  whole point is a zero-webhook local loop driven by the shared store and
  MCP.
- *Skipping gates in local mode (e.g., allowlist)* — unacceptable: card
  clicks still come from Feishu users and must respect the same security
  boundaries as webhook mode.
- *Still calling webhook and ignoring failures in local mode* — delays and
  retries would make local clicks slow/unreliable and enqueue dead outbox
  items; bypassing the webhook call is cleaner and explicitly specified.

**Consequence**: A user can run `agent-lark-bridge --local-hitl` with only
Feishu app credentials and a shared `AGENT_HITL_STORE`, click a decision
card, and have the resolution committed locally and patched onto the card
while an MCP agent awaits it with `wait_for_decision` — with no webhook URL
and no weakening of callback security.

---

## ADR-CLH-011 — Optional `FEISHU_DOMAIN=feishu|lark` across SDK client creation

**Status**: Accepted (Slice B2)

**Context**: `createFeishuClient` (`src/sdk.mjs:54`), bridge `Client`
(`src/bridge.mjs:895`) and bridge `WSClient` (`src/bridge.mjs:1042`) hard-code
`sdk.Domain.Feishu`; the connected log hard-codes `open.feishu.cn`
(`src/bridge.mjs:1047`). International Lark workspaces need `sdk.Domain.Lark`
while mainland Feishu remains the default.

**Decision**:
- `loadConfig` reads `FEISHU_DOMAIN` (trimmed, lowercased) from process env
  then env file. Empty/unset → `'feishu'`. Allowed: `'feishu'`, `'lark'`.
  Any other non-empty value throws `ConfigError`:
  `FEISHU_DOMAIN must be one of: feishu, lark.` (never echoes secrets).
- The frozen config exposes `feishuDomain` (`'feishu'|'lark'`), and
  `describeConfig` may include `feishu_domain` (safe, non-secret).
- Add a helper in `src/sdk.mjs` that maps config to the SDK enum:
  `'lark'` → `sdk.Domain.Lark`, otherwise `sdk.Domain.Feishu` (verified SDK
  enum: `Domain.Feishu = 0`, `Domain.Lark = 1`). Use it in
  `createFeishuClient` and for both bridge `Client` and `WSClient`. Every
  caller passing a loaded config inherits the setting; the partial config
  path used for outbox card patching passes the resolved domain as well.
- The bridge connected log uses a domain-appropriate host label:
  `open.feishu.cn` for `feishu` (preserving existing text/tests) and
  `open.larksuite.com` for `lark`. Startup log includes
  `feishu_domain: config.feishuDomain`.
- Default unset behavior keeps `sdk.Domain.Feishu`, identical requests, and
  identical connected-log text (`open.feishu.cn`); output differs only by the
  additive sanitized startup log fields `feishu_domain: 'feishu'` (and
  `local_hitl` from ADR-CLH-010). Fake SDKs in tests that only define
  `Domain: { Feishu: 0 }` continue to resolve `Feishu` when the domain is
  default/unset; code should not touch `sdk.Domain.Lark` unless the
  configured value is `'lark'` (fail-closed if a test SDK lacks `Lark` when
  explicitly configured).

**Rejected**:
- *Auto-detecting the domain from credentials or webhook URL* — unreliable
  and surprising; explicit env is required.
- *A separate `LARK_DOMAIN` flag and two behaviors* — one canonical
  `FEISHU_DOMAIN` with `feishu|lark` avoids ambiguity.
- *Silently falling back to Feishu on invalid values* — sends to the wrong
  regional host; fail closed at config load.
- *Adding a new SDK dependency* — the SDK already exports both domain enum
  values.

**Consequence**: International users set one env var; all existing mainland
behavior and tests remain identical when it is unset.

---

## ADR-CLH-012 — Documentation and existing-test compatibility strategy

**Status**: Accepted (locked constraints; implementation strategy chosen)

**Context**: `npm run check:docs-onboarding` enforces Wave 1's docs guard
across README, QUICKSTART, INTEGRATIONS, AGENT-ONBOARDING and packaging
tokens/headings/limitations. Existing tests lock bin wiring, version, README
tokens, skill length/tokens, and the MCP tool count/property sets. Wave 2
changes behavior that those docs currently describe as limitations.

**Decision**:
- **Keep the Wave 1 docs guard script and its tests unchanged** in B1 and
  B2 unless a locked token becomes impossible to state truthfully. The
  chosen path is to keep every locked token true: update doc body content
  for new behaviors and, within `## Current limitations (v0.9.1)`, phrase
  the remaining limitations truthfully while still mentioning the locked
  tokens (`wait_for_decision`, `FEISHU_CHAT_ID`, `FEISHU_DOMAIN`,
  `agent-lark-bridge`, `AGENT_WEBHOOK_URL`, `--chat-id`, `open.feishu.cn`,
  `v1.0.0`, `not yet published on the npm registry`) in contextual
  sentences (e.g., "default bridge mode still requires ...; opt-in
  `--local-hitl` + `wait_for_decision` closes the loop without it" and
  "`FEISHU_DOMAIN` defaults to `feishu` (`open.feishu.cn`); set `lark` for
  the international domain"). After B1, the not-yet-added B2 items remain
  literal limitations; after B2, the limitations describe remaining v0.9.1
  constraints (not on npm yet, default bridge webhook requirement, default
  domain) plus explicit Wave 2 notes.
- Preserve the guard's locked QUICKSTART headings/order, README config
  table row (`| \`AGENT_LARK_DEFAULT_TITLE\` |` + `通知`), `NUL/C0/DEL` (never
  `NUL/C0/C1`), 20 external-template tokens, `AGENT_ENV_FILE` + `--env-file`
  presence, and tarball URL `.../refs/tags/v0.9.1.tar.gz`.
- Preserve AGENT-ONBOARDING patterns asserted by
  `test/user-docs-onboarding-guard.test.mjs:1374-1390`: the dry-run heredoc
  `agent-lark-send --request - --dry-run --json <<'JSON'` (at least two
  occurrences), the exact live line `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env
  agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'`,
  the phrases "request id" present and "message id" absent, no bare
  `agent-lark-send --dry-run`, and no bare `node bin/` or clone-relative
  `examples/` lines added.
- README and INTEGRATIONS must update "ten tools" → "eleven tools" (and
  list `wait_for_decision`) in B2 while retaining all test-locked tokens;
  SKILL.md updates its tool list to `Tools (11)` and adds
  `wait_for_decision` / local-hitl guidance in B2, staying within 35–50
  lines and keeping all `test/skill-drift.test.mjs` required tokens and
  references files unchanged.
- `test/security-external-template.test.mjs` stays unchanged and must pass:
  `MCP_SERVER_VERSION === '0.9.1'`, `bin/agent-lark-mcp.mjs` contains
  `process.exitCode = await runMcpStdio();` and not `templateFile`/
  `templatesDir`, root API exports remain unique, README tokens preserved,
  package dependencies/version/lock unchanged.
- `test/mcp-server.test.mjs` and `test/mcp-external-template.test.mjs` are
  updated only in B2 (tool count 10 → 11, exact name arrays, `others.length
  9 → 10`, and the test titles that say "10 tools" where appropriate). B1
  must not change the MCP tool count.
- `.env.example` may receive additive comments/optional keys
  (`FEISHU_CHAT_ID`/`LARK_CHAT_ID` in B1; `FEISHU_DOMAIN` and
  `AGENT_HITL_LOCAL_ONLY` in B2) without changing required keys or adding
  secrets; no test snapshots its content.
- Docs guard failures are release-blocking: every slice runs
  `npm run check:docs-onboarding` (exit 0), `npm run check:leaks` (0
  findings), and both timezone test runs.

**Rejected**:
- *Weakening or deleting the Wave 1 guard rules to make doc edits easier* —
  would regress the onboarding safety net; keeping the guard unchanged and
  satisfying its tokens is stronger evidence.
- *Editing `test/skill-drift.test.mjs` to raise the line limit* — unnecessary
  if SKILL.md stays concise; changing the drift lock weakens drift
  protection.
- *Rewriting README wholesale again* — increases guard churn; targeted
  edits keep all locked tokens intact.

**Consequence**: Both slices must treat docs, guard and test locks as
first-class acceptance criteria; hidden drift is caught before merge.

---

## ADR-CLH-013 — Consistent CLI output, JSON envelopes, and exit codes

**Status**: Accepted

**Context**: New commands (`agent-lark-ui init/doctor/setup`, bridge/mcp
argv handling) need predictable automation behavior, and existing bins have
established conventions (usage errors exit 2, runtime errors exit 1, JSON
output when `--json`).

**Decision**:
- Exit codes for new surfaces: `0` success (including `doctor` with no
  failing checks, a valid and conflict-free `setup --dry-run` preview,
  `setup` already configured, `--version`/`--help`); `1` runtime/check/
  conflict/IO failures (`doctor` with a failing check, `init` existing file
  without `--force`, setup conflict/validation/IO including the same errors
  under `--dry-run`, failed live probe); `2` usage/config errors (unknown
  flag/subcommand, missing required input, unreadable explicit `--env-file`,
  missing env-file path such as `MISSING_ENV_FILE`, invalid config value such
  as bad `FEISHU_DOMAIN` or boolean env).
- `--json` outputs exactly one JSON object on stdout (pretty or compact as
  each command's existing convention dictates; new `agent-lark-ui` commands
  use compact single-line JSON like existing CLIs) and human diagnostics on
  stderr; no stack traces, no secret values.
- `--help`/`-h` prints usage and exits 0; unknown options fail closed with
  exit 2 and a one-line error.
- New modules never write secrets, tokens, webhook paths, or full env-file
  values into logs, JSON, or error messages; secret-like strings are
  scrubbed with existing scrubbing utilities where available.

**Rejected**:
- *Different exit-code conventions per subcommand* — breaks scripts and
  tests; one convention across the unified CLI is simpler.
- *Printing JSON errors to stdout with exit 0* — masks failures in
  automation.

**Consequence**: `agent-lark-ui` subcommands are script-friendly and match
the existing CLI conventions.

---

## ADR-CLH-014 — Backward compatibility is the default; Wave 2 features are opt-in

**Status**: Accepted

**Context**: `v0.9.1` users and 1,341 existing tests rely on current
defaults: no cwd `.env` fallback if absent, package-root fallback preserved,
bridge requires `AGENT_WEBHOOK_URL`, card actions wait for webhook success,
SDK domain Feishu, ten MCP tools, explicit chat-id required when no env
default exists, version `0.9.1`.

**Decision**:
- All new behaviors are additive or opt-in:
  - existing env vars and legacy aliases still work; process env still wins
    over file; explicit flags still win over env;
  - default bridge (no `--local-hitl`, no env flag) keeps webhook
    requirement, forwarding-before-commit semantics, logs and rollback
    behavior unchanged;
  - default domain remains `feishu` and same SDK enum/log host;
  - `wait_for_decision` is additive; existing tool names/schemas/handlers
    unchanged; `send_decision_card` property set unchanged;
  - no existing bin's `--help`/behavior changes unless explicitly required
    (bridge/mcp gain flags; mcp with zero args still runs stdio).
- Existing tests remain green without edits in B1; only B2's tool-count
  tests and docs/skill text change as specified. Any new test failures in
  untouched tests are contract violations, not permission to edit tests.
- Keys use the exact spellings `FEISHU_*`/`LARK_*`/`AGENT_*` specified in
  `02-design.md`.

**Rejected**:
- *Changing default bridge to local-only when webhook is absent* — breaks
  existing deployments that expect a startup failure on misconfiguration;
  explicit opt-in is safer.
- *Renaming legacy env vars or dropping aliases* — unnecessary breaking
  change.

**Consequence**: Existing users can upgrade with zero behavior change; new
capabilities are reachable via explicit flags/env and are covered by new
tests.
