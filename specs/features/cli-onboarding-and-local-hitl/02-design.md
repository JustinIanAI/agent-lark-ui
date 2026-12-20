# 02 — Technical Design

Feature: `cli-onboarding-and-local-hitl` (Wave 2, Slice B1 + Slice B2).
Specification only; implementation begins after Gate 1 approval. All command
grammars, flag names, orderings, schemas and payloads in this document are
normative. `04-contract.md` wins if the two ever disagree.

---

## 1. Artifact map and dependency graph

### 1.1 Slice B1 artifacts (closed list; see `04-contract.md` §5.2)

New modules/bins:
| Path | Kind | Depends on |
| --- | --- | --- |
| `bin/agent-lark-ui.mjs` | new executable bin (`0755`, `#!/usr/bin/env node`) | `src/cli.mjs` |
| `src/cli.mjs` | new unified dispatcher + usage | `src/cli-meta.mjs`, `src/cli-init.mjs`, `src/cli-doctor.mjs`, `src/cli-setup.mjs`, `src/bridge-cli.mjs`, `src/mcp-cli.mjs`, existing `main` functions |
| `src/cli-meta.mjs` | new dynamic package version + sole meta-flag helpers | `node:fs`, `node:url` |
| `src/cli-doctor.mjs` | new `doctor` command | `src/config.mjs`, `src/cli-meta.mjs`, `src/sdk.mjs` |
| `src/cli-init.mjs` | new `init` command | `src/cli-meta.mjs`, Node built-ins |
| `src/cli-setup.mjs` | new `setup` command + skill install | `src/cli-meta.mjs`, Node built-ins |
| `src/bridge-cli.mjs` | extracted bridge CLI (`runBridgeCli(argv, io)`) | `src/config.mjs`, `src/bridge.mjs`, `src/cli-meta.mjs` |
| `src/mcp-cli.mjs` | MCP bin argv handling (`handleMcpCli(argv, io)`) | `src/mcp-server.mjs`, `src/cli-meta.mjs` |

Edited modules/bins:
| Path | Change |
| --- | --- |
| `src/config.mjs` | unified env resolution incl. `cwd/.env`; `resolveHitlStorePath`, `resolveDefaultChatId`, `resolveEnvValues` helpers; `defaultChatId`; webhook error hint |
| `src/decision-send.mjs` | `--store`/`AGENT_HITL_STORE` resolution in `main`; default chat-id fallback; store/client consistency |
| `src/reply.mjs` | default chat-id fallback (target resolution) |
| `src/table-send.mjs` | default chat-id fallback |
| `src/image-send.mjs` | default chat-id fallback |
| `src/mcp-server.mjs` | env-file already supported; store-path resolution honors env `AGENT_HITL_STORE`/`FEISHU_HITL_STORE`; `send_decision_card` `chat_id` runtime fallback; **no tool-count change in B1** |
| `src/index.mjs` | additive exports for new config helpers (`resolveHitlStorePath`, `resolveDefaultChatId`) if tests/API expect them; no removals |
| `bin/agent-lark-send.mjs`, `bin/agent-lark-reply.mjs`, `bin/agent-lark-bridge.mjs`, `bin/agent-lark-image.mjs`, `bin/agent-lark-table.mjs` | sole `--version`/`-v` short-circuit before delegating; bridge bin delegates to `runBridgeCli` |
| `bin/agent-lark-mcp.mjs` | keep literal `process.exitCode = await runMcpStdio();` on zero-arg path; delegate non-empty argv to `handleMcpCli` |
| `package.json` | add `"agent-lark-ui": "bin/agent-lark-ui.mjs"` to `bin`; nothing else |
| `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md` | B1 behavior updates keeping Wave 1 guard green |
| `.env.example` | optional additive comments/keys for `FEISHU_CHAT_ID`/`LARK_CHAT_ID` and unified env resolution (no required-key changes) |

New B1 test files (closed list):
`test/cli-unified.test.mjs`, `test/cli-onboarding.test.mjs`,
`test/cli-setup.test.mjs`, `test/cli-config-precedence.test.mjs`.
(Existing test files are not edited in B1; all existing tests must pass
unchanged.)

### 1.2 Slice B2 artifacts (closed list; see `04-contract.md` §5.3)

New:
| Path | Kind | Depends on |
| --- | --- | --- |
| `src/mcp-wait.mjs` | pure local polling module + constants (`waitForDecision`) | `src/hitl-store.mjs`, `src/config.mjs` |
| `test/mcp-wait-for-decision.test.mjs` | new MCP wait tests | `src/mcp-wait.mjs`, `src/mcp-server.mjs` |
| `test/bridge-local-hitl.test.mjs` | new local-hitl callback/bridge tests | `src/bridge.mjs`, `src/hitl-callback.mjs` |
| `test/feishu-domain.test.mjs` | new domain mapping/config tests | `src/config.mjs`, `src/sdk.mjs`, `src/bridge.mjs` |
| `test/local-hitl-loop.test.mjs` | new end-to-end zero-webhook loop test | all of the above |

Edited:
| Path | Change |
| --- | --- |
| `src/config.mjs` | `FEISHU_DOMAIN` parsing/validation; `AGENT_HITL_LOCAL_ONLY`/`localHitl`; `requireWebhook` interaction; improved webhook error hint |
| `src/sdk.mjs` | `resolveSdkDomain(sdk, config)`; `createFeishuClient` uses it |
| `src/bridge.mjs` | Client + WSClient domain via helper; connected-log host label; pass `localHitl`; inbound skip without webhook in local mode; startup log fields |
| `src/hitl-callback.mjs` | local-hitl background commit path (skip `forwardToWebhook`) preserving all gates and patch/audit semantics |
| `src/mcp-server.mjs` | add 11th tool `wait_for_decision` (schema, handler, `MCP_TOOLS`, `toolHandlers`), update initialize instructions; tool-count tests updated |
| `src/bridge-cli.mjs` | parse `--local-hitl` and pass to `loadConfig`/`startBridge`; help text |
| `src/decision-send.mjs` | pass resolved `feishuDomain` to partial client configs used by outbox card patching |
| `src/index.mjs` | additive exports if needed (`WAIT_FOR_DECISION_*` constants / `resolveSdkDomain`) |
| `skills/agent-lark-ui/SKILL.md` | `Tools (11)` + `wait_for_decision` + local-hitl/local loop guidance; 35–50 lines; all drift-locked tokens preserved |
| `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md` | B2 behavior updates (wait tool, 11 tools, `--local-hitl`, `FEISHU_DOMAIN`); guard tokens/headings preserved |
| `docs/protocol.md` | additive section(s) for `wait_for_decision`, local-hitl callback commit, `FEISHU_DOMAIN`; existing locked tokens/lines preserved |
| `.env.example` | additive comments for `FEISHU_DOMAIN`, `AGENT_HITL_LOCAL_ONLY` |
| `test/mcp-server.test.mjs` | tool count 10 → 11, exact names array, `others.length` 9 → 10, titles; new wait tool coverage |
| `test/mcp-external-template.test.mjs` | tool count 10 → 11 and exact names array (external-template parity) |

Implementation order:
- **B1**: `src/cli-meta.mjs` + meta wiring/tests → config resolver + `loadConfig` fields → chat-id/store unification across CLI/MCP → `doctor` → `init` → `setup` → unified dispatcher/bin/package bin → docs/`.env.example` sync → full gates.
- **B2**: `FEISHU_DOMAIN` config/sdk + tests → `wait_for_decision` pure module + schema/handler + tool-count test updates → `bridge --local-hitl` CLI/config/callback/bridge + tests → end-to-end zero-webhook local loop test → SKILL/docs/protocol sync → full gates.

---

## 2. Unified CLI surface (`agent-lark-ui`)

### 2.1 Grammar

```
agent-lark-ui                        # prints help, exit 0
agent-lark-ui --version | -v         # prints exact package.json version + newline, exit 0
agent-lark-ui --help | -h            # prints help, exit 0
agent-lark-ui help [command]         # prints top-level or command help, exit 0
agent-lark-ui [--env-file <path>] <command> [args...]
```

Global leading `--env-file <path>` or `--env-file=<path>` is accepted before
`<command>` and forwarded to subcommands accepting it (`init`, `doctor`,
`setup`, `send`, `reply`, `bridge`, `mcp`). If the subcommand also receives
its own `--env-file`, exit 2 (`duplicate --env-file`). Unknown global flags
exit 2. `--version`/`-v` is only recognized as the sole argument (top-level or
per-bin); mixing with other args exits 2.

Commands and delegation:
| Command | Delegate | Notes |
| --- | --- | --- |
| `init` | `runInit(rest, io)` | `03-tasks.md` §B1 |
| `doctor` | `runDoctor(rest, io)` | `03-tasks.md` §B1 |
| `setup` | `runSetup(rest, io)` | `03-tasks.md` §B1 |
| `send` | `decision-send.main(rest, io)` | untouched business logic beyond ADR-CLH-007/008 |
| `reply` | `reply.main(rest, io)` | untouched business logic beyond ADR-CLH-008 |
| `bridge` | `runBridgeCli(rest, io)` | B1 adds `--env-file`, `--version`, `--help`; B2 adds `--local-hitl` |
| `mcp` | `handleMcpCli(rest, io)` | no args → stdio server; flags: `--env-file`, `--version`, `--help` |
| `help` | usage | `help <command>` prints that command's usage; unknown command exit 2 |

No arguments at all prints top-level help and exits 0. Unknown subcommand
prints `agent-lark-ui: unknown command: <name>` plus usage to stderr and exits
2.

### 2.2 Dynamic package version (`src/cli-meta.mjs`)

- `readPackageVersion({ packageRoot } = {})`: resolves `package.json` from
  `path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json')`
  (or an injected `packageRoot`) and returns `JSON.parse(...).version` as a
  string. It is called at invocation time; no module-level cached literal.
- `isSoleVersionFlag(argv)`: true iff `argv` is `['--version']` or `['-v']`.
- `writeVersion(stdout, version)`: writes `${version}\n`.
- Bin wiring pattern for send/reply/table/image:
  ```js
  const argv = process.argv.slice(2);
  if (isSoleVersionFlag(argv)) { writeVersion(process.stdout, readPackageVersion()); process.exitCode = 0; }
  else { process.exitCode = await main(argv); }
  ```
  Bridge bin delegates to `runBridgeCli(argv)` which uses the same helpers.
  MCP bin:
  ```js
  import { runMcpStdio } from '../src/mcp-server.mjs';
  import { handleMcpCli } from '../src/mcp-cli.mjs';
  const argv = process.argv.slice(2);
  if (argv.length > 0) {
    process.exitCode = await handleMcpCli(argv);
  } else {
    process.exitCode = await runMcpStdio();
  }
  ```
  The literal substring `process.exitCode = await runMcpStdio();` is retained
  for `test/security-external-template.test.mjs:516`; the bin contains no
  `templateFile`/`templatesDir` text.
