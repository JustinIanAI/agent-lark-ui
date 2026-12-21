# 03 — Implementation Tasks (Slice B1 + B2, TDD)

Feature: `cli-onboarding-and-local-hitl` (Wave 2). Phase 0 defines the tasks;
Phase 1 executes **Slice B1** only after Gate 1 approval; **Slice B2** starts
as a separate implementation PR after B1 is merged (or stacked on B1 with
explicit coordinator approval) and is rebased onto `main` after B1 merges.

Hard rules for every task:
- Only the closed paths in `04-contract.md` §5 for that slice may change.
  `04-contract.md` stays byte-identical; `05-evidence.md` may receive
  evidence updates only.
- Never edit `package-lock.json`, change `package.json#version` (`0.9.1`),
  add dependencies, or add `devDependencies`.
- Never write a forbidden repository marker, a personal home-directory path,
  a real chat/user id, a real secret, or non-technical business vocabulary
  into any file (including comments and tests).
- Test-first: write the failing test/case named below, implement the minimum
  to pass, run targeted tests, then the slice gates. Commit per logical task
  with conventional commit messages.
- New commands/modules never execute external client binaries (`codex`,
  `claude`, `cursor`); they only read/write config files and copy package
  skill files.

---

## Slice B1 — One-command CLI and unified configuration defaults

### S1-T1 — Dynamic version + `--version`/`-v` across all bins

- **Covers**: REQ-CLH-002, REQ-CLH-001 (entrypoint) → AC-02, AC-03.
- **Files**: `src/cli-meta.mjs` (new),
  `bin/agent-lark-send.mjs`, `bin/agent-lark-reply.mjs`,
  `bin/agent-lark-bridge.mjs`, `bin/agent-lark-image.mjs`,
  `bin/agent-lark-table.mjs`, `bin/agent-lark-mcp.mjs`,
  `test/cli-unified.test.mjs` (new).
- **Test-first**:
  1. Assert `readPackageVersion()` equals `package.json#version` read from
     disk (`0.9.1`) and that changing a copied fixture `package.json` (or
     passing `packageRoot`) changes the returned value — proving dynamic
     read, not a literal.
  2. Spawn/import each bin with `--version` and `-v` and an empty env from a
     temp cwd: prints exactly `0.9.1\n`, exit 0, stderr empty, no config
     files created.
  3. `agent-lark-mcp --version`/`-v` exits 0 without waiting on stdin;
     `agent-lark-mcp --help`/`-h` prints usage and the current tool names
     (`MCP_TOOLS`) and exits 0; `agent-lark-mcp --bogus` exits 2.
  4. `agent-lark-mcp.mjs` source still matches
     `/process\.exitCode = await runMcpStdio\(\);/` and contains no
     `templateFile`/`templatesDir`.
  5. Mixed flags (`agent-lark-send --version --help`) exit 2 for bins with
     argument parsing.
- **Implement**:
  - `src/cli-meta.mjs`: `readPackageVersion({ packageRoot } = {})`,
    `isSoleVersionFlag(argv)`, `writeVersion(stdout, version)` per
    `02-design.md` §2.2.
  - Wire meta check into every bin before `main(...)`/delegation; mcp bin
    keeps the zero-arg literal path and calls `handleMcpCli(argv)` (stub or
    imported from later task; for this task a minimal `handleMcpCli` can
    handle only meta flags; final argv behavior lands in S1-T2/S1-T8).
  - Bridge bin may temporarily keep its existing bridge logic until S1-T2
    extracts `src/bridge-cli.mjs`; it must still handle meta flags here.
- **Verify**: `node --test test/cli-unified.test.mjs`; existing
  `test/mcp-server.test.mjs` bin spawn test and
  `test/security-external-template.test.mjs` pass.

### S1-T2 — Unified env-file discovery + bridge/mcp `--env-file`

- **Covers**: REQ-CLH-006, REQ-CLH-001 (bridge/mcp argv) → AC-12, AC-03,
  AC-30.
- **Files**: `src/config.mjs`, `src/bridge-cli.mjs` (new),
  `src/mcp-cli.mjs` (new), `bin/agent-lark-bridge.mjs`,
  `bin/agent-lark-mcp.mjs`, `test/cli-config-precedence.test.mjs` (new).
- **Test-first**:
  1. Temp-dir precedence tests for `resolveEnvFilePath`: explicit (exists) >
     `AGENT_ENV_FILE` > `FEISHU_ENV_FILE` > `FEISHU_BRIDGE_ENV_FILE` >
     `cwd/.env` > `packageRoot/.env`; missing env paths skipped; explicit
     missing throws `ConfigError`; `cwd` injectable; legacy var alone still
     resolves; existing config test cases still pass.
  2. `loadConfig` honors resolved file from cwd `.env`; process env overrides
     file values; no credentials pulled from unrelated files.
  3. `runBridgeCli(['--env-file', <path>])` forwards `envFile` to injected
     `loadConfig`/start path; missing value / unknown flag exit 2; existing
     bridge start behavior unchanged with no args.
  4. `handleMcpCli(['--env-file', <path>])` calls injected `runMcpStdio` with
     `envFile`; `runMcpStdio`/`createMcpServer` load env from that file
     (e.g., seed store/credential values in file and assert config effect).
- **Implement**:
  - Update `resolveEnvFilePath` candidate order per `02-design.md` §3.1 with
    `cwd` option; update JSDoc and existing doc comments in `src/config.mjs`.
  - Extract bridge CLI from `bin/agent-lark-bridge.mjs` into
    `src/bridge-cli.mjs` (`runBridgeCli(argv, io)`), preserving startup,
    signal handlers, logs and loadConfig behavior; add `--env-file`,
    `--help`, `--version` parsing; bin becomes thin delegate.
  - `src/mcp-cli.mjs` implements `handleMcpCli` meta/help/env-file behavior
    per `02-design.md` §2.2 (help lists `MCP_TOOLS` names); mcp bin uses it
    for non-empty argv while keeping the zero-arg literal call.
  - Do not change tool count or tool schemas in B1.