- `handleMcpCli(argv, io = {})`:
  - sole `--version`/`-v` → print version, exit 0;
  - `--help`/`-h` (alone) → print usage line + the tool names from
    `MCP_TOOLS` (dynamic import from `src/mcp-server.mjs`) + config/env note;
    exit 0;
  - `--env-file <path>` / `--env-file=<path>` → call
    `runMcpStdio({ ...io, envFile: path })`; missing value exit 2;
  - no args → `runMcpStdio(io)`;
  - unknown flag/extra arg → stderr error, exit 2 (no stdio hang).
- `runBridgeCli(argv, io = {})`: parses `--version`/`-v` (alone),
  `--help`/`-h`, `--env-file <path>`/`--env-file=<path>`, and (B2)
  `--local-hitl`. Moves the existing bridge startup/signal/shutdown logic from
  `bin/agent-lark-bridge.mjs` unchanged, passing
  `loadConfig({ env, envFile, requireWebhook: true, ...(B2: localHitl) })`.
  Unknown option/missing value exit 2. Existing behavior with no args is
  unchanged.
- `runAgentLarkUi(argv, io)` in `src/cli.mjs` accepts injectable `io` for
  tests (streams, env, cwd, homeDir, etc. passed to subcommands); default
  uses process globals.

---

## 3. Configuration unification (`src/config.mjs`)

### 3.1 Env-file resolution (B1)

`resolveEnvFilePath({ explicitPath, env = process.env, packageRoot = PACKAGE_ROOT, cwd = process.cwd(), existsSync = fs.existsSync } = {})`:

1. If `explicitPath` is a non-empty string: resolve absolute; if
   `!existsSync(resolved)` throw `ConfigError('Env file not found: <resolved>')`;
   return it.
2. Candidate chain (non-empty trimmed strings only, resolved absolute):
   `env.AGENT_ENV_FILE`, `env.FEISHU_ENV_FILE`, `env.FEISHU_BRIDGE_ENV_FILE`,
   `path.join(cwd, '.env')`, `path.join(packageRoot, '.env')`.
3. Return the first candidate existing on disk, else `null`.

`loadConfig` and all lightweight helpers pass `cwd` through (`loadConfig`
accepts optional `cwd` defaulting to `process.cwd()`). Process env values
override file values as today (`raw(key)` semantics unchanged). All new
modules that need an env file (`cli-doctor`, `cli-init`, `cli-setup`,
`bridge-cli`, `mcp-cli`) use this resolver rather than ad-hoc reads.

### 3.2 New lightweight helpers (credential-free)

Add exported helpers (also re-exported from `src/index.mjs`; additive):
- `resolveConfigValues({ env = process.env, envFile, packageRoot = PACKAGE_ROOT, cwd = process.cwd(), existsSync, readFileSync })`:
  resolves the env file via §3.1 and returns `{ env_file, values }` where
  `values` merges `fileVars` then process env (process env wins for non-empty
  trimmed values; empty/whitespace env value falls back to file value exactly
  like `loadConfig.raw`). It never requires credentials and never writes.
  Missing explicit `envFile` throws `ConfigError` (propagated as exit 2 by CLI
  entrypoints that call it).
- `resolveHitlStorePath({ explicitPath, env, envFile, packageRoot, cwd, ... } = {})`:
  - if `explicitPath` is a non-empty string → `path.resolve(explicitPath)`;
  - else read `AGENT_HITL_STORE` then `FEISHU_HITL_STORE` from
    `resolveConfigValues(...).values` (trimmed; first non-empty) →
    `path.resolve(value)`;
  - else `path.resolve(path.join(packageRoot, '.runtime', 'hitl-requests.json'))`.
  Never creates files/directories; never requires credentials.
- `resolveDefaultChatId({ env, envFile, packageRoot, cwd, ... } = {})`:
  returns `{ chat_id, source }` where source is `'FEISHU_CHAT_ID'`,
  `'LARK_CHAT_ID'`, or `null` (empty). Reads `FEISHU_CHAT_ID` first, then
  `LARK_CHAT_ID`, trimmed. No format validation here.
- `isValidChatId(value)` (or existing regex helper):
  `/^oc_[A-Za-z0-9_-]{3,}$/` — same shape used by CLIs/MCP today.

`loadConfig` additions:
- `defaultChatId` = trimmed `FEISHU_CHAT_ID` or `LARK_CHAT_ID` (raw, no throw
  on invalid format).
- `hitlStorePath` computed via `resolveHitlStorePath` semantics using the
  same resolved env/file values (retains existing behavior and default path).
- (B2) `feishuDomain` and `localHitl` per §10/§9.
- `describeConfig(config)` additions (non-secret): `default_chat_id:
  config.defaultChatId ? '(configured)' : '(none)'`, plus B2
  `feishu_domain: config.feishuDomain ?? 'feishu'`, `local_hitl:
  config.localHitl === true`. Existing keys remain.
- Missing-webhook error message: preserve the existing prefix
  `Missing required environment variable: AGENT_WEBHOOK_URL.` and append the
  actionable hint about `--local-hitl` / `AGENT_HITL_LOCAL_ONLY=1` in B2
  (§9.2). Must still match `/AGENT_WEBHOOK_URL/`.

### 3.3 Send CLI store resolution (B1)

- `parseDecisionSendArgs(argv, options = {})` keeps its default `store:
  DEFAULT_STORE_PATH` when called directly with no `options.defaultStore`
  (existing parser tests unchanged); it accepts optional
  `options.defaultChatId` for §7.
- In `decision-send.main`, before executing any mode that touches the store
  (request, status, metrics, outbox, reconcile, lifecycle, apply/fail), resolve
  once:
  - explicit `--store` (parser knows whether the user supplied it; track via
    `storeExplicit` or `options.store !== undefined` sentinel) →
    `path.resolve(options.store)`;
  - otherwise `resolveHitlStorePath({ env, envFile: options.envFile, cwd:
    io.cwd, packageRoot: io.packageRoot, ...fs injections })`.
  Use this resolved path in every branch instead of `path.resolve(options.store)`.
  `runMcpStdio`/existing programmatic callers that pass `options.store`
  directly to exported functions keep their explicit value (no env override
  of explicit programmatic store).
- For read-only modes, an explicit `--env-file` that does not exist is a
  config/usage error: `main` catches `ConfigError`, writes one sanitized line
  to stderr, returns 2. With no env file present, default path is used as
  before.

---

## 4. `agent-lark-ui doctor`

### 4.1 CLI grammar

```
agent-lark-ui doctor [--env-file <path>] [--json] [--live] [--help|-h]
```

`--json` prints one compact JSON object to stdout. `--help`/`-h` prints usage
and exits 0. Unknown flags exit 2. `--live` performs a read-only network token
probe (§4.4); without it, zero network calls.

### 4.2 Output contract

Human output: one line per check:
`<status> <name>: <detail>` plus an optional `  hint: <hint>` line when a
hint exists. Header human line may show version/env file/store path (no
values). JSON:
```json
{
  "ok": true,
  "version": "0.9.1",
  "env_file": "/absolute/path/to/agent-lark-ui.env",
  "store_path": "/absolute/path/to/hitl-requests.json",
  "checks": [
    { "name": "node_version", "status": "ok", "detail": "v22.0.0" }
  ]
}
```
- `checks` has deterministic order and every item has `name`, `status`
  (`ok`|`warn`|`fail`|`skip`), `detail` (string); `hint` (string) is optional
  and present only when actionable.
- `ok` is true iff no check has `status: "fail"`.
- Exit code: `0` if `ok`, `1` if any `fail`, `2` for usage/config errors
  (unknown flag, missing explicit `--env-file`).
- Every string is sanitized; secrets and full webhook tokens never appear.
  Credential checks report presence/variant names only, never values (even
  for App ID).

### 4.3 Checks (exact names/order)

| # | `name` | Inputs | Status rules |
| --- | --- | --- | --- |
| 1 | `node_version` | `process.version` (injectable `io.nodeVersion`) | `ok` if major >= 22; else `fail` with hint to upgrade to Node >= 22 |
| 2 | `package_version` | `readPackageVersion()` | `ok` always (detail = version) |
| 3 | `env_file` | unified env resolution | `ok` if a file resolved (detail = path); `warn` if none (`no env file found; using process environment only`) |
| 4 | `app_id` | effective `LARK_APP_ID`/`FEISHU_APP_ID` presence | `ok` if present (detail names which key variant is set, or `present`; never value); `fail` if absent with hint to set `LARK_APP_ID` or `FEISHU_APP_ID` or run `agent-lark-ui init` |
| 5 | `app_secret` | effective `LARK_APP_SECRET`/`FEISHU_APP_SECRET` presence | `ok` if present (detail `present`; never value/variant leak unnecessary); `fail` if absent |
| 6 | `chat_id_default` | `FEISHU_CHAT_ID`/`LARK_CHAT_ID` | `ok` if set and valid `oc_...` (detail mentions source key, not value; or presence); `warn` if unset (`pass --chat-id explicitly or set FEISHU_CHAT_ID/LARK_CHAT_ID`); `fail` if set but invalid format (no value echoed) |
| 7 | `hitl_store` | `AGENT_HITL_STORE`/`FEISHU_HITL_STORE` presence + resolved path | `ok` if configured via env/file (detail shows resolved path); `warn` if unset (detail `default <path>`); always includes resolved `store_path` at top level |
| 8 | `store_writable` | parent directory of resolved store path | `ok` if nearest existing ancestor of `path.dirname(storePath)` is writable (`fs.accessSync(ancestor, fs.constants.W_OK)`); `fail` otherwise. Never creates directories/files |
| 9 | `webhook_url` | effective `AGENT_WEBHOOK_URL` | `ok` if valid absolute `http:`/`https:` URL (detail `configured (valid URL)`; never prints URL); `warn` if unset (hint: required by `agent-lark-bridge`; outbound CLIs do not need it [B2: or use `--local-hitl`]); `fail` if non-empty but invalid URL |
| 10 | `token_probe` | present only when `--live` is passed | `skip` if credentials/env file incomplete (hint); `ok` if token API returns success (detail `tenant access token issued; expire=<n>` — never token); `fail` if request errors (sanitized code/message without secrets, hint to check credentials, permissions and `FEISHU_DOMAIN`) |

### 4.4 `--live` token probe

- Uses `loadConfig({ env, envFile, requireWebhook: false, ...(B2: localHitl not relevant) })`
  with `io.sdk`/`io.client` injection for tests; default `sdk = await loadSdk()`,
  `client = io.client ?? createFeishuClient(sdk, config)`.
- Calls `client.auth.tenantAccessToken.internal.create({ data: { app_id:
  config.appId, app_secret: config.appSecret } })` (SDK 1.46+ shape; verified
  in `node_modules/@larksuiteoapi/node-sdk/types/index.d.ts:20006-20025`).
- Success = resolved response where numeric `code` (if present) is `0` or
  `data.tenant_access_token` is a non-empty string. Never returns or logs the
  token itself; expiry number may be logged if numeric.
- Error path: catches thrown errors and non-zero codes, sanitizes via
  existing secret scrubbing (app secret, app id, webhook URL, token if
  present), emits `fail` with concise code/message. No stack trace.
- Network timeout: rely on SDK default or bounded `Promise.race` (e.g. 15 s)
  so doctor cannot hang indefinitely.

---

## 5. `agent-lark-ui init`

### 5.1 Grammar

```
agent-lark-ui init [--env-file <path>]
  [--app-id <id>] [--app-secret <secret>]
  [--chat-id <oc_...>] [--webhook-url <url>]
  [--force] [--dry-run] [--json] [--help|-h]
```
- Default target: `path.join(env.XDG_CONFIG_HOME || path.join(env.HOME ||
  os.homedir(), '.config'), 'agent-lark-ui', '.env')` (the home directory is
  injectable for tests).
- `--env-file <path>`/`--env-file=<path>` sets an explicit target (relative
  paths resolved against `cwd`).

### 5.2 Behavior

1. Resolve target path. Check existence (`fs.existsSync`/lstat); if exists and
   `--force` not set:
   - `--json`: `{ "ok": false, "code": "ENV_FILE_EXISTS", "env_file":
     "<target>" }` to stdout; human: one-line error to stderr; exit `1`;
     zero writes.
2. Gather values:
   - required: app id (from `--app-id`, else interactive TTY prompt), app
     secret (from `--app-secret`, else interactive TTY prompt with no echo);
   - optional: chat id (`--chat-id`), webhook URL (`--webhook-url`).
   - If any required value is still missing:
     - on interactive TTY: prompt (readline; secret prompt disables echo);
     - on non-TTY: fail closed — stderr error naming the missing flags, exit
       `2`, zero writes, create no directories.
3. Validate values before any write:
   - app id: trimmed non-empty, `^[A-Za-z0-9._-]{1,256}$`; app secret: trimmed
     non-empty, `^[A-Za-z0-9._-]{1,256}$` and no newline/control chars;
     chat id when given: `^oc_[A-Za-z0-9_-]{3,}$`; webhook when given: valid
     absolute `http:`/`https:` URL with no whitespace/control chars.
   - Error messages name the flag/key, never the value (especially secret).
4. Build file content:
   ```
   # agent-lark-ui environment (generated by agent-lark-ui init)
   LARK_APP_ID=<appId>
   LARK_APP_SECRET=<appSecret>
   FEISHU_CHAT_ID=<chatId>        # only when provided
   AGENT_WEBHOOK_URL=<url>        # only when provided
   ```
   Ensure trailing newline; reject values containing newline/control chars.
5. `--dry-run`: print target path + planned key names (values redacted, show
   `(provided)` or omit) and mode `0600`; create no dirs/files. Dry-run
   validates first: with an existing target and no `--force`, report planned
   refusal `ok:false, code:"ENV_FILE_EXISTS"`, exit 1, no writes; with
   `--force`, report planned overwrite, exit 0.
6. Write atomically (not dry-run):
   - `mkdirSync(dirname(target), { recursive: true, mode: 0o700 })`; do not
     loosen existing directory modes;
   - create temp file in same directory with `fs.openSync(tmp, 'wx',
     0o600)`, write content, `fs.fchmodSync(fd, 0o600)` / `chmodSync(tmp,
     0o600)`, close, `renameSync(tmp, target)`;
   - on error, unlink temp if present; return exit 1 with sanitized error.
7. Output:
   - human: `Created <target> (mode 0600).` / `Overwrote <target> (mode 0600).`
     (no values);
   - `--json`: `{ "ok": true, "env_file": "<target>", "created": true,
     "overwritten": false, "keys": ["LARK_APP_ID", "LARK_APP_SECRET", ...] }`;
     on existing-file refusal `{ "ok": false, "code": "ENV_FILE_EXISTS",
     "env_file": "<target>" }`; on usage/validation errors stderr message +
     exit 2 (JSON mode may emit `{ "ok": false, "code": "USAGE_ERROR", ... }`).
   - Exit codes: 0 success/dry-run planned, 1 existing-conflict/IO error, 2
     usage/validation/non-TTY-missing-input.
8. Secret silence: tests spawn with a unique secret via flag/stdin and assert
   stdout/stderr never contain it in human/JSON/dry-run/error modes.

---

## 6. `agent-lark-ui setup`

### 6.1 Grammar

```
agent-lark-ui setup --client codex|claude|cursor
  [--install-skill] [--dry-run] [--env-file <path>] [--command <path>]
  [--out <path>] [--skill-dir <dir>] [--force] [--json] [--help|-h]
```
- `--client` is required; missing/invalid value → exit 2 usage error.
- `--dry-run` is the safe preview mode: zero writes, zero directory creation,
  zero external command execution; prints planned target/paths/config/skill
  copies and exits 0 only when the plan is valid and conflict-free. Dry-run
  never masks validation errors: invalid existing client config, a
  conflicting or non-canonical `agent-lark-ui` entry, missing skill source,
  or a missing env-file path fails closed with the same exit code (1, or 2
  for usage/env-path errors) and zero writes as without `--dry-run`;
  `--dry-run --force` previews a forced replacement and exits 0. Without
  `--dry-run`, performs the idempotent setup.
- `--json` emits one compact JSON object; human mode prints concise lines.

### 6.2 Env-file path value

Resolve the path recorded in client config `env.AGENT_ENV_FILE`:
1. explicit `--env-file <path>` → `path.resolve(value)` (the explicit path
   is accepted as given; if relative it is resolved; the file need not exist
   yet so users can run `init` after setup);
2. else `AGENT_ENV_FILE` env → resolved (must be non-empty);
3. else `FEISHU_ENV_FILE` env → resolved;
4. else unified resolver finds an existing env file (`cwd/.env`,
   legacy vars, package-root `.env`) → resolved;
5. else exit 2 with `MISSING_ENV_FILE` hint: pass `--env-file` or run
   `agent-lark-ui init`.
No secrets are read or written into client configs; only this path is placed
in `env.AGENT_ENV_FILE`.

### 6.3 Targets and generated entries

Default MCP command string: absolute path to the installed package bin
`path.resolve(packageRoot, 'bin', 'agent-lark-mcp.mjs')`; `--command <path>`
overrides it (used verbatim). Entry shape:
```json
{
  "command": "<command>",
  "args": [],
  "env": { "AGENT_ENV_FILE": "<resolved env file path>" }
}
```

| Client | Default target | Format / merge |
| --- | --- | --- |
| `codex` | `${CODEX_HOME:-$HOME/.codex}/config.toml` | TOML table `[mcp_servers.agent-lark-ui]` with `command = <JSON-quoted>`, `args = []`, `env = { AGENT_ENV_FILE = <JSON-quoted> }` |
| `claude` | `<cwd>/.mcp.json` | JSON root `{ "mcpServers": { "agent-lark-ui": { command, args, env } } }` preserving other keys/servers; also prints equivalent `claude mcp add --transport stdio agent-lark-ui -e AGENT_ENV_FILE=<path> -- <command>` for reference |
| `cursor` | `${HOME}/.cursor/mcp.json` | same JSON `mcpServers` merge as claude |

`--out <path>` overrides the target file path for any client. `--command`
overrides the command string. `HOME`/`CODEX_HOME`/`cwd` are injectable via
`io` for tests.

### 6.4 JSON merge algorithm (claude/cursor)

1. If target exists: read UTF-8; `JSON.parse`. Invalid JSON, non-object root,
   or `mcpServers` present but non-object → fail closed (`code:
   "INVALID_CLIENT_CONFIG"`, exit 1, zero writes).
2. Missing target → start `{ "mcpServers": {} }`; missing `mcpServers` key →
   add it.
3. Inspect existing `mcpServers['agent-lark-ui']`:
   - deep-equal to desired entry → `status: "already_configured"`, no write,
     exit 0 (skill copy under `--install-skill` is independent; §6.6).
   - exists and differs → fail closed `code: "MCP_SERVER_EXISTS"`, exit 1,
     zero writes, unless `--force` (replace only this entry, preserving other
     servers/keys).
4. Build new JSON `JSON.stringify(obj, null, 2) + '\n'`; preserve all other
   top-level keys and server entries; do not reorder beyond insertion.
5. If existing file will be modified and no `<target>.bak` exists, copy the
   original bytes to `<target>.bak` (mode preserved/0600). Write via
   same-directory temp + rename; new files mode `0600`, existing files keep
   their existing mode (never widen). Ensure parent dir exists (0700 for
   newly created leaf where applicable; at minimum create with
   `recursive: true`).
6. `--dry-run` runs every validation/conflict check above first: a conflict
   (`MCP_SERVER_EXISTS`, exit 1) or invalid config (`INVALID_CLIENT_CONFIG`,
   exit 1) fails closed with zero writes instead of exiting 0; only a valid
   plan is previewed with exit 0 (`--dry-run --force` previews the forced
   replacement).

### 6.5 TOML key-path merge algorithm (codex, zero-dependency)

1. If target exists: read UTF-8 and scan with a TOML-aware key-path tokenizer
   (not raw substring matching). Track multi-line basic/literal strings and
   comments so commented/string text is ignored. Decode table headers
   (`[...]`/`[[...]]`) and dotted key assignments (`key = value`) into key
   paths, accepting bare keys, basic-quoted keys (`"..."` with TOML basic
   string unescaping), literal-quoted keys (`'...'`), and arbitrary
   whitespace around dots and brackets. Canonical entry path =
   `['mcp_servers', 'agent-lark-ui']`.