- **Verify**: `node --test test/cli-config-precedence.test.mjs test/config.test.mjs test/bridge.test.mjs test/mcp-server.test.mjs`.

### S1-T3 — Unified `AGENT_HITL_STORE` resolution across bridge, send CLI, MCP

- **Covers**: REQ-CLH-007 → AC-13, AC-30.
- **Files**: `src/config.mjs`, `src/decision-send.mjs`,
  `src/mcp-server.mjs`, `src/index.mjs`,
  `test/cli-config-precedence.test.mjs`.
- **Test-first**:
  1. `resolveHitlStorePath` unit tests: explicit path (relative resolved) >
     `AGENT_HITL_STORE` > `FEISHU_HITL_STORE` > default
     `<packageRoot>/.runtime/hitl-requests.json`; process env beats env-file;
     relative env value resolved against cwd/current process; no files or
     directories created; missing explicit env file throws `ConfigError`.
  2. `agent-lark-send` integration (temp store + env file): `--status <id>`
     with `AGENT_HITL_STORE` in env file finds a seeded request without
     credentials; same with `FEISHU_HITL_STORE`; explicit `--store` points to
     another fixture and wins; outbox/metrics/status read the env store; a
     live request persists into the env store (fake SDK/client).
  3. MCP integration: `createMcpServer({ env: { AGENT_HITL_STORE: <path> } })`
     `get_decision_status` finds seeded record; same via env file + envFile;
     `serverOptions.storePath` wins over env; tool argument `store_path`
     wins over both (existing precedence preserved); with env `{}` and no
     `storePath` falls back to `DEFAULT_STORE_PATH` (no regression).
  4. Credential-free: status/wait-read paths with empty app credentials
     succeed against env store.
- **Implement**:
  - Add `resolveConfigValues`, `resolveHitlStorePath` exports in
    `src/config.mjs` (`02-design.md` §3.2); have `loadConfig` compute
    `hitlStorePath` consistently.
  - `decision-send.mjs`: track explicit `--store` (e.g., parser option/sentinel
    while preserving `parseDecisionSendArgs` single-arg default), resolve
    store once in `main` using env helper, replace all
    `path.resolve(options.store)` uses with the resolved path; surfaces
    `ConfigError` from explicit missing env file as stderr line + exit 2.
  - `mcp-server.mjs`: resolve default store path per
    `02-design.md` ADR-CLH-007 / §13 (`serverOptions.storePath ?? config/store
    env resolution ?? DEFAULT_STORE_PATH`) at all four existing resolution
    points plus the send path (`:1367`), without changing tool count.
  - Add additive exports to `src/index.mjs` if needed; never remove exports.
- **Verify**: `node --test test/cli-config-precedence.test.mjs test/decision-send.test.mjs test/mcp-server.test.mjs`.

### S1-T4 — `FEISHU_CHAT_ID` / `LARK_CHAT_ID` default chat-id fallback

- **Covers**: REQ-CLH-008 → AC-14, AC-30.
- **Files**: `src/config.mjs`, `src/decision-send.mjs`, `src/reply.mjs`,
  `src/table-send.mjs`, `src/image-send.mjs`, `src/mcp-server.mjs`,
  `src/index.mjs`, `test/cli-config-precedence.test.mjs`.
- **Test-first**:
  1. `resolveDefaultChatId` tests: `FEISHU_CHAT_ID` preferred over
     `LARK_CHAT_ID`; fallback to `LARK_CHAT_ID`; process env beats file;
     empty trimmed ignored; env file via `--env-file` honored; no credentials
     required.
  2. Per-CLI parser tests with `{ defaultChatId }`: omitted `--chat-id` uses
     default; explicit `--chat-id` wins; `--message-id` suppresses default
     without "exactly one" error; single-arg parser calls still produce
     existing errors (`One of --message-id or --chat-id is required`,
     `--chat-id <oc_...> is required to send`).
  3. Per-CLI `main` integration (inject env/env file + fake client/streams):
     live send/reply/table/image without target uses default; **dry-run never
     applies the fallback for any of the four commands even when a default is
     configured** (send/reply/table targetless dry-run preview unchanged,
     image dry-run without explicit target keeps its existing required-target
     error, explicit dry-run targets stay explicit); message-id path
     unaffected; invalid default used live fails closed with message
     mentioning `FEISHU_CHAT_ID`/`LARK_CHAT_ID` and not echoing value; missing
     default without explicit target keeps old error text.
  4. MCP `send_decision_card`: live send with `env: { FEISHU_CHAT_ID }`
     (fake client) targets the default chat; env-file default works;
     explicit `chat_id` wins; invalid/missing default returns
     `INVALID_TOOL_ARGUMENTS` path `arguments.chat_id`; dry-run with no
     chat_id still succeeds; `SEND_DECISION_CARD_SCHEMA` property set is
     unchanged.
- **Implement**:
  - Add `resolveDefaultChatId` + chat-id validator to `src/config.mjs`;
    `loadConfig` returns `defaultChatId` (lenient raw); `describeConfig`
    adds `default_chat_id` presence only.
  - Add optional `{ defaultChatId }` second parameter to
    `parseDecisionSendArgs`, `parseReplyArgs`, `parseTableSendArgs`,
    `parseImageSendArgs` (apply only where §7 specifies; validate on use).
  - In each CLI `main`, pre-scan only `--env-file`/`--env-file=` from argv,
    resolve default chat id via env helper, pass to parser.
  - In `mcp-server.mjs`, compute effective chat id at the
    `src/mcp-server.mjs:1272` runtime check from explicit `args.chat_id` or
    config/env default (credential-free); pass effective id through the send
    path; do not alter schema properties.
- **Verify**: `node --test test/cli-config-precedence.test.mjs test/decision-send.test.mjs test/reply.test.mjs test/table-send.test.mjs test/image-send.test.mjs test/mcp-server.test.mjs`.

### S1-T5 — `agent-lark-ui doctor`

- **Covers**: REQ-CLH-004 → AC-04, AC-05, AC-29.
- **Files**: `src/cli-doctor.mjs` (new),
  `test/cli-onboarding.test.mjs` (new).
- **Test-first**:
  1. JSON shape `{ ok, version, env_file, store_path, checks }`; exact
     check names/order per `02-design.md` §4.3; every check has
     `name/status/detail`, optional `hint`.
  2. Fully configured fixture (temp env file with sentinel secret, writable
     store dir, valid chat id/webhook): all required checks `ok`, exit 0.
  3. Missing app id/secret → `fail`, exit 1; missing chat default → `warn`;
     invalid chat default format → `fail`; unset webhook → `warn`; invalid
     webhook URL → `fail`; store parent read-only → `fail` (skip on root);
     Node < 22 simulation via injected `nodeVersion` → `fail`.
  4. `--env-file` resolution honored (cwd `.env`/env vars too); missing
     explicit `--env-file` → exit 2.
  5. Secret sentinel and webhook token never appear in human or JSON output.
  6. Zero writes: snapshot target home/cwd/store fixtures before/after
     doctor (and `--live` failure), assert no changes and no new dirs.
  7. `--live` with injected fake client: success → `token_probe` `ok` (no
     token in output); non-zero/throw → `fail`, sanitized, exit 1; missing
     creds → `skip`; token value never present.
  8. `--help` exit 0; unknown flag exit 2.
- **Implement**:
  - `src/cli-doctor.mjs` with injectable `io` (streams, env, cwd, homeDir,
    nodeVersion, sdk/client, fs read for snapshot tests is test-side).
  - Use `resolveConfigValues`/`resolveHitlStorePath`/unified env resolution;
    credential presence only; `fs.accessSync` nearest ancestor for
    `store_writable` (no mkdir/write); optional `--live` via
    `loadConfig` + `createFeishuClient` +
    `client.auth.tenantAccessToken.internal.create` with timeout bound and
    scrubbing.
  - Do not log or return credential values/URLs.
- **Verify**: `node --test test/cli-onboarding.test.mjs test/config.test.mjs`.

### S1-T6 — `agent-lark-ui init`

- **Covers**: REQ-CLH-003, REQ-CLH-018 → AC-06, AC-07, AC-08.
- **Files**: `src/cli-init.mjs` (new), `test/cli-onboarding.test.mjs`.
- **Test-first**:
  1. Flag-driven non-TTY in temp HOME/cwd: creates `.env` with `0600`
     (`stat.mode & 0o777 === 0o600`), newly created parent dir `0700`,
     content keys exact (required two; optional chat/webhook only when
     provided), trailing newline; secret sentinel absent from stdout/stderr/
     JSON.
  2. Existing target no `--force`: exit 1, JSON `code:"ENV_FILE_EXISTS"`,
     original bytes/mtime unchanged; `--force` overwrites atomically, no
     temp leftovers; `--dry-run` writes nothing (existing no-force reports
     refusal exit 1; with `--force` exit 0 planned overwrite).
  3. Non-TTY missing app id/secret → exit 2, zero writes, no dirs created.
  4. Invalid values (newline/control chars in secret/id, bad chat id, bad
     webhook URL) → exit 2, zero writes, value not echoed.
  5. Interactive prompt path via injected TTY/prompt callbacks: missing
     values prompted; secret prompt configured not to echo; file created
     `0600`.
  6. `--help` exit 0; unknown flag exit 2; default target uses injected
     XDG_CONFIG_HOME/HOME.
- **Implement**:
  - `src/cli-init.mjs` per `02-design.md` §5: arg parsing, TTY detection /
    prompt abstraction (readline for hidden secret prompt), validation,
    atomic temp (`openSync(..., 'wx', 0o600)` + `fchmodSync`/`chmodSync` +
    `renameSync`), `mkdirSync(..., { recursive: true, mode: 0o700 })`,
    JSON/human output, secret silence.
  - No new dependencies; clean up temp file on failure.
- **Verify**: `node --test test/cli-onboarding.test.mjs`.

### S1-T7 — `agent-lark-ui setup` (codex/claude/cursor) + `--install-skill`

- **Covers**: REQ-CLH-005, REQ-CLH-018 → AC-09, AC-10, AC-11, AC-29.
- **Files**: `src/cli-setup.mjs` (new), `test/cli-setup.test.mjs` (new).
- **Test-first**:
  1. Codex isolated `CODEX_HOME`/`--out`: new config gets exact
     `[mcp_servers.agent-lark-ui]` block (command, `args = []`, env
     `AGENT_ENV_FILE`); second run `already_configured`, bytes unchanged;
     unrelated tables/comments preserved; differing canonical block →
     `MCP_SERVER_EXISTS` exit 1 zero writes; `--force` replaces only the
     canonical block; **sibling-server preservation**: pre-existing
     multi-server config with `[mcp_servers.other]`, `[mcp_servers."other"]`,
     `[[mcp_servers.other]]`, or dotted `mcp_servers.other.command = ...`
     keeps sibling content byte-for-byte and appends the canonical block
     (exit 0; second run `already_configured`; same under `--dry-run` unless
     another conflict exists; `--force` never edits siblings);
     non-canonical container/target forms (`[mcp_servers."agent-lark-ui"]`,
     `[ mcp_servers . 'agent-lark-ui' ]`, `[[mcp_servers.agent-lark-ui]]`,
     dotted `mcp_servers.agent-lark-ui = ...` / `agent-lark-ui = ...` under
     `[mcp_servers]`, inline `mcp_servers = { agent-lark-ui = ... }`, root
     `mcp_servers` inline/dotted, exact `[mcp_servers]` header) fail closed
     `MCP_SERVER_EXISTS` exit 1 zero writes even with `--force`; malformed
     header/key syntax → `INVALID_CLIENT_CONFIG` exit 1 zero writes;
     backup `.bak` created once; valid `--dry-run` writes nothing, no dirs,
     prints planned snippet, exit 0; `--dry-run` on conflict/invalid exits 1
     zero writes; `--dry-run --force` previews; missing env-file target →
     exit 2 `MISSING_ENV_FILE`.
  2. Claude/Cursor JSON (`--out` or injected cwd/HOME): creates/merges
     `.mcp.json` / `~/.cursor/mcp.json`; preserves unrelated top-level keys
     and other servers; idempotent second run; differing entry conflict;
     `--force`; invalid existing JSON/non-object/`mcpServers` non-object →
     `INVALID_CLIENT_CONFIG` exit 1 zero writes; new file `0600`, existing
     mode preserved; backup created; valid `--dry-run` zero writes; dry-run
     on conflict/invalid JSON exits 1 zero writes.
  3. Env path value precedence: `--env-file` > `AGENT_ENV_FILE` >
     `FEISHU_ENV_FILE` > resolved existing env file > exit 2; value written
     into config is only the path; no secret sentinel from env file ever
     appears in config/output.
  4. `--install-skill`: copies `SKILL.md` + `references/*.json` to default
     client skill dir and to `--skill-dir`; destination files match package
     bytes; unrelated files in destination preserved; dry-run lists planned
     copies without writes; source missing/invalid → exit 1; no symlink
     escape out of package source.
  5. `--json` output shape/statuses; `--help`; unknown client/flag exit 2;
     CLI never spawns `codex`/`claude`/`cursor` (no child_process use).