2. Detect declarations of the `mcp_servers` container itself or the
   `agent-lark-ui` entry (narrow predicate):
   - The exact canonical bare header line matching
     `^\s*\[mcp_servers\.agent-lark-ui\]\s*(#.*)?$` is the only managed
     block; it extends through the line before the next real table header
     (`[[...]]`/`[...]`) or EOF.
   - Any other non-canonical declaration whose decoded key path is exactly
     `['mcp_servers']` (the container itself) or equals or extends
     `['mcp_servers','agent-lark-ui']` fails closed with
     `MCP_SERVER_EXISTS` (exit 1, zero writes), even with `--force`, because
     editing it without a full TOML parser risks corrupting the file. This
     covers at least `[mcp_servers."agent-lark-ui"]`, mixed bare/quoted
     segments, whitespace variants such as `[ mcp_servers . 'agent-lark-ui' ]`,
     `[[mcp_servers.agent-lark-ui]]` (array of tables), dotted assignments
     `mcp_servers.agent-lark-ui = ...`/`mcp_servers.agent-lark-ui.command = ...`,
     `agent-lark-ui = ...` under `[mcp_servers]`, an exact `[mcp_servers]`
     container header, inline-table `mcp_servers = { ... }` at root (whether
     or not it contains `agent-lark-ui`), and
     `mcp_servers.agent-lark-ui = { ... }` at root.
   - **Unrelated sibling declarations are not conflicts**: decoded paths
     beginning `['mcp_servers','<other>']` — e.g. `[mcp_servers.other]`,
     `[mcp_servers."other"]`, `[[mcp_servers.other]]`, or dotted
     `mcp_servers.other.command = ...` — are preserved byte-for-byte and do
     not block appending the canonical block.
   - Malformed header/dotted-key syntax in a candidate line fails closed
     `INVALID_CLIENT_CONFIG` (exit 1, zero writes).
3. If no canonical block or conflicting declaration exists (including when
   unrelated sibling `[mcp_servers.<other>]` tables or dotted sibling keys
   exist): ensure content ends with `\n` (add if missing), add one blank
   line if non-empty, then append exactly:
   ```toml
   [mcp_servers.agent-lark-ui]
   command = "<command>"
   args = []
   env = { AGENT_ENV_FILE = "<envFile>" }
   ```
   followed by a trailing newline. Other file content is byte-preserved.
4. If the canonical block exists: compare its normalized text (trimmed
   trailing whitespace/newlines) with the canonical block above. Equal →
   `already_configured`, no write, exit 0. Different → fail closed
   `MCP_SERVER_EXISTS` unless `--force`; with `--force`, replace only the
   existing canonical block lines (remove old block and insert canonical
   block at that position) leaving other content intact.
5. Backup and atomic write rules as §6.4 step 5.
6. `--dry-run` runs the same conflict/invalid validation first: exit 1 zero
   writes on conflict or malformed config; valid plan (including
   `--dry-run --force`) previews and exits 0.
7. TOML string values are emitted with `JSON.stringify(value)` (valid TOML
   basic string escaping for normal path/command characters); control chars
   in path/command are rejected via usage error.

### 6.6 `--install-skill`

- Source directory: `path.resolve(packageRoot, 'skills', 'agent-lark-ui')`.
  Enumerate regular files deterministically (`SKILL.md`, then
  `references/*.json` sorted); fail closed exit 1 if source is missing or
  contains unexpected symlinks.
- Destination directory:
  - `codex`: `${CODEX_HOME:-$HOME/.codex}/skills/agent-lark-ui`
  - `claude`: `${HOME}/.claude/skills/agent-lark-ui`
  - `cursor`: `${HOME}/.cursor/skills/agent-lark-ui`
  - `--skill-dir <dir>` overrides the exact destination directory.
- Copy only package-owned files into the destination (creating the
  destination directory as needed; never delete or overwrite unrelated files
  that are not part of the package skill set; overwrite the package-owned
  file paths idempotently with the packaged content; refuse to follow
  symlinks that resolve outside the skill source). New destination dirs mode
  `0700`; files copy source content; no config/secret files are copied.
- `--dry-run`: when the overall plan is valid, list planned
  `{ from (relative to package), to }` operations, create nothing, exit 0.
  Validation/conflict errors are never masked: if the config step fails
  closed (conflict/invalid) during `--dry-run`, the error exit (1) wins,
  nothing is written or copied, and no skill preview is presented as success;
  `--dry-run --force` previews a forced replacement and exits 0.
- `--install-skill` may run with or without config setup; if config step
  fails closed (conflict/invalid), skill copy does not run.

### 6.7 Output and exit codes

- Human: status lines (`configured` / `already_configured` / `dry_run`),
  target paths, skill copy count; never secret values.
- `--json`: `{ "ok": true, "client": "codex", "status":
  "configured"|"already_configured"|"dry_run", "dry_run": false,
  "config_path": "...", "config_changed": true, "backup_path": "...|null",
  "skill_path": "...|null", "skill_files": ["SKILL.md", ...],
  "mcp_command": "..." }`; error JSON includes `{ "ok": false, "code":
  "INVALID_CLIENT_CONFIG"|"MCP_SERVER_EXISTS"|"MISSING_ENV_FILE"|"IO_ERROR",
  "message": "<sanitized>" }`. Exit code by error class: conflict/validation/
  IO errors (`INVALID_CLIENT_CONFIG`, `MCP_SERVER_EXISTS`, `IO_ERROR`) exit
  1; usage/config errors — including `MISSING_ENV_FILE` and missing/invalid
  env-file path (`--env-file` unresolved) — exit 2 (with `--json`, the JSON
  error object may be emitted together with exit 2 for env-path errors;
  otherwise a one-line stderr diagnostic accompanies exit 2), matching §6.2
  and `REQ-CLH-005.5`.
- Exit: 0 success/already_configured/valid dry-run preview; 1
  validation/conflict/IO (including when `--dry-run` is set); 2 usage/config
  (including missing env-file path / `MISSING_ENV_FILE`).

---

## 7. Default chat-id fallback integration (B1)

Shared rules (ADR-CLH-008):
- Explicit argument always wins; `FEISHU_CHAT_ID` primary, `LARK_CHAT_ID`
  fallback; validated with `^oc_[A-Za-z0-9_-]{3,}$` when used.
- Applied only in live modes where a chat target is required and omitted;
  **never injected into any dry-run target/output** (send, reply, table, or
  image) and never when `--message-id` is present.
- Missing or invalid fallback errors never echo the value.

Per command:
1. **`agent-lark-send` (`src/decision-send.mjs`)**:
   - `parseDecisionSendArgs(argv, { defaultChatId } = {})`: in the request
     send branch, when `!dryRun && !options.chatId && defaultChatId`: set
     `options.chatId = defaultChatId` (validate shape; on invalid throw
     `UsageError('FEISHU_CHAT_ID/LARK_CHAT_ID must be a Feishu chat id
     (oc_...)')`). When no default, keep exact existing error
     `--chat-id <oc_...> is required to send.`. Single-arg calls without
     `defaultChatId` keep current behavior (existing tests).
   - `main`: pre-scan argv for `--env-file`/`--env-file=` value; resolve
     `resolveDefaultChatId({ env, envFile, cwd, packageRoot })`; pass
     `{ defaultChatId: resolved.chat_id }` into parser. Config load still
     occurs in live path as today; explicit chat-id overrides.
2. **`agent-lark-reply` (`src/reply.mjs`)**:
   - `parseReplyArgs(argv, { defaultChatId } = {})`: after the ack-message
     branch (which ignores defaults), if `!opts.dryRun && !opts.messageId &&
     !opts.chatId && defaultChatId`: set `opts.chatId = defaultChatId`;
     validate; then existing target shape / one-of checks apply. Dry-run
     never receives the default: targetless `--dry-run` keeps the existing
     preview with `target: null`, and a dry-run with explicit `--chat-id` or
     `--message-id` is unchanged. Explicit `--chat-id` wins; explicit
     `--message-id` suppresses default application (so no "exactly one"
     error).
   - `main`: pre-scan `--env-file`; resolve default; pass into parser.
3. **`agent-lark-table` / `agent-lark-image`**:
   - Same optional `{ defaultChatId }` parser option; apply only when
     `!opts.dryRun` and neither `messageId` nor `chatId` is provided;
     validate; existing error texts unchanged when no default or when
     dry-run omits a target. Targetless reply/table dry-run previews stay
     unchanged (`target: null`); image `--dry-run` still requires an explicit
     `--message-id` or `--chat-id` exactly as today (the fallback is not
     applied in dry-run).
4. **MCP `send_decision_card` (`src/mcp-server.mjs`)**:
   - Do **not** alter `SEND_DECISION_CARD_SCHEMA` property set (`test/mcp-server.test.mjs:1530-1550`
     locks the sorted properties list).
   - In the runtime handler at `src/mcp-server.mjs:1272-1282`, compute
     effective chat id: `typeof args.chat_id === 'string' && args.chat_id !== ''
     ? args.chat_id : defaultChatIdFromEnvOrConfig`. Resolve default from
     `configuredConfig?.defaultChatId` if non-empty (constructor config) else
     read env/file (`env`, `serverOptions.envFile`) via
     `resolveDefaultChatId`; process env wins. If invalid/missing, return
     the existing `invalidToolArguments('send_decision_card', [{ path:
     'arguments.chat_id', why: 'must be a Feishu chat id (oc_...) when
     dry_run is false (or set FEISHU_CHAT_ID/LARK_CHAT_ID)' }])`-shaped error.
     On success use effective chat id for persistence/send/logging. Dry-run
     path remains unchanged (no chat id required).
   - Note: this handler uses `args.chat_id` before `loadConfig`; the default
     resolver is credential-free so fallback works before config load; the
     same effective id is used later in the send path.

---

## 8. MCP `wait_for_decision` (Slice B2)