- **Implement**:
  - `src/cli-setup.mjs` per `02-design.md` §6: arg parser, env path
    resolver, JSON merge helper, TOML key-path-aware line scanner/replacer
    (quoted/dotted/inline equivalent forms fail closed even under `--force`;
    only canonical bare block is replaceable), backup + atomic write + modes,
    skill copy enumerator with `realpathSync`/regular-file checks, dry-run
    planner that validates/conflicts before exit 0 preview, output
    formatting.
  - Zero new dependencies (Node built-ins only: `fs`, `path`, `os`).
- **Verify**: `node --test test/cli-setup.test.mjs`.

### S1-T8 — Unified dispatcher, `bin/agent-lark-ui.mjs`, package bin, exports

- **Covers**: REQ-CLH-001, REQ-CLH-002, REQ-CLH-014 → AC-01, AC-03, AC-27.
- **Files**: `src/cli.mjs` (new), `bin/agent-lark-ui.mjs` (new executable,
  mode `0755`), `package.json` (add `bin` key only), `src/index.mjs`
  (additive exports if not done in T3/T4), `test/cli-unified.test.mjs`.
- **Test-first**:
  1. `package.json.bin['agent-lark-ui'] === 'bin/agent-lark-ui.mjs'`;
     bin file starts with `#!/usr/bin/env node`, is executable; `version`
     still `0.9.1`; dependencies unchanged; scripts/files unchanged.
  2. `runAgentLarkUi`/spawn: no args or `help` prints usage exit 0;
     `--help`/`-h` exit 0; `help <command>` exit 0; unknown subcommand exit 2
     with usage; each of `init`, `doctor`, `setup`, `send`, `reply`,
     `bridge`, `mcp`, `help` dispatches to its handler/main with remaining
     args (inject/observe with `--help`, fake streams, or mock via `io`).
  3. Global leading `--env-file <path>` forwarded to subcommand; duplicate
     subcommand `--env-file` exits 2.
  4. Existing bins still invoke their existing `main` and their help outputs
     remain unchanged (`test/examples.test.mjs` passes).
- **Implement**:
  - `src/cli.mjs`: top-level meta flags (`readPackageVersion`), command
    table, leading `--env-file` extraction/forwarding, `io` passthrough,
    usage text; imports `runInit`, `runDoctor`, `runSetup`, `runBridgeCli`,
    `handleMcpCli`, `main` from `decision-send.mjs`/`reply.mjs`.
  - `bin/agent-lark-ui.mjs`: shebang, import `runAgentLarkUi`, set
    `process.exitCode = await runAgentLarkUi(process.argv.slice(2))`; chmod
    `755`.
  - `package.json`: add only the `bin` entry; verify diff is 1 line.
- **Verify**: `node --test test/cli-unified.test.mjs test/examples.test.mjs test/mcp-server.test.mjs test/user-docs-onboarding-guard.test.mjs`.

### S1-T9 — B1 documentation and `.env.example` sync

- **Covers**: REQ-CLH-012, REQ-CLH-014 → AC-24, AC-27.
- **Files**: `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`, `.env.example`.
- **Test-first**: Add/extend no new test files; rely on
  `scripts/user-docs-onboarding-guard.mjs` (run before/after), existing
  `test/user-docs-onboarding-guard.test.mjs`,
  `test/security-external-template.test.mjs`,
  `test/reply-card-consistency.test.mjs`. Before editing, record current
  guard pass and enumerate every locked token for the touched docs from
  `02-design.md` §12.
- **Implement** (edit content only; no guard/test changes):
  - README: seven bins / `agent-lark-ui` subcommands; unified env order incl.
    cwd `.env`; bridge/mcp `--env-file`; `AGENT_HITL_STORE` shared resolution;
    `FEISHU_CHAT_ID`/`LARK_CHAT_ID` default with explicit override; keep
    `## Configuration` row, `NUL/C0/DEL`, 20 external-template tokens, all
    required tokens, `## Current limitations (v0.9.1)` + all 9 limitation
    tokens truthfully phrased (B2 limitations still pending; B1-resolved
    items noted accurately).
  - QUICKSTART: update env-file creation/reading guidance and troubleshooting
    (cwd `.env` read after env vars; bridge/mcp accept `--env-file`; optional
    `agent-lark-ui init`/`doctor`); keep the 9 headings exactly/order; keep
    tarball URL, `chmod 600`, permission file names/scopes, tokens, all 9
    limitation tokens; no forbidden command patterns (R3).
  - INTEGRATIONS: replace "does not parse argv" with
    `--version`/`--help`/`--env-file` behavior; add `agent-lark-ui setup`
    reference; keep Codex/Claude/Cursor commands, config paths, tarball URL,
    `AGENT_ENV_FILE`, `agent-lark-mcp`, `agent-lark-bridge`, `SKILL.md`,
    `systemd` tokens; tool count still ten in B1.
  - AGENT-ONBOARDING: update env-file/cwd/FEISHU_CHAT_ID statements; keep
    required tokens and exact test-locked dry-run/live command lines, "request
    id" present, "message id" absent, no bare `agent-lark-send --dry-run`,
    no `node bin/` additions, no clone-relative `examples/` additions.
  - `.env.example`: optional additive comments for `FEISHU_CHAT_ID`/
    `LARK_CHAT_ID` and unified env resolution; keep required keys/placeholders.
- **Verify**: `npm run check:docs-onboarding` exit 0;
  `node --test test/user-docs-onboarding-guard.test.mjs test/security-external-template.test.mjs test/reply-card-consistency.test.mjs`;
  `npm run check:leaks` 0 findings.

### S1-T10 — Slice B1 verification, evidence, and PR

- **Covers**: REQ-CLH-013, REQ-CLH-015, REQ-CLH-017, REQ-CLH-019 →
  AC-26, AC-28, AC-30, AC-31.
- **Files**: `specs/features/cli-onboarding-and-local-hitl/05-evidence.md`
  (evidence update only; `04-contract.md` untouched).
- **Test-first / checks** (all on final committed tree):
  1. `git diff --name-only <base>...HEAD` subset of B1 closed scope; no
     files outside `04-contract.md` §5.2.
  2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` — 0 failures; report
     new total (existing tests unchanged + new B1 tests).
  3. `npm run check:docs-onboarding` exit 0; `npm run check:leaks` 0 findings;
     `npm pack --dry-run --json` version `0.9.1`, 0 `specs/` entries,
     `.env.example` included.
  4. `shasum -a 256 specs/features/cli-onboarding-and-local-hitl/04-contract.md`
     unchanged from §6 evidence hash; registry hash unchanged.
  5. Confirm tool count still 10 and all existing tests untouched (B1 diff
     contains no existing test edits).
  6. Open Ready PR for B1 against `main` (or stack per coordinator); do not
     merge; record URL/commit in evidence as required by Wave 2 process.
- **Implement**: No runtime code; update `05-evidence.md` with commands/
  results; fix any failures within scope and re-run all gates.
- **Verify**: all gates above green and recorded.

---

## Slice B2 — Local HITL closed loop and domain switch

### S2-T1 — Optional `FEISHU_DOMAIN=feishu|lark`

- **Covers**: REQ-CLH-011 → AC-22, AC-30.
- **Files**: `src/config.mjs`, `src/sdk.mjs`, `src/bridge.mjs`,
  `src/decision-send.mjs`, `src/index.mjs` (export if needed),
  `test/feishu-domain.test.mjs` (new).
- **Test-first**:
  1. `loadConfig` default `feishuDomain === 'feishu'`; `'lark'`/`' LARK '`
     accepted → `'lark'`; invalid non-empty values throw `ConfigError`
     `/FEISHU_DOMAIN must be one of: feishu, lark\./`; process env overrides
     file; empty value → default; `describeConfig` includes safe
     `feishu_domain`.
  2. `resolveSdkDomain(sdk, config)`: default/unknown config → `Domain.Feishu`;
     `'lark'` → `Domain.Lark`; fake SDK missing `Domain.Lark` with default
     does not throw; `'lark'` with missing `Domain.Lark` throws.
  3. `createFeishuClient` passes mapped enum via fake SDK capturing options.
  4. `startBridge` with fake SDK `Domain: { Feishu: 0, Lark: 1 }`: default
     unset → Client and WSClient options.domain `0`, log contains
     `open.feishu.cn`; `feishuDomain: 'lark'` → both `1`, log contains
     `open.larksuite.com`; startup log includes `feishu_domain`.
- **Implement**:
  - `src/config.mjs`: parse/validate `FEISHU_DOMAIN`, expose `feishuDomain`
    on frozen config; `describeConfig.feishu_domain`.
  - `src/sdk.mjs`: export `resolveSdkDomain`; use in `createFeishuClient`
    per `02-design.md` §10.
  - `src/bridge.mjs`: replace both `sdk.Domain.Feishu` with helper; dynamic
    host label for `onReady`; startup log field.
  - `src/decision-send.mjs`: pass `feishuDomain` where partial configs are
    used for `createFeishuClient` (outbox card patch path).
- **Verify**: `node --test test/feishu-domain.test.mjs test/config.test.mjs test/bridge.test.mjs test/decision-send.test.mjs`.

### S2-T2 — `src/mcp-wait.mjs` pure local wait module

- **Covers**: REQ-CLH-009 → AC-16, AC-17, AC-18.
- **Files**: `src/mcp-wait.mjs` (new),
  `test/mcp-wait-for-decision.test.mjs` (new).
- **Test-first**:
  1. Constants exact per `02-design.md` §8.2; `WAIT_TERMINAL_STATUSES`
     includes `resolved`, `applied`, `failed`, `cancelled`, `invalidated`,
     `expired`.
  2. Fake `now`/`sleep` + injected `loadStatus`: immediate terminal for each
     terminal status returns payload shape with `ok:true, timed_out:false,
     found:true`, `status`, `decision_resolved`, `resolution`, `execution`,
     `waited_ms`, `poll_count`, no `code`; delayed resolution (pending →
     pending → resolved) returns terminal with expected polls/elapsed and
     each sleep `<= pollIntervalMs`.
  3. Timeout: pending until deadline returns `ok:true, timed_out:true,
     code:"TIMEOUT"`, latest status fields, `waited_ms <= timeoutMs`,
     sleep never exceeds remaining budget; `timeout_ms:0` single read;
     `expires_at` past while pending returns effective `status:"expired"`,
     `expired:true`, `timed_out:false`.
  4. NOT_FOUND on first read returns immediate `ok:false, code:"NOT_FOUND",
     found:false`; missing store path via real `HitlRequestStore` behavior
     (empty temp dir/no file) creates no files; store read throw returns
     `ok:false, code:"STORE_ERROR"` sanitized.
  5. Abort signal (programmatic) returns `code:"CANCELLED"` promptly.
  6. Real store cross-process visibility test: seed pending request via
     `HitlRequestStore`, then resolve via a separate instance during polling
     (real short sleeps e.g. 10ms) → wait returns resolved with resolution.
  7. No network/credentials: run with empty env/global fetch spy that
     throws if called → no throw; no fetch call.
- **Implement**:
  - `src/mcp-wait.mjs` per `02-design.md` §8.2: constants, `waitForDecision`,
    default sleep with abort, read-only `HitlRequestStore({ filePath:
    storePath, now })` + `getStatus`, effective expiry check, payload
    builders. Use shared store resolver to compute path when caller passes
    store path resolution inputs; `storePath` may be `null`/empty → treat as
    default per resolver.
- **Verify**: `node --test test/mcp-wait-for-decision.test.mjs`.

### S2-T3 — MCP `wait_for_decision` tool + tool-count/test updates

- **Covers**: REQ-CLH-009, REQ-CLH-013 → AC-15, AC-16, AC-17, AC-25, AC-26.
- **Files**: `src/mcp-server.mjs`, `src/index.mjs` (exports if needed),
  `test/mcp-server.test.mjs`, `test/mcp-external-template.test.mjs`,
  `test/mcp-wait-for-decision.test.mjs`.
- **Test-first**:
  1. Update tool-list expectations in `test/mcp-server.test.mjs` (sorted
     names list + `wait_for_decision`; counts 10 → 11; `others.length` 9 → 10;
     titles) and `test/mcp-external-template.test.mjs` (count 10 → 11, sorted
     name list). Verify external-template parity still deep-equals base.
  2. Schema tests: `wait_for_decision` schema has `additionalProperties:false`,
     `required:['request_id']`, properties `request_id`, `store_path`,
     `timeout_ms`, `poll_interval_ms` with exact patterns/bounds/defaults.
  3. Validation tests: missing `request_id`, unknown property, non-integer
     timeout/poll, out-of-range timeout (`-1`, `600001`) and poll (`9`,
     `5001`) → `INVALID_TOOL_ARGUMENTS` with paths
     `arguments.timeout_ms` / `arguments.poll_interval_ms` / etc.; zero
     store writes.
  4. Integration: `tools/call wait_for_decision` against seeded temp store:
     already-resolved → terminal payload (`isError` false, structuredContent
     equals parsed text); pending resolved after short poll (10ms interval,
     small timeout, mutate store from another instance/timer) → terminal;
     never-resolved with `timeout_ms: 20` → `ok:true, timed_out:true,
     code:"TIMEOUT"`, `isError` false, latest status; unknown id →
     NOT_FOUND, `ok:false` (isError true) immediate; env
     `AGENT_HITL_STORE` resolution + explicit `store_path` override;
     initialize instructions mention `wait_for_decision` while retaining
     existing asserted substrings.
  5. MCP bin `--help` now lists 11 tool names (dynamic; test still passes).
- **Implement**:
  - Add `WAIT_FOR_DECISION_SCHEMA`, handler in `toolHandlers`, entry in
    `MCP_TOOLS`, runtime range validation, store-path resolution (explicit
    `store_path` > server options > env/config resolution > default), pass
    `now`/`sleep` injection from `serverOptions` for deterministic tests,
    update `initialize.instructions`.
  - Use `sanitizeToolPayload` existing pipeline for all results; timeouts are
    normal `ok:true` results; NOT_FOUND/STORE_ERROR use `ok:false` shape per
    existing conventions.
- **Verify**: `node --test test/mcp-wait-for-decision.test.mjs test/mcp-server.test.mjs test/mcp-external-template.test.mjs test/security-external-template.test.mjs test/skill-drift.test.mjs`.

### S2-T4 — Config `localHitl` + bridge CLI `--local-hitl`

- **Covers**: REQ-CLH-010, REQ-CLH-017 → AC-19, AC-21.
- **Files**: `src/config.mjs`, `src/bridge-cli.mjs`,
  `test/bridge-local-hitl.test.mjs` (new).
- **Test-first**:
  1. Config: `AGENT_HITL_LOCAL_ONLY` vocabulary (`true/1/yes/on` true,
     `false/0/no/off`/empty false; invalid non-empty throws `ConfigError`
     message); option `localHitl:true` or env true sets `config.localHitl`;
     missing webhook + local true does **not** throw and yields
     `webhookUrl:''`/`webhookDisplay:''`; valid webhook in local mode stays
     parsed; without local flag/env missing webhook throws error containing
     `/AGENT_WEBHOOK_URL/` and `--local-hitl`/`AGENT_HITL_LOCAL_ONLY=1` hint;
     `describeConfig` includes `local_hitl`.
  2. `runBridgeCli`: `--local-hitl` passes `localHitl:true` (and `envFile`
     when `--env-file`) to injected loader; no `--local-hitl` passes false;
     `--help` documents flags; unknown flag/missing `--env-file` value exit
     2; no flags behavior matches existing bin.
  3. `agent-lark-ui bridge --local-hitl` forwarding is covered via T8
     existing generic dispatch plus this task's CLI option test.
- **Implement**:
  - `src/config.mjs`: `localHitl` option/env parsing, webhook requirement
    gating (`requireWebhook && !localHitl`), best-effort webhook parsing in
    local mode, improved missing-webhook error hint, frozen config field,
    describeConfig.
  - `src/bridge-cli.mjs`: add `--local-hitl` boolean flag; pass through to
    `loadConfig` and `startBridge` via configured config; update help text;
    keep signal/shutdown behavior.
- **Verify**: `node --test test/bridge-local-hitl.test.mjs test/config.test.mjs test/bridge.test.mjs`.

### S2-T5 — Local-hitl card-callback commit path

- **Covers**: REQ-CLH-010, REQ-CLH-017 → AC-20, AC-30.
- **Files**: `src/hitl-callback.mjs`,
  `test/bridge-local-hitl.test.mjs`.
- **Test-first**:
  1. With `localHitl:true` and seeded pending store + fake patch + rejecting
     `forwardToWebhook` spy: accepted click fast-ACKs, background commits
     resolution to store (`resolved`, resolution choice/payload), patches
     resolved card once, rejects/no-forward (spy called 0 times); audit log
     (when injected) records existing decision event; outbox store (when
     injected) receives zero enqueue calls; `waitForIdle` waits for commit.
  2. Gate preservation matrix with `localHitl:true`: non-allowlisted operator,
     empty allowlist, card-level `allowed_approvers` mismatch, unsupported
     protocol, stale `subject_revision`/state, expired request, duplicate
     event/dedupe replay, terminal-status click, concurrent processing lease
     — each behaves exactly like webhook mode (same toast/card/no commit/no
     patch where applicable) and never commits locally.
  3. Refused commit path (e.g., store already terminal/expired):
     appropriate terminal card patched, no webhook call, no crash.
  4. Store error path: rollback pending (if still processing), retry notice,
     no false resolved.
  5. `localHitl:false`/omitted: existing behavior unchanged — forward called
     then commit; forward failure rolls back and enqueues outbox as before
     (existing hitl-callback tests remain green).
  6. No `localHitl` param but `config.localHitl === true` also enables local
     mode.
- **Implement**:
  - `src/hitl-callback.mjs` per `02-design.md` §9.2: accept `localHitl`
    (explicit or from config), branch `deliverInBackground` before webhook
    call; reuse existing commit/refusal/safePatch/audit/rollback code; log
    sanitized local resolution; do not enqueue outbox in local success.
  - Preserve exact existing order/timing of gates and fast-ACK.
- **Verify**: `node --test test/bridge-local-hitl.test.mjs test/hitl-callback.test.mjs test/bridge.test.mjs` (and any callback-named suites discovered by `npm test`).

### S2-T6 — Bridge wiring: domain, local-hitl, inbound skip, logs

- **Covers**: REQ-CLH-010, REQ-CLH-011 → AC-19, AC-20, AC-21, AC-22.
- **Files**: `src/bridge.mjs`, `test/bridge-local-hitl.test.mjs`,
  `test/feishu-domain.test.mjs`.
- **Test-first**:
  1. `startBridge` with `config.localHitl:true`, no `webhookUrl`, fake SDK
     and rejecting `fetchImpl`: constructs Client + WSClient with mapped
     domain, registers `im.message.receive_v1` and `card.action.trigger`,
     starts/returns (no startup throw); startup log includes
     `local_hitl: true` and webhook `(not configured)`.
  2. Card callback through fake dispatcher handler with seeded store uses
     local commit path (no fetch).
  3. Inbound message event in local mode with no webhook: after gates, no
     fetch call/throw; sanitized warning logged once per event; no inbox
     enqueue. **Seeded durable inbox regression**: with inbox configured and
     pre-existing pending/in-flight rows, attempt counters, dead-letter state
     and sweep cursor, assert startup logs the inbox-disabled warning, no
     tick/sweep timers are scheduled, `dispatchChat`/`notify`/`runSweep`
     forward nothing and call no `client.im.message.list`, and pre-existing
     inbox rows/cursors/files stay byte-unchanged (no claim/retry/release/
     dead-letter).
  4. Default mode (config without localHitl): callback/ordering/retry/
     rollback/outbox/forwarding/timers and connected-log/domain behavior
     unchanged apart from additive sanitized startup fields (`local_hitl`,
     `feishu_domain`); existing `test/bridge.test.mjs` passes untouched.
  5. Local mode + valid webhook URL: card click commits locally and fetch is
     not called for card action; inbound message may forward to webhook and
     timers/sweeps run unchanged.
- **Implement**:
  - `src/bridge.mjs`: `resolveSdkDomain` for Client/WSClient; local flag
    passed to `createCardActionHandler`; dynamic onReady host label;
    startup log fields; compute `inboundDisabled = localHitl &&
    !config.webhookUrl` and guard the whole inbound path when true: handler
    skip branch (single sanitized warning, no enqueue), no-op
    `dispatchChat`/`notify`, never call `runSweep` or schedule tick/sweep
    timers, `runInboundSweep` returns without `im.message.list`/cursor writes,
    pre-existing inbox rows untouched, startup inbox-disabled warning;
    preserve default paths except additive startup fields/error hint.
- **Verify**: `node --test test/bridge-local-hitl.test.mjs test/feishu-domain.test.mjs test/bridge.test.mjs`.

### S2-T7 — End-to-end zero-webhook local loop test

- **Covers**: REQ-CLH-009, REQ-CLH-010 → AC-23.
- **Files**: `test/local-hitl-loop.test.mjs` (new).
- **Test-first**:
  1. Temp `AGENT_HITL_STORE`; env **without** `AGENT_WEBHOOK_URL`; MCP
     server (fake send client so `send_decision_card` live registers pending
     request in store); bridge wired with `config.localHitl:true` (fake SDK
     WS handler or direct callback handler) and rejecting webhook spy;
     start `wait_for_decision` (short poll 10ms, timeout e.g. 1000ms),
     simulate click mid-wait through the card-action handler (operator
     allowlisted, valid protocol, matching request_id/option), await both:
     wait returns `ok:true, timed_out:false, status:"resolved",
     decision_resolved:true, resolution.choice_id`, store terminal,
     card patch called once with resolved card, webhook spy never called.
  2. Negative: click from non-allowlisted operator during wait → wait
     times out with `code:"TIMEOUT", status:"pending"` and store remains
     pending (no local commit).
  3. Test uses injectable `now`/`sleep` or small real timers deterministically
     (no flaky long waits; bounded timeouts).
- **Implement**: No production code unless defects found; add test.
- **Verify**: `node --test test/local-hitl-loop.test.mjs` plus the full B2
  targeted suite.

### S2-T8 — B2 docs, SKILL.md, protocol, `.env.example` sync

- **Covers**: REQ-CLH-012, REQ-CLH-013 → AC-24, AC-25, AC-27.
- **Files**: `skills/agent-lark-ui/SKILL.md`, `README.md`,
  `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`, `.env.example`.
- **Test-first**: Before edits, run `npm run check:docs-onboarding` and
  `node --test test/skill-drift.test.mjs test/security-external-template.test.mjs test/user-docs-onboarding-guard.test.mjs test/reply-card-consistency.test.mjs`
  to capture baseline; enumerate locked tokens from `02-design.md` §12. Do
  not modify guard/test lock files.
- **Implement**:
  - `SKILL.md`: change `Tools (10)` to `Tools (11)` and append
    `wait_for_decision` in the MCP line; add concise local-loop guide
    (`agent-lark-bridge --local-hitl` + `wait_for_decision`, zero webhook)
    and `FEISHU_DOMAIN` note without adding new lines beyond 50; preserve
    all `test/skill-drift.test.mjs` required tokens and references; keep
    frontmatter unchanged.
  - README: mention eleven tools/`wait_for_decision`, `--local-hitl` zero
    webhook local loop (`agent-lark-bridge --local-hitl` + shared
    `AGENT_HITL_STORE`), `FEISHU_DOMAIN=feishu|lark` default
    `feishu`/`open.feishu.cn` + `lark` international; update limitations
    section truthfully keeping all 9 limitation tokens, heading, config row,
    `NUL/C0/DEL`, 20 external-template tokens, 20+ required tokens.
  - QUICKSTART: add local loop commands (`agent-lark-bridge --local-hitl`,
    `wait_for_decision` mention via MCP), `FEISHU_DOMAIN`; keep nine locked
    headings/order, tokens, tarball URL, R3 command rules, all 9 limitation
    tokens; update troubleshooting accordingly.
  - INTEGRATIONS: update tool list to eleven including `wait_for_decision`;
    document zero-webhook local loop and `--local-hitl`; `FEISHU_DOMAIN`
    note; keep all required tokens/config snippets.
  - AGENT-ONBOARDING: document `wait_for_decision` and `--local-hitl` local
    completion path and `FEISHU_DOMAIN` availability while keeping exact
    test-locked patterns/tokens and no "message id" text.
  - `docs/protocol.md`: add additive subsections for `wait_for_decision`
    (terminal statuses, timeout cap, local-only), local-hitl callback
    commit (same gates, direct commit, no webhook/outbox), and
    `FEISHU_DOMAIN`; preserve existing protocol tokens required by
    `test/security-external-template.test.mjs`.
  - `.env.example`: add optional comments (`FEISHU_DOMAIN=feishu` default /
    `lark`; `AGENT_HITL_LOCAL_ONLY` comment for bridge card-only local
    mode); keep required keys/placeholders/no real secrets.
- **Verify**: `npm run check:docs-onboarding` exit 0;
  `node scripts/check-leaks.mjs` 0 findings;
  `node --test test/skill-drift.test.mjs test/security-external-template.test.mjs test/user-docs-onboarding-guard.test.mjs test/reply-card-consistency.test.mjs`;
  line count `wc -l skills/agent-lark-ui/SKILL.md` 35–50.

### S2-T9 — Slice B2 verification, evidence, and PR

- **Covers**: REQ-CLH-013, REQ-CLH-015, REQ-CLH-017, REQ-CLH-018,
  REQ-CLH-019 → AC-26, AC-28, AC-29, AC-30, AC-31.
- **Files**: `specs/features/cli-onboarding-and-local-hitl/05-evidence.md`
  (evidence update only; `04-contract.md` untouched).
- **Test-first / checks** (on final committed tree):
  1. `git diff --name-only <B1-base>...HEAD` subset of B2 closed scope
     (`04-contract.md` §5.3); B1 files modified only if explicitly in B2
     scope.
  2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` 0 failures; report
     new total; only the two MCP tool-count test files edited among existing
     tests.
  3. `npm run check:docs-onboarding` exit 0; `npm run check:leaks` 0
     findings; `npm pack --dry-run --json` version `0.9.1`, 0 `specs/`
     entries, `.env.example` included.
  4. Contract hash unchanged; registry hash unchanged; SKILL line count
     35–50.
  5. Ready PR for B2 against `main` (after B1 merged or stacked per
     coordinator); do not merge; record evidence.