### 8.1 Tool schema (`WAIT_FOR_DECISION_SCHEMA`)

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["request_id"],
  "properties": {
    "request_id": {
      "type": "string", "minLength": 1, "maxLength": 128,
      "pattern": "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"
    },
    "store_path": { "type": "string", "minLength": 1, "maxLength": 1024 },
    "timeout_ms": { "type": "integer", "minimum": 0, "maximum": 600000, "default": 30000 },
    "poll_interval_ms": { "type": "integer", "minimum": 10, "maximum": 5000, "default": 500 }
  }
}
```
- Description: pure-local, credential-free wait for a decision request in the
  shared local `HitlRequestStore`; polls until terminal status
  (`resolved`/`applied`/`failed`/`cancelled`/`invalidated`/`expired`) or
  timeout; never calls Feishu/webhook; use short timeouts and re-call if
  needed; returns structured `timed_out`/`code: "TIMEOUT"` on timeout.
- **Validator note**: the existing `validateSchema` (`src/mcp-server.mjs:509+`)
  enforces `type` (`integer` = `Number.isInteger`) and strings/objects, but
  does not enforce numeric `minimum`/`maximum`. The handler must explicitly
  validate `timeout_ms ∈ [0, 600000]` and `poll_interval_ms ∈ [10, 5000]`
  and return `INVALID_TOOL_ARGUMENTS` with path `arguments.timeout_ms` or
  `arguments.poll_interval_ms`. Defaults apply when fields are absent.
- `MCP_TOOLS` gains this tool; `toolHandlers` maps `wait_for_decision` to the
  handler; `initialize.instructions` appends guidance: use
  `wait_for_decision` to await local resolution after `send_decision_card`
  when running with local HITL / `agent-lark-bridge --local-hitl`, keep
  timeout short. Existing instruction substrings remain.

### 8.2 `src/mcp-wait.mjs` API and constants

Exports:
```
WAIT_FOR_DECISION_DEFAULT_TIMEOUT_MS = 30000
WAIT_FOR_DECISION_MAX_TIMEOUT_MS = 600000
WAIT_FOR_DECISION_DEFAULT_POLL_INTERVAL_MS = 500
WAIT_FOR_DECISION_MIN_POLL_INTERVAL_MS = 10
WAIT_FOR_DECISION_MAX_POLL_INTERVAL_MS = 5000
WAIT_TERMINAL_STATUSES = Object.freeze(['resolved','applied','failed','cancelled','invalidated','expired'])
waitForDecision({ requestId, storePath, timeoutMs = 30000, pollIntervalMs = 500, now = () => Date.now(), sleep = defaultSleep, signal, loadStatus })
```
- `loadStatus` optional test injection; default constructs/uses a read-only
  `HitlRequestStore({ filePath: storePath, now: () => new Date(now()) })` and
  calls `getStatus(requestId)` on each poll. Creating the store must not
  write; a missing path/file yields `{ found: false }`. To observe records
  written by another process, re-read on each poll (a fresh `getStatus` call;
  `HitlRequestStore` already reads revision files from disk per call).
- `defaultSleep(ms, signal)` resolves after `ms` (rejecting/early-resolving
  on abort).
- Algorithm:
  1. Compute `deadline = now() + timeoutMs` (`timeoutMs` integer >= 0).
  2. `const started = now()`.
  3. Loop:
     - read status; if `!found`: if `pollCount === 0` return NOT_FOUND
       immediately; else return TIMEOUT payload with found:false/latest null
       (a record disappearing is treated as latest unknown); (normative:
       NOT_FOUND only on first read).
     - Determine effective status: if `status` in `WAIT_TERMINAL_STATUSES` →
       terminal; else if `expires_at` parses to `<= now()` while status is
       `pending`/`processing` → terminal effective `expired` with `expired:
       true`; else active.
     - If terminal: return terminal payload with `timed_out: false`,
       `waited_ms: max(0, now() - started)`, `poll_count`.
     - If `now() >= deadline` (or timeoutMs === 0 after the first read):
       return timeout payload (`ok: true, timed_out: true, code: "TIMEOUT"`,
       `found: true`, latest status fields, `expired: false|computed`,
       `waited_ms`, `poll_count`).
     - `remaining = deadline - now()`; `waitMs = Math.min(pollIntervalMs,
       remaining)`; `await sleep(waitMs, signal)`; increment poll count and
       loop. (Polling read happens before each check; total wait bounded by
       deadline plus one event-loop turn.)
  4. Store read errors other than missing should not throw out of the tool:
     catch and return `{ ok: false, code: "STORE_ERROR", tool:
     "wait_for_decision", found: false, ... }` with sanitized message.
- Terminal payload fields:
  `ok:true, tool:"wait_for_decision", found:true, request_id, status,
  decision_resolved, resolution, execution, message_id, chat_id, created_at,
  expires_at, updated_at, timed_out:false, expired:boolean, waited_ms,
  poll_count`.
  For effective expiry without a stored `status:'expired'`, return
  `status:'expired'`, `expired:true`, and the record's `decision_resolved`/
  `resolution` from the read (null if unresolved).
- Timeout payload fields: same `found`/latest status fields plus
  `ok:true, timed_out:true, code:"TIMEOUT", tool:"wait_for_decision",
  request_id, waited_ms, poll_count, expired:false` (or true if it expired
  at the boundary, in which case terminal return already happened).
- NOT_FOUND payload: `{ ok:false, code:"NOT_FOUND", tool:
  "wait_for_decision", found:false, request_id, status:null,
  decision_resolved:false, resolution:null, execution:null, message_id:null,
  chat_id:null, created_at:null, expires_at:null, updated_at:null,
  timed_out:false, waited_ms, poll_count }`.
- Rows returned through MCP use existing `structuredContent` + JSON text
  convention; scrubbing applies via existing `sanitizeToolPayload`. No tool
  failure/timeout throws to JSON-RPC.
- Concurrency/cancellation: documented in ADR-CLH-009; internal `signal`
  aborts with a timeout-like structured payload (`code: "CANCELLED"`? Choose:
  abort returns `{ ok:false, code:"CANCELLED", timed_out:false, ... }` or is
  only used programmatically; normative: on abort return `ok:false,
  code:"CANCELLED"` with latest status fields; MCP path does not pass a
  signal). Stdio line loop remains sequential.

---

## 9. `agent-lark-bridge --local-hitl` (Slice B2)

### 9.1 Config and CLI

- `loadConfig` options add `localHitl` (boolean default false) and `cwd`.
  Resolution inside `loadConfig`:
  - env `AGENT_HITL_LOCAL_ONLY`: if non-empty trimmed, case-insensitive
    parse `true/1/yes/on` → true, `false/0/no/off` → false, anything else →
    throw `ConfigError('AGENT_HITL_LOCAL_ONLY must be a boolean (true/false).')`.
  - effective `localHitl = options.localHitl === true || envLocal` (CLI flag
    only enables; process env true enables; empty/unset false).
  - when `localHitl === true`: do not require `AGENT_WEBHOOK_URL`; parse
    `AGENT_WEBHOOK_URL` best-effort exactly like `requireWebhook:false`
    (valid http/https kept, invalid/empty ignored → `webhookUrl:''`,
    `webhookDisplay:''`).
  - when `localHitl === false`: unchanged `requireWebhook` behavior.
  - frozen config returns `localHitl: boolean` and `webhookUrl`/`webhookDisplay`
    as resolved; `describeConfig` includes `local_hitl`.
- `src/bridge-cli.mjs` parses `--local-hitl` (boolean flag), passes
  `localHitl: true` to `loadConfig({ env, envFile, requireWebhook: true,
  localHitl })` when set. Assigns `process.on('SIGINT'/'SIGTERM')` close
  behavior from existing bin.
- Missing-webhook error when `!localHitl` (and requireWebhook true) in
  `loadConfig`: message includes required variable name and hint:
  `Missing required environment variable: AGENT_WEBHOOK_URL. Set
  AGENT_WEBHOOK_URL, or run agent-lark-bridge --local-hitl (or set
  AGENT_HITL_LOCAL_ONLY=1) for a local-only card-callback loop.` Existing
  config tests match `/AGENT_WEBHOOK_URL/` (still true).

### 9.2 Callback handler local path (`src/hitl-callback.mjs`)

- `createCardActionHandler` params add `localHitl = false` (false default;
  `config.localHitl === true` also accepted when explicit param omitted).
- Synchronous fast-ACK path and all gates (`allowlist`, card-level
  `allowed_approvers`, protocol, revision/state, expiry, processing lease,
  dedupe, toast messages) are **unchanged**.
- `deliverInBackground({...})`:
  - if `localHitl === true`:
    1. skip `forwardToWebhook` (no call, no outbox enqueue);
    2. `const committed = hitlStore.commitResolved(request.request_id,
       resolution, { lease_id: leaseId })`;
    3. on `committed.ok`: patch resolved card via the existing
       `safePatch(messageId, renderResolvedDecisionCard(record.request,
       record.resolution), request.request_id, 'resolved')` path and record
       audit event as existing code does; log info
       `Resolved agent_hitl_v1 decision locally (local-hitl)` with
       `request_id`, `choice_id`, `message_id`, `chat_id` (no secrets).
       No webhook delivery field / no outbox enqueue.
    4. on refused commit: reuse the existing refusal block behavior
       (inspect `committed.record ?? hitlStore.get(...)`; patch terminal card
       for resolved/expired/invalidated/cancelled/failed as existing; log
       warning; no webhook).
    5. on thrown store error: log error sanitized; attempt
       `rollbackPending(request.request_id, { reason: 'local commit failed',
       lease_id: leaseId })` only if still processing, patch retry notice if
       rollback succeeded; never claim resolved.
  - else: existing code path byte-equivalent (forward webhook, rollback on
    failure, outbox enqueue on failure, commit after delivery, refusal
    handling).
- `handleCardAction.waitForIdle()` continues to await background tasks so
  tests and shutdown can synchronize.

### 9.3 Bridge wiring and inbound behavior (`src/bridge.mjs`)

- `startBridge({ config, logger, sdk, fetchImpl })`:
  - `const domain = resolveSdkDomain(sdk, config)`; pass to `sdk.Client` and
    `sdk.WSClient` (replaces both `sdk.Domain.Feishu`).
  - `const localHitl = config.localHitl === true`;
    `const inboundDisabled = localHitl && !config.webhookUrl`.
  - `createCardActionHandler({ ..., localHitl })`; pass the existing guarded
    `forwardToWebhook` wrapper — the local path ignores it.
  - `onReady` log text: `Feishu/Lark WebSocket connected (${host})` where host
    is `open.feishu.cn` for `feishu`, `open.larksuite.com` for `lark`.
  - Startup log adds `feishu_domain: config.feishuDomain ?? 'feishu'` and
    `local_hitl: localHitl` (existing fields unchanged; see default-output
    note below).
  - **Inbound disable guard when `inboundDisabled` is true** (the durable
    inbox must never dispatch/retry/sweep without a webhook):
    - `createIncomingHandler`: after existing access/dedupe/validation gates,
      do not call webhook and do not enqueue inbox dispatch retries; log one
      sanitized warning (`Inbound message forwarding skipped:
      AGENT_WEBHOOK_URL is not configured in local-hitl mode`) and return a
      skipped result (dispatcher-safe, no throw, no retry).
    - `dispatchChat`/`notify`: return immediately as no-ops (no claim, no
      forwardWebhook, no release/dead-letter) when `inboundDisabled`.
    - `startBridge`: do not create/run tick or sweep intervals, do not call
      `runSweep()` at startup or from `onReconnected`, and never pass an
      empty `webhookUrl` to `forwardWebhook`. Pre-existing durable inbox
      files/rows — including pending/in-flight rows, attempt counters,
      dead-letter state, and sweep cursors — remain byte-untouched on disk.
    - `runInboundSweep`: if `inboundDisabled` (explicit option or derived
      from `config`), return `{ chats: 0 }` immediately without calling
      `handler` or `client.im.message.list`, and without writing sweep
      cursors.
    - If `config.inboundInboxDir` is configured while `inboundDisabled`,
      log one sanitized startup warning that inbound inbox delivery is
      disabled until `AGENT_WEBHOOK_URL` is configured.
  - When `inboundDisabled` is false (default mode, or `localHitl` with a
    valid webhook URL), existing timers, `dispatchChat`, and
    `runInboundSweep` behavior is unchanged.
- With `localHitl` and a configured valid webhook URL: card clicks still
  commit locally (local opts in for card actions); inbound messages forward
  to the webhook as usual and timers/sweeps run unchanged.
- Default-mode output delta: compared with `v0.9.1`, default bridge
  behavior/ordering/retry/rollback/outbox/forwarding/timers are unchanged;
  only the additive sanitized startup log fields (`local_hitl: false`,
  `feishu_domain: 'feishu'`) and the non-local missing-webhook error hint
  differ. Connected-log text and requests are identical.

### 9.4 Local loop contract (zero webhook)

1. Shared `AGENT_HITL_STORE` (same resolution in MCP and bridge).
2. Agent calls MCP `send_decision_card` (live; `chat_id` explicit or env
   default) → card persisted `pending` in store with `request_id`.
3. User clicks card in Feishu → `card.action.trigger` over WebSocket →
   bridge passes gates → fast ACK → background local `commitResolved` →
   record status `resolved` with `resolution`; card patched resolved.
4. Agent calls MCP `wait_for_decision({ request_id, timeout_ms })` → polls
   shared store → returns terminal payload including
   `resolution.choice_id`/`decision_resolved: true`, `timed_out: false`.
5. No `AGENT_WEBHOOK_URL` needed anywhere; no network call in
   `wait_for_decision`; no new store format/version (record schema
   unchanged).

---

## 10. `FEISHU_DOMAIN` (Slice B2)

- `src/config.mjs`: `const rawDomain = getAny(['FEISHU_DOMAIN']).trim().toLowerCase()`;
  `const feishuDomain = rawDomain === '' ? 'feishu' : rawDomain;` if not in
  `['feishu','lark']` throw `ConfigError('FEISHU_DOMAIN must be one of:
  feishu, lark.')`. Add `feishuDomain` to frozen config.
- `src/sdk.mjs`: export `resolveSdkDomain(sdk, config)`:
  ```js
  export function resolveSdkDomain(sdk, config) {
    if (config?.feishuDomain === 'lark') {
      if (!sdk?.Domain || sdk.Domain.Lark === undefined) {
        throw new Error('SDK Domain.Lark is unavailable');
      }
      return sdk.Domain.Lark;
    }
    return sdk?.Domain?.Feishu;
  }
  ```
  `createFeishuClient(sdk, config)` uses
  `domain: resolveSdkDomain(sdk, config)`.
- `src/bridge.mjs`: use `resolveSdkDomain(sdk, config)` for both SDK
  constructors; connected host label mapping `{ feishu: 'open.feishu.cn',
  lark: 'open.larksuite.com' }`.
- `src/decision-send.mjs` outbox card-patch partial client config: include
  `feishuDomain: config?.feishuDomain ?? 'feishu'` wherever a partial
  `{ appId, appSecret, logLevel: 'none' }` is passed to
  `createFeishuClient`.
- Tests: fake SDKs without `Domain.Lark` keep working when `feishuDomain` is
  unset/`'feishu'` (code must not access `.Lark`); explicit `'lark'` with a
  fake SDK providing `Domain.Lark` passes that value to `Client` and
  `WSClient`; invalid env value throws `ConfigError` before any client
  construction; `createFeishuClient` passes mapped enum. Default/unset keeps
  the Feishu enum, identical requests, and identical connected-log text;
  only additive startup fields (`feishu_domain`, `local_hitl`) differ.

---

## 11. MCP tool surface and instructions changes

- **B1**: tool count stays 10. `MCP_TOOLS` unchanged except nothing — no new
  tool. Store path/chat-id runtime changes only. `agent-lark-mcp --help`
  prints the ten tool names dynamically.
- **B2**: add `wait_for_decision` to `MCP_TOOLS` (append at end or any order;
  tests sort names), add handler, update `initialize.instructions` to mention
  `wait_for_decision` and local loop while retaining all existing asserted
  substrings (`mark_decision_applied`, `mark_decision_failed`,
  `get_decision_status`, `/not execution success/i`).
- Test updates required in B2 (closed scope):
  - `test/mcp-server.test.mjs:72-125` sorted tool names list gains
    `wait_for_decision`; `:492` tools length 10→11; `:565/572` title/count;
    `:1096-1118` `others.length` 9→10 (and title "other 8 schemas" wording
    if desired; behavior: all non-send tools remain strict w/o
    `allowed_approvers`); `:1551` count 10→11.
  - `test/mcp-external-template.test.mjs:617` count 10→11 and `:619-632`
    sorted names list gains `wait_for_decision`.
  - No other existing test asserts the tool count (verified by grep of
    `tools.length` / exact name arrays).
- `MCP_SERVER_VERSION` stays `'0.9.1'` (test-locked).

---

## 12. Documentation, skill, and guard change matrix

| File | B1 edits | B2 edits |
| --- | --- | --- |
| `README.md` | Add `agent-lark-ui` to capability/CLI reference (seven bins); document unified env order incl. cwd `.env` and bridge/mcp `--env-file`; document `AGENT_HITL_STORE` unified resolution; document `FEISHU_CHAT_ID`/`LARK_CHAT_ID` default + explicit override; update `## Configuration` table additively (keep the exact AGENT_LARK_DEFAULT_TITLE config row and `通知`); update `## Current limitations (v0.9.1)` truthfully while keeping all 9 tokens (`not yet published on the npm registry`, `v1.0.0`, `agent-lark-bridge`, `AGENT_WEBHOOK_URL`, `wait_for_decision`, `FEISHU_CHAT_ID`, `--chat-id`, `FEISHU_DOMAIN`, `open.feishu.cn`); keep `NUL/C0/DEL`, all 20 external-template tokens, `AGENT_ENV_FILE`+`--env-file`; update MCP tools count text only in B2 to eleven | Add `wait_for_decision` MCP tool + local loop + `FEISHU_DOMAIN`; update "ten tools" → "eleven tools"; update limitations notes (default bridge still needs webhook; `--local-hitl` + wait closes loop without it; `FEISHU_DOMAIN` default feishu/open.feishu.cn, `lark` international) keeping tokens/headings/config row |
| `docs/QUICKSTART.md` | Update env creation/discovery text (cwd `.env` now read after env vars; `agent-lark-ui init/doctor` optional); remove "cwd not read"; keep all 9 headings in exact order; keep QUICKSTART tokens (`chmod 600`, scopes, permission files, `AGENT_ENV_FILE`, `--env-file`, `--dry-run`, `--chat-id`, `AGENT_WEBHOOK_URL`, `ALLOWED_USER_IDS`, `AGENT_LARK_INBOUND_INBOX_DIR`, tag tarball URL) and limitations 9 tokens; update troubleshooting "cwd ignored" line and bridge exit hint | Add `--local-hitl` local loop + `wait_for_decision` + `FEISHU_DOMAIN` notes; update limitations truthfully keeping tokens/headings; update troubleshooting (mcp parses `--version/--help/--env-file`; old "does not parse argv" line removed) |
| `docs/INTEGRATIONS.md` | Remove "does not parse argv" claim; document `--version/--help/--env-file` on `agent-lark-mcp`; document `agent-lark-ui setup --client ...` alternative and `--env-file` support; keep required tokens (codex/claude/cursor commands, config paths, tarball URL, `AGENT_ENV_FILE`, `agent-lark-mcp`, `agent-lark-bridge`, `SKILL.md`, `systemd`, etc.) | Add `wait_for_decision` to tool list ("eleven tools"), local-hitl zero-webhook loop section, `FEISHU_DOMAIN` note; keep required tokens |
| `docs/AGENT-ONBOARDING.md` | Update env-file wording (cwd `.env` now part of order; bridge/mcp accept `--env-file`); update `FEISHU_CHAT_ID` statement (now optional default fallback; explicit `--chat-id` still recommended/always wins); keep required tokens/phrases and exact test-locked heredoc/live command lines; no "message id" text | Document `wait_for_decision` and `--local-hitl` + `FEISHU_DOMAIN` availability; update limitations lists truthfully; keep all test-locked patterns/tokens (`FEISHU_CHAT_ID`, `FEISHU_DOMAIN`, `--dry-run`, `dry_run`, `never echo`, `explicit confirmation`, `not yet published on the npm registry`, `v1.0.0`, etc.) |
| `docs/protocol.md` | Optional small note only if needed; otherwise unchanged in B1 | Additive section(s): `wait_for_decision` local wait semantics/terminal statuses/timeout cap; local-hitl commit mode (same gates, no webhook, direct `commitResolved`); `FEISHU_DOMAIN` note; preserve all `test/security-external-template.test.mjs` tokens incl. `runMcpStdio`, `ExternalTemplateLoadError`, `allow_input: false`, `MISSING_REQUIRED_EVIDENCE`, `DecisionRequest`, `blocks`, `Card 2.0`, `--template-file`, `--templates-dir`, `AGENT_LARK_TEMPLATES_DIR`, `parseStrictJson`, `TEMPLATE_NAME_CONFLICT`, `TEMPLATE_PATH_UNSAFE`, `INVALID_EXTERNAL_TEMPLATE`, `O_NOFOLLOW`, `O_NONBLOCK` |
| `skills/agent-lark-ui/SKILL.md` | Unchanged | Update "Tools (10)" → "Tools (11)" adding `wait_for_decision`; add one concise line/mention for `--local-hitl` local loop and `FEISHU_DOMAIN`; stay 35–50 lines, keep all `test/skill-drift.test.mjs` required tokens and references untouched |
| `scripts/user-docs-onboarding-guard.mjs` / guard tests | Unchanged | Unchanged (strategy: satisfy existing guard tokens truthfully; only if impossible, follow contract revision procedure) |
| `.env.example` | Optional additive comment for `FEISHU_CHAT_ID`/`LARK_CHAT_ID` (`FEISHU_CHAT_ID` optional default; explicit `--chat-id` wins) and env resolution note; keep required keys/placeholders | Add optional `FEISHU_DOMAIN=feishu` comment (`feishu` default / `lark` international) and `AGENT_HITL_LOCAL_ONLY` comment; keep required keys/placeholders, no real secrets |

Docs guard invariants to re-verify after each slice:
- `node scripts/user-docs-onboarding-guard.mjs` exit 0, 0 findings
  (rules R1–R7 including `R2_LIMITATIONS_MISSING`, `R2_HEADING_ORDER`,
  `R3_ENV_FLAG`, `R6_VERSION_DRIFT`, `R7_NPM_SCRIPT`).
- `test/user-docs-onboarding-guard.test.mjs` all fixtures + real-repo tests
  pass; real AGENT-ONBOARDING pattern checks at `:1374-1390` hold (no
  `message id`, has `request id`, dry-run heredoc, exact live line, no bare
  `agent-lark-send --dry-run`, no `node bin/` added, no clone-relative
  `examples/` added, no unannotated registry install).
- `test/security-external-template.test.mjs` passes unchanged:
  README/SKILL/protocol token lists, SKILL lines 35–50, `NUL/C0/DEL` yes /
  `NUL/C0/C1` no, package version/deps/lock, `MCP_SERVER_VERSION`, mcp bin
  regex and forbidden strings.
- Version tokens: docs only mention `v0.9.1` and `v1.0.0` (R6); do not add
  other version tags.

---

## 13. Existing-test compatibility matrix

| Lock | File/lines | B1 action | B2 action |
| --- | --- | --- | --- |
| Env-file resolution priority/legacy vars | `test/config.test.mjs:74-103` | Keep legacy vars present; new order passes existing cases (their fixture dirs have no `.env`; explicit/injected `packageRoot` fallback still returned when `AGENT_ENV_FILE` missing path — ensure `cwd` has no `.env` or test env clean; new tests inject `cwd`) | Keep |
| Config redaction/describeConfig | `test/config.test.mjs:386-400` | Additive fields only; no secret leakage | Add `feishu_domain`/`local_hitl` safe fields |
| `requireWebhook:false` behavior | `test/config.test.mjs` "requireWebhook=false..." | Unchanged | Local-hitl uses same best-effort parsing |
| MCP bin wiring regex & no template args | `test/security-external-template.test.mjs:513-518` | Preserve exact literal substring and absence of `templateFile`/`templatesDir`; no new imports referencing those tokens | Keep |
| Package/README/SKILL/protocol token locks | `test/security-external-template.test.mjs:530-600` | Preserve tokens; SKILL untouched | Update SKILL tool count/mentions staying 35–50 lines/tokens; preserve README/protocol tokens |
| Root API exports uniqueness | `test/security-external-template.test.mjs:450-460`, `:594` | Additive exports allowed; keep existing names/`MCP_SERVER_VERSION === '0.9.1'` | Additive only |
| MCP tool count 10 & exact names | `test/mcp-server.test.mjs:72-125,492,565-572,1096-1118,1551`; `test/mcp-external-template.test.mjs:605-632` | Must remain 10 (no new tool in B1) | Update to 11 and add `wait_for_decision`; keep external-template parity |
| `send_decision_card` schema properties sorted list | `test/mcp-server.test.mjs:1530-1550` | Do not change property set; runtime chat default only | Keep |
| MCP instructions substrings | `test/mcp-server.test.mjs:605-609` | Unchanged | Append wait guidance; keep substrings |
| Bridge default wiring fake SDK `Domain:{Feishu:0}`, domain 0 | `test/bridge.test.mjs:445-503` | Unchanged | `resolveSdkDomain` must not access `sdk.Domain.Lark` unless `feishuDomain==='lark'`; default returns Feishu=0 |
| Bridge callback/webhook behavior | existing `test/bridge*.test.mjs`, `test/hitl-callback*.test.mjs`, `test/slice*.test.mjs` | Unchanged | `localHitl` default false preserves callback/ordering/retry/rollback/outbox/timers path; only additive sanitized startup log fields (`local_hitl`, `feishu_domain`) and the non-local missing-webhook error hint differ; new local tests only |
| Decision-send parser direct-call errors (`--chat-id` required) | `test/decision-send.test.mjs` / `test/cli-template.test.mjs` | Parser default option preserves error when no `defaultChatId`; `main` fallback only when env default set | Keep |
| Reply/table/image parser direct-call errors | `test/reply.test.mjs:83-93`, `test/table-send.test.mjs:196-212`, `test/image-send.test.mjs:117-155` | Optional parser `{ defaultChatId }` param; single-arg calls unchanged | Keep |
| Docs guard fixtures/real tree | `test/user-docs-onboarding-guard.test.mjs` | No test/guard edits; docs preserve tokens/headings/limitations/AGENT-ONBOARDING patterns | Same |
| Skill drift length/tokens/references | `test/skill-drift.test.mjs` | SKILL untouched | Keep 35–50 lines + all required tokens; references unchanged |
| Reply card consistency README config row | `test/reply-card-consistency.test.mjs:1045-1058` | Preserve exact `AGENT_LARK_DEFAULT_TITLE` config-table row + `通知` in `## Configuration` section | Keep |
| `.env.example` packaging | guard R5 + tests | Additive edits only; still listed in `files` | Additive only |
| package version `0.9.1` & single dependency | `test/security-external-template.test.mjs:380-520`, `test/user-docs-onboarding-guard.test.mjs:1225-1240` | Only `bin` addition in `package.json`; no version/deps/scripts/files/lock change | No package metadata edits |
| `bin/agent-lark-mcp` real stdio with empty env | `test/mcp-server.test.mjs:461-493` | Zero-arg path unchanged; tool count still 10 | Tool count 11 in test |

---

## 14. Test plan (TDD)

### 14.1 B1 new tests (must fail before implementation)

`test/cli-unified.test.mjs`:
- `agent-lark-ui --version`/`-v` and each bin (`send`, `reply`, `bridge`,
  `image`, `table`, `mcp`, `ui`) prints exact `package.json#version` (read at
  runtime; test can temporarily stub/read current `0.9.1`), exit 0, works
  with empty env and no `.env`; mixing `--version` with other args exits 2
  for bins with parsers; `agent-lark-mcp --help` lists current tool names and
  exits 0 without hanging; `agent-lark-ui help`, no-arg help, unknown command
  exit 2; dispatch of `send --help`/`reply --help` to existing usage; global
  `--env-file` forwarding and duplicate rejection; bin file modes/executable
  and package.json `bin['agent-lark-ui'] === 'bin/agent-lark-ui.mjs'`.
- `bin/agent-lark-mcp.mjs` source-level assertions mirror security test
  (substring present, forbidden tokens absent) as a guard for refactors.

`test/cli-config-precedence.test.mjs`:
- `resolveEnvFilePath` exact order with temp dirs: explicit > AGENT_ENV_FILE >
  FEISHU_ENV_FILE > FEISHU_BRIDGE_ENV_FILE > cwd/.env > package/.env; missing
  env paths skipped; missing explicit throws; `cwd` injection; process env
  overrides file; legacy aliases still work.
- Bridge/mcp CLI accept `--env-file` (spawn or injectable invocation: bridge
  test can use `runBridgeCli` with fake loader/startBridge injection or
  fixture env file and assert config/env path resolved; MCP
  `handleMcpCli --env-file` passes `envFile` into `runMcpStdio` via injected
  function).
- `resolveHitlStorePath` precedence explicit > `AGENT_HITL_STORE` >
  `FEISHU_HITL_STORE` > default; relative paths resolved; process env wins
  over env file; no files created. `decision-send.main` with `--status`
  reads store from `AGENT_HITL_STORE` in env file without credentials;
  explicit `--store` wins; MCP `createMcpServer` with
  `env: { AGENT_HITL_STORE: <path> }` (and env file) makes
  `get_decision_status`/send/lifecycle/metrics use that store (seed fixtures
  and assert found); programmatic `storePath` still wins; tool `store_path`
  wins.
- Default chat-id: parse-time option behavior + `main` integration for
  send/reply/table/image (explicit wins; env file value used; `LARK_CHAT_ID`
  fallback; invalid default fails closed without echoing; `--message-id`
  suppresses default; **dry-run never applies the fallback for any of the
  four CLIs even when a default is configured** — send/reply/table dry-run
  without explicit target keeps unchanged preview/`target: null`, image
  dry-run without explicit target keeps its existing required-target error,
  and explicit dry-run targets stay explicit; live send/reply/table/image
  without target use the default; missing no-default error text preserved);
  MCP `send_decision_card` live with `FEISHU_CHAT_ID` from env/env file uses
  it (inject fake client and assert `receive_id`/target chat) and explicit
  `chat_id` overrides; invalid/missing gives `INVALID_TOOL_ARGUMENTS` path
  `arguments.chat_id`; dry-run without `chat_id` unchanged.

`test/cli-onboarding.test.mjs`:
- `doctor`: JSON shape/order/exit 0 when all present (temp env file + fake
  executable/writable dir); missing credentials → fail exit 1; malformed
  explicit `--env-file` → exit 2; chat default invalid → fail; store parent
  unwritable (chmod read-only temp dir; skip if root) → fail and no files
  created; secret sentinel never appears in human/JSON outputs; `--live` with
  fake client success/failure and skip when creds missing; token never
  printed; no filesystem mutation/snapshot check.
- `init`: flag-driven non-TTY creates target file mode `0600` (stat
  `mode & 0o777 === 0o600`), parent dir newly created `0700`, exact key
  content; optional keys omitted when absent; secret sentinel absent from
  stdout/stderr/JSON; existing file without `--force` exit 1
  `ENV_FILE_EXISTS` zero writes; `--force` replaces atomically; non-TTY
  missing app id/secret exit 2 zero writes/no dirs; invalid values exit 2
  zero writes; `--dry-run` writes nothing; TTY prompt path via injected
  prompt function (secret prompt no-echo) creates file; default path uses
  injected HOME/XDG_CONFIG_HOME.

`test/cli-setup.test.mjs`:
- Codex: missing config → creates TOML with exact block; second run →
  `already_configured` no change; existing unrelated tables/comments
  byte-preserved; differing canonical block → `MCP_SERVER_EXISTS` exit 1
  zero writes; `--force` replaces only the canonical block; backup `.bak`
  created once and not overwritten; **sibling preservation**: an existing
  multi-server config with `[mcp_servers.other]`, `[mcp_servers."other"]`,
  `[[mcp_servers.other]]`, or dotted `mcp_servers.other.command = ...`
  preserves those sibling tables/keys byte-for-byte and appends the canonical
  `[mcp_servers.agent-lark-ui]` block (exit 0; second run `already_configured`;
  same behavior under `--dry-run` preview and `--force` without editing the
  sibling); non-canonical container/target key-path variants
  (`[mcp_servers."agent-lark-ui"]`, `[ mcp_servers . 'agent-lark-ui' ]`,
  `[[mcp_servers.agent-lark-ui]]`, dotted `mcp_servers.agent-lark-ui = ...`
  / `agent-lark-ui = ...` under `[mcp_servers]`, inline
  `mcp_servers = { agent-lark-ui = ... }`, root `mcp_servers` inline/dotted,
  exact `[mcp_servers]` container header) fail closed `MCP_SERVER_EXISTS`
  exit 1 zero writes even with `--force`; malformed header/key syntax →
  `INVALID_CLIENT_CONFIG` exit 1 zero writes;
  valid `--dry-run` zero writes/dirs prints snippet exit 0; `--dry-run` on
  conflict/invalid exits 1 zero writes; `--dry-run --force` previews;
  env path resolution precedence/error; no secret sentinel in
  config/output.
- Claude/Cursor: creates/merges `.mcp.json` / cursor `mcp.json` preserving
  unrelated keys/servers; idempotent second run; differing entry conflict;
  `--force`; invalid JSON fail closed zero writes; `--out` override; new
  file mode `0600`; backup; valid dry-run zero writes; dry-run on
  conflict/invalid JSON exits 1 zero writes.
- `--install-skill`: copies `SKILL.md` + `references/*.json` to default/
  overridden skill dir; preserves unrelated files in destination; dry-run
  lists and writes nothing; source refs remain byte-equal to package; error
  when source missing/invalid.
- `--json` shapes and exit codes; `--help`.

### 14.2 B2 new tests

`test/feishu-domain.test.mjs`:
- Config default `'feishu'`, `'lark'` accepted (case-insensitive/trim),
  invalid non-empty throws `ConfigError`; process env overrides file;
  describeConfig safe field; `resolveSdkDomain` Feishu/Lark mapping and
  missing `Domain.Lark` only errors when lark; `createFeishuClient` passes
  mapped enum; bridge fake SDK with `Domain: { Feishu: 0, Lark: 1 }`:
  default/unset → both Client and WSClient domain 0 and log contains
  `open.feishu.cn`; lark → both domain 1 and log contains
  `open.larksuite.com`; existing default bridge test unchanged.

`test/mcp-wait-for-decision.test.mjs`:
- Schema validation: required `request_id`, rejects unknown props/non-int,
  range validation paths `arguments.timeout_ms`/`arguments.poll_interval_ms`;
  defaults applied when omitted.
- Pure `waitForDecision` with fake `now`/`sleep`/injected `loadStatus`:
  immediate terminal (`resolved`, `applied`, `failed`, `cancelled`,
  `invalidated`, `expired`) returns payload with `timed_out:false`,
  `resolution`/`execution`; resolves on later poll (pending → resolved) with
  expected poll count/waited_ms; timeout returns `ok:true, timed_out:true,
  code:"TIMEOUT"`, latest status, elapsed bounded by timeout; `timeout_ms:0`
  immediate single read; NOT_FOUND immediate for unknown id; expiry via
  `expires_at` returns effective `expired`; missing store path yields
  NOT_FOUND/timeout without creating files; no network/credentials (run with
  empty env, no SDK; assert zero fs changes); poll interval min/default
  respected; abort signal returns CANCELLED (programmatic).
- Cross-process/store visibility: real `HitlRequestStore` in temp dir; write
  a pending request then resolve it from another store instance while
  `waitForDecision` polls with real/fake short sleeps → returns resolved;
  `AGENT_HITL_STORE` env resolution used by MCP tool (`createMcpServer` with
  env store path; `wait_for_decision` without `store_path` finds seeded
  record; explicit `store_path` overrides).
- MCP integration: `tools/list` has 11 tools including
  `wait_for_decision`; `tools/call` terminal/timeout/not-found payload shapes,
  isError false for timeout (structured `ok:true`), invalid args isError
  true with `INVALID_TOOL_ARGUMENTS`; initialize instructions mention
  `wait_for_decision`.

`test/bridge-local-hitl.test.mjs`:
- Config: `AGENT_HITL_LOCAL_ONLY` true/false vocabulary/invalid fail closed;
  localHitl true allows missing webhook; absent webhook without localHitl
  throws message matching `/AGENT_WEBHOOK_URL/` + `--local-hitl` hint;
  webhook still parsed when valid in local mode; `describeConfig.local_hitl`.
- CLI: `runBridgeCli(['--local-hitl', '--env-file', ...])` passes
  `localHitl:true` and envFile to injected loader; `--help` mentions flags;
  unknown flag exit 2.
- Callback local path (real `createCardActionHandler` with seeded store,
  fake patch, fake forward spy): accepted click with `localHitl:true` and
  fake `forwardToWebhook` that would throw → still commits `resolved`,
  patches card, `forwardToWebhook` never called, no outbox enqueue; every
  gate still rejects/denies (non-allowlisted operator, unsupported protocol,
  card-level `allowed_approvers`, stale revision, already terminal, dedupe
  duplicate click, expired) with zero local commits/patches; commit refused
  race patches terminal card appropriately; store error rolls back pending
  and patches retry notice; webhook mode (`localHitl:false`) unchanged calls
  forward then commit.
- Bridge wiring: fake SDK Client/WSClient + localHitl config without
  webhook starts, registers handlers, card callback goes through local path
  (integration or direct handler call with store seeded); inbound message in
  local mode without webhook does not call fetch/throw, logs warning, no
  inbox enqueue; **seeded durable inbox regression**: pre-populate inbox with
  pending/in-flight rows, attempt counters and sweep cursor, instrument
  `setInterval`/timers, `client.im.message.list`, `forwardWebhook`, and inbox
  methods; assert no tick/sweep timers are scheduled, `runSweep` is a no-op
  and calls no `im.message.list`, `dispatchChat`/`notify` do not claim or
  forward to an empty URL, rows/cursors/attempts/dead-letter state and files
  are unchanged, and startup warning is logged; with valid webhook +
  localHitl card still commits locally, inbound forwards and timers/sweep
  work as before; default mode preserves callback/ordering/retry/rollback/
  outbox/timers except additive startup log fields.

`test/local-hitl-loop.test.mjs`:
- End-to-end zero-webhook loop: temp store + env `AGENT_HITL_STORE`; temp
  env file or process env credentials; create MCP server (fake client for
  send_decision_card live send: stub `im.message.create` returns message_id;
  request registered pending in store), simulate card button click payload
  through `createCardActionHandler` with `localHitl:true` and rejecting
  webhook spy (or through bridge fake WS handler), call
  `wait_for_decision` with short timeout/poll (injected or real 10ms) after
  click starts → returns terminal resolved with `resolution.choice_id` and
  `decision_resolved: true`; forward spy count 0; no webhook env set;
  patched card called once; assert status in store terminal and no pending
  lease left.

### 14.3 TDD cadence

Each `S1-T*` / `S2-T*` in `03-tasks.md` names its test file/cases first, then
implementation, then the slice's relevant gates. No task adds a test for a
behavior it does not implement, and no existing test is edited except the B2
tool-count updates listed in §13/§14.

---

## 15. Security and secret-hygiene requirements

- Secrets (`LARK_APP_SECRET`, `FEISHU_APP_SECRET`, `tenant_access_token`,
  webhook URLs/tokens) never appear in stdout, stderr, JSON responses, error
  messages, logs, generated client configs, or persisted diagnostics.
- New commands reuse existing scrubbing utilities (`scrubSecrets`,
  `scrubConfiguredSecrets`, `sanitizeTemplateDiagnostic`,
  `sanitizeDeepValue`) where applicable, and apply their own
  control-character rejection for values written into env files/client
  configs.
- `init` creates files with mode `0600` before writing content; directories
  newly created `0700`.
- `setup` never writes secrets; only an env-file path string goes into client
  config `env`; it backs up before modifying; atomic replace; merges only the
  `agent-lark-ui` entry and preserves all unrelated config.
- `doctor` never writes, never creates directories, never prints credential
  values or full URLs; `--live` never prints tokens.
- `wait_for_decision` performs pure local reads with no network/credentials
  and no writes; `store_path` is validated by string bounds only (filesystem
  paths intentionally configurable, same as existing tools).
- Local-hitl keeps every callback security gate unchanged; it only replaces
  the post-gate delivery dependency and never skips allowlist/approver/
  protocol/revision/ledger/dedupe checks.
- Forbidden repository markers, personal home-directory prefixes, real chat/
  user IDs and real secrets never appear in the capsule, docs, configs, or
  tests; `npm run check:leaks` must report 0 findings in every phase/slice.
- No dependency additions, no external binary execution by new commands, and
  no writes outside the user-specified target config/env/skill paths.

---

## 16. Verification alignment

Every slice must pass:
1. `git diff --name-only <base>...HEAD` stays within that slice's closed
   Allowed Write Scope (`04-contract.md` §5).
2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` — 0 failures; Phase 0
   baseline `1341/1341`; each implementation slice reports its new total
   (existing + new tests).
3. `npm run check:docs-onboarding` exit 0.
4. `npm run check:leaks` 0 findings.
5. `npm pack --dry-run --json` — version `0.9.1`, 0 `specs/` entries,
   `.env.example` included.
6. `04-contract.md` SHA-256 matches `05-evidence.md` §6 (Phase 0 and frozen
   contracts; evidence-only edits recorded).
7. Registry SHA-256 unchanged from baseline
   `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.
8. No forbidden vocabulary or leak markers (neutral vocabulary scan and
   `check:leaks`).