- **Implement**: No runtime code; update `05-evidence.md`; fix in-scope
  failures and re-run gates.
- **Verify**: all gates green and recorded.

---

## Traceability matrix

| Requirement | Slice | Tasks | Acceptance criteria |
| --- | --- | --- | --- |
| REQ-CLH-001 | B1 | S1-T1 (entry), S1-T2 (bridge/mcp argv), S1-T8 | AC-01, AC-03 |
| REQ-CLH-002 | B1 | S1-T1, S1-T8 | AC-02, AC-03 |
| REQ-CLH-003 | B1 | S1-T6 | AC-06, AC-07, AC-08 |
| REQ-CLH-004 | B1 | S1-T5 | AC-04, AC-05 |
| REQ-CLH-005 | B1 | S1-T7 | AC-09, AC-10, AC-11 |
| REQ-CLH-006 | B1 | S1-T2 | AC-12 |
| REQ-CLH-007 | B1 | S1-T3 | AC-13 |
| REQ-CLH-008 | B1 | S1-T4 | AC-14 |
| REQ-CLH-009 | B2 | S2-T2, S2-T3, S2-T7 | AC-15, AC-16, AC-17, AC-18, AC-23 |
| REQ-CLH-010 | B2 | S2-T4, S2-T5, S2-T6, S2-T7 | AC-19, AC-20, AC-21, AC-23 |
| REQ-CLH-011 | B2 | S2-T1, S2-T6 | AC-22 |
| REQ-CLH-012 | B1/B2 | S1-T9, S2-T8 | AC-24, AC-25 |
| REQ-CLH-013 | B1/B2 | S1-T10, S2-T3, S2-T8, S2-T9 | AC-25, AC-26 |
| REQ-CLH-014 | B1/B2 | S1-T8, S1-T9, S1-T10, S2-T8, S2-T9 | AC-27 |
| REQ-CLH-015 | B1/B2 | S1-T10, S2-T9 | AC-28 |
| REQ-CLH-016 | Phase 0 | (Phase 0 capsule authoring) | AC-28, AC-31, AC-32 |
| REQ-CLH-017 | B1/B2 | S1-T2, S1-T3, S1-T4, S2-T1, S2-T4, S2-T5, S2-T6, S1-T10, S2-T9 | AC-30 |
| REQ-CLH-018 | B1/B2 | S1-T5, S1-T6, S1-T7, S1-T10, S2-T3, S2-T9 | AC-29, AC-08, AC-04 |
| REQ-CLH-019 | Phase 0/B1/B2 | S1-T10, S2-T9 | AC-31, AC-32 |
