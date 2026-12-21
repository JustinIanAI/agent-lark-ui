# 02 — Design

This document is the implementation blueprint for the later Wave 4 release
gate (not this Phase 0 PR). It is grounded in `origin/main` at `2453be2`
(`v0.9.2`). Wave 4 adds release gates, version bump `0.9.2` → `1.0.0`, user
documentation updates, and release artifacts; it adds **zero runtime
features** beyond the version string.

## 1. Artifact map and ordering

### 1.1 Phase 0 artifacts (this PR; closed list)

- `specs/features/wave4-v1-release-gate-and-npm-publish/00-context.md`
- `specs/features/wave4-v1-release-gate-and-npm-publish/01-decisions.md`
- `specs/features/wave4-v1-release-gate-and-npm-publish/02-design.md`
- `specs/features/wave4-v1-release-gate-and-npm-publish/03-tasks.md`
- `specs/features/wave4-v1-release-gate-and-npm-publish/04-contract.md`
- `specs/features/wave4-v1-release-gate-and-npm-publish/05-evidence.md`

### 1.2 Phase 1 artifacts (future; closed list in `04-contract.md` §7)

Order and dependency:

1. **W4-T1 — Gate foundation and shared libraries**
   - `scripts/release-gate/lib/sandbox.mjs`
   - `scripts/release-gate/lib/exec.mjs`
   - `scripts/release-gate/lib/report.mjs`
   - `scripts/release-gate/lib/network-block.cjs`
   - `scripts/release-gate/lib/host-snapshot.mjs`
   - `scripts/release-gate/lib/host-guard.cjs`
   - `scripts/release-gate/lib/mcp-client.mjs`
   - `scripts/release-gate/lib/tarball.mjs`
   - `scripts/release-gate/run-gate.mjs` (skeleton + `--help`)
   - `test/release-gate-lib.test.mjs`
2. **W4-T2 — C1 guard**
   - `scripts/tarball-hygiene-guard.mjs`
   - `test/tarball-hygiene-guard.test.mjs`
   - `package.json` script `check:tarball`
3. **W4-T3 — C2 guard + release-prep version bump**
   - `scripts/version-consistency-guard.mjs`
   - `test/version-consistency-guard.test.mjs`
   - `package.json` (`version: "1.0.0"`, script `check:version`)
   - `package-lock.json` (`version`, `packages[""].version` → `1.0.0`)
   - `src/mcp-server.mjs` (`MCP_SERVER_VERSION = '1.0.0'` only)
   - `CHANGELOG.md` (`## [1.0.0] - <date>` Why → What section)
   - `docs/releases/v1.0.0.md` (created; full content completed in W4-T11)
   - version-literal test updates: `test/cli-unified.test.mjs`,
     `test/mcp-inbound-inbox.test.mjs`,
     `test/cli-config-precedence.test.mjs`,
     `test/user-docs-onboarding-guard.test.mjs`,
     `test/cli-setup.test.mjs`, `test/cli-onboarding.test.mjs`,
     `test/security-external-template.test.mjs`
4. **W4-T4 — C3 docs + guards**
   - `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
     `docs/AGENT-ONBOARDING.md`
   - `scripts/user-docs-onboarding-guard.mjs`
   - `scripts/docs-link-guard.mjs`, `test/docs-link-guard.test.mjs`
   - `package.json` script `check:links`
   - `test/user-docs-onboarding-guard.test.mjs` (published-era fixtures)
5. **W4-T5 — C4**
   - `scripts/release-gate/checks/c4-tarball-install.mjs`
6. **W4-T6 — C5**
   - `scripts/release-gate/checks/c5-offline-smoke.mjs`
7. **W4-T7 — C6**
   - `scripts/release-gate/checks/c6-cli-onboarding.mjs`
8. **W4-T8 — C7**
   - `scripts/release-gate/checks/c7-mcp-stdio.mjs`
9. **W4-T9 — C8**
   - `scripts/release-gate/checks/c8-codex-cli.mjs`
10. **W4-T10 — C9 evidence + C10**
    - `scripts/release-gate/checks/c9-evidence.mjs`
    - `scripts/release-gate/checks/c10-host-pollution.mjs`
    - `scripts/release-gate/run-gate.mjs` (stage wiring)
11. **W4-T11 — Release docs**
    - `docs/release-process.md`
    - `docs/releases/v1.0.0.md` (automated evidence complete; C9 pending)
    - `CHANGELOG.md` (final Why → What)
    - `scripts/release-gate/checks/release-docs.mjs`
12. **W4-T12 — Verification only** (no file changes unless fixing a gate
    bug inside the closed scope)

Not in Phase 1: `src/*` other than `src/mcp-server.mjs` constant;
`bin/*`; `skills/*`; `examples/*`; `.env.example`; `scripts/check-leaks.mjs`;
`scripts/user-docs-onboarding-guard.mjs` rule IDs; historical docs/releases.

## 2. Shared release-gate library

All modules are ESM `.mjs` except the two preload files, which must be
CommonJS `.cjs` for `NODE_OPTIONS=--require`. They import only Node
builtins (`node:fs`, `node:path`, `node:os`, `node:url`, `node:process`,
`node:child_process`, `node:crypto`, `node:net`, `node:tls`, `node:http`,
`node:https`, `node:dns`).

### 2.1 `sandbox.mjs`

- `createSandbox({ prefix, keep })` → `{ root, home, xdgConfigHome, codexHome, npmCache, userConfig, tmp, cleanup() }`.
  `root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-'))`;
  subdirectories `home`, `home/.config`, `codex-home`, `npm-cache`,
  `project`, `tmp`, `logs`; directory modes `0700` for home-like dirs.
- `sandboxEnv(sandbox, extra)` → a **fresh** env object built from the
  allowlist (`PATH`, `LANG`, `LC_ALL`, `TZ`, `SHELL`, `TERM`,
  `SystemRoot` if present), plus:
  `HOME=sandbox.home`, `XDG_CONFIG_HOME=sandbox.xdgConfigHome`,
  `CODEX_HOME=sandbox.codexHome`, `TMPDIR=sandbox.tmp`,
  `npm_config_cache=sandbox.npmCache`,
  `npm_config_userconfig=sandbox.userConfig`,
  `npm_config_update_notifier=false`,
  `NODE_OPTIONS=<existing NODE_OPTIONS stripped> --require <host-guard.cjs>`
  when `protectedRoots` is provided,
  `GATE_PROTECTED_ROOTS=JSON.stringify(protectedRoots)` (only for Node
  children), `GATE_HOST_ACCESS_LOG=<sandbox>/logs/host-access.log`,
  `GATE_NETWORK_LOG=<sandbox>/logs/network.log` when network blocking is
  requested.
- `assertIsolatedEnv(env, { sandbox, protectedRoots, forbiddenValues })`
  throws `GATE_ENV_LEAK` if any env value contains a protected root,
  a forbidden secret sentinel, or a path outside the sandbox for path-like
  vars (`HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, `AGENT_ENV_FILE`,
  `AGENT_HITL_STORE`, `AGENT_LARK_INBOUND_INBOX_DIR`, `npm_config_cache`,
  `npm_config_userconfig`).
- `cleanup()` removes the sandbox unless `keep` is true; errors during
  cleanup are recorded and fail the report when `--keep` is not set.

### 2.2 `exec.mjs`

- `runCommand({ command, args, cwd, env, timeoutMs = 60000, maxBuffer = 8 * 1024 * 1024, input })`
  → `{ code, signal, stdout, stderr, durationMs, timedOut, errorCode? }`.
  Uses `spawn` with `shell: false`, `stdio: ['pipe','pipe','pipe']`,
  `windowsHide: true`; writes optional `input` then ends stdin; kills with
  SIGTERM then SIGKILL after 2000 ms on timeout; returns structured result
  instead of throwing for non-zero exit; throws `GATE_TIMEOUT` code on
  timeout. Never interpolates values into a shell string.
- Result text is kept verbatim for assertions but `sensitiveValues`
  (sentinel secrets) are redacted before entering the report via
  `redact(text, secrets)`.
- `which(binary, env)` resolves from `PATH` with `fs.accessSync(path, X_OK)`,
  trying `PATHEXT`-less names only (macOS/Linux target; no shell).

### 2.3 `report.mjs`

```json
{
  "report_version": 1,
  "ok": true,
  "version": "1.0.0",
  "head_sha": "<git rev-parse HEAD>",
  "mode": { "codex": "required", "keep": false },
  "started_at": "2026-12-21T00:00:00.000Z",
  "finished_at": "2026-12-21T00:00:00.000Z",
  "stages": [
    {
      "id": "c4",
      "title": "C4 Clean /tmp tarball install E2E",
      "status": "PASS",
      "code": null,
      "duration_ms": 12345,
      "checks": [
        { "name": "bins_version", "status": "PASS", "detail": "7/7 bins print 1.0.0" }
      ],
      "failures": []
    }
  ],
  "host_pollution": {
    "before_digest": "<sha256>",
    "after_digest": "<sha256>",
    "mutated_roots": [],
    "blocked_accesses": 0
  },
  "failures": []
}
```

- Stage `status` is one of `PASS`, `FAIL`, `SKIP`, `MANUAL_PENDING`.
- Failure entries `{ code, stage, message, detail? }`; codes are uppercase
  snake case prefixed by stage (`C4_*`, `C5_*`, …).
- `redactSecrets(text, secrets)` replaces sentinel values with
  `<redacted>`; report sanitizer also rejects absolute home prefixes other
  than tmp sandbox paths (replaces `os.homedir()` with `~`).
- `printReport(report, { json })` prints human lines or one JSON line.
- Exit code mapping lives in `run-gate.mjs`: `report.ok === false` → `1`;
  usage errors → `2`.

### 2.4 `network-block.cjs`

- IIFE that activates when `process.env.GATE_NETWORK_LOG` is a non-empty
  string. It wraps:
  - `net.connect`, `net.createConnection`, `tls.connect`
  - `dns.lookup`, `dns.resolve`, `dns.resolve4`, `dns.resolve6`,
    `dns.resolveTxt`, `dns.resolveSrv`, `dns.promises.lookup`, etc.
  - `http.request`, `http.get`, `https.request`, `https.get`
  - `globalThis.fetch`
- Wrapped functions call `record(api, args)` which appends
  `JSON.stringify({ api, ts: Date.now() }) + '\n'` to `GATE_NETWORK_LOG`
  (sync `appendFileSync`), then throw an `Error` with `code =
  'GATE_NETWORK_BLOCKED'` and message `network access blocked by release
  gate (${api})`.
- Wrapping is best-effort per API: if a property is non-writable, it
  records `{ api: 'patch-failed', detail }` and sets a process exit hook
  that writes a marker; gate fails `C5_NETWORK_BLOCKER_UNAVAILABLE` if the
  log contains `patch-failed` (fail-closed instead of silently unblocked).
- The blocker never itself makes network calls.

### 2.5 `host-snapshot.mjs` and `host-guard.cjs`

- `protectedRoots({ home, repoRoot, env })` builds the list:
  - `path.join(home, '.codex')`, `path.join(home, '.claude')`,
    `path.join(home, '.cursor')`,
    `path.join(home, '.config', 'agent-lark-ui')`,
    `path.join(home, 'Library', 'LaunchAgents')`,
    `path.join(home, 'Library', 'Launch' + 'Daemons')`,
    `path.join(home, '.config', 'systemd', 'user')`,
    `path.join(home, '.loopx')`,
    `path.join(repoRoot, '.loopx')`,
    `path.join(repoRoot, '.env')`,
    `path.join(repoRoot, '.runtime')`,
  - plus, when set in the parent env before the gate starts (non-empty,
    trimmed): resolved paths of `AGENT_ENV_FILE`, `FEISHU_ENV_FILE`,
    `FEISHU_BRIDGE_ENV_FILE`, `AGENT_HITL_STORE`, `FEISHU_HITL_STORE`,
    `AGENT_LARK_INBOUND_INBOX_DIR` → add the file itself (or directory root
    if it is a directory). Dedupe and sort.
- `takeSnapshot(roots)` → array of root records + `digest`. For each root
  `lstat`; if missing `{ path, exists: false }`. If present, recursively
  `readdirSync` sorted by name; entry `{ rel, type, size, mtimeMs, mode,
  sha256? }`; regular files `size <= 1048576` hashed with `createHash
  ('sha256')`; symlinks recorded without following; depth > 8 or read error
  → `{ truncated: true, errorCode }`; snapshot fails closed via
  `C10_SNAPSHOT_INCOMPLETE` when truncated. `digest = sha256(canonicalJSON)`.
- `diffSnapshots(before, after)` → `{ mutated: [{ root, rel, change:
  'added'|'removed'|'type'|'size'|'mtime'|'mode'|'sha256' }] }`; roots are
  reported by index + sanitized label (`~/.codex`, `<repo>/.loopx`, etc.),
  never full home paths.
- `host-guard.cjs` reads `GATE_PROTECTED_ROOTS` JSON and
  `GATE_HOST_ACCESS_LOG`, normalizes each guarded path via `path.resolve`,
  and treats a target as protected when `target === root` or
  `target.startsWith(root + path.sep)`. It patches the `fs` and
  `fs/promises` functions listed in `ADR-W4-012`, preserving original
  signatures and behavior for non-protected paths. On a blocked call it
  appends `{ api, path: basename-safe? full path is needed only in sandbox
  log, ts }` to the log file using the original `appendFileSync` saved
  before patching, then throws `Error` with
  `code = 'GATE_HOST_ACCESS_BLOCKED'`. The log file lives in the sandbox and
  is not exposed in the report; the report records only count and API name.
- Preload is idempotent (guard against double `--require` via
  `globalThis.__AGENT_LARK_HOST_GUARD__`).

### 2.6 `mcp-client.mjs`

- `createMcpClient({ command, args, env, cwd, requestTimeoutMs = 10000 })`
  returns `{ request(method, params), notify(method, params), close(),
  stderr(), child }`.
- Buffers stdout by lines; ignores empty lines; parses JSON; resolves the
  pending promise whose `id` matches; rejects on invalid JSON with
  `MCP_PROTOCOL_ERROR`; tracks unmatched responses as protocol errors.
- `request` writes `JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'`;
  `notify` omits `id`.
- `close()` ends stdin, waits up to 1000 ms for exit, sends SIGTERM, waits
  1000 ms, then SIGKILL; closes pipes; returns collected stderr.
- `callTool(name, args)` helper returns `{ response, result, payload }` and
  asserts `result.content[0].type === 'text'` and
  `JSON.parse(result.content[0].text)` deep-equals
  `result.structuredContent` when present.

### 2.7 `tarball.mjs`

- `packTarball({ repoRoot, destDir, env, timeoutMs })` runs
  `npm pack --json --pack-destination <destDir>` in `repoRoot`; parses JSON
  output (array with one object `{ id, name, version, filename, files,
  entryCount, size, unpackedSize, shasum, integrity }`); returns tarball
  path + metadata; fails on non-zero exit, multiple tarballs, or filename
  mismatch.
- `installTarball({ tarballPath, projectDir, env, timeoutMs = 180000 })`
  runs `npm install --prefix <projectDir> --no-audit --no-fund
  --ignore-scripts --no-save <tarballPath>`.
- `readInstalledPackage(packageDir)` reads `package.json`, resolves bin
  paths, asserts files exist.
- `listInstalledBins(projectDir)` reads `<projectDir>/node_modules/.bin`
  entries and `node_modules/agent-lark-ui/package.json#bin`.

## 3. C1 — Tarball hygiene guard (`scripts/tarball-hygiene-guard.mjs`)

### 3.1 CLI and API

- Usage: `node scripts/tarball-hygiene-guard.mjs [--root <dir>] [--json] [--help] [--no-pack]`.
- Default `--root` = repository root resolved from `import.meta.url`..`..`.
- `--no-pack` skips invoking `npm pack --dry-run --json` and runs only
  metadata/file checks (used by unit tests or environments without npm;
  CLI report marks pack checks `SKIPPED_NO_PACK` only when explicitly
  requested; default must run pack).
- Export `RULES`, `runGuard({ root, packJson })` where `packJson` can be
  injected by tests (shape identical to `npm pack --dry-run --json` output
  array); `runGuard` returns `{ ok, findings: [{ code, path, message }],
  summary }` sorted by `code` then `path`.
- Exit `0` clean, `1` findings, `2` usage error.

### 3.2 Checks

1. **Manifest invariants (`MF-*`)** — read `package.json`; every field in
   `ADR-W4-003`; `bin` keys sorted equal `['agent-lark-bridge',
   'agent-lark-image', 'agent-lark-mcp', 'agent-lark-reply',
   'agent-lark-send', 'agent-lark-table', 'agent-lark-ui']`; each bin
   target resolved relative to root exists; lstat mode has `0o111`; first
   line equals `#!/usr/bin/env -S node --`; `files` deep-equals the 9-entry
   array; `exports` deep-equals baseline object; dependency maps; scripts
   object exact 11 keys with exact command strings (`check:version`:
   `node scripts/version-consistency-guard.mjs`, `check:tarball`:
   `node scripts/tarball-hygiene-guard.mjs`, `check:links`:
   `node scripts/docs-link-guard.mjs`, `gate:release`:
   `node scripts/release-gate/run-gate.mjs`).
2. **Pack manifest (`PACK-*`)** — parse `packJson[0]` (when provided or
   obtained by running `npm pack --dry-run --json` with timeout 120s in
   `root`, env `npm_config_update_notifier=false`):
   - `name === 'agent-lark-ui'`, `version === package.version`,
     `filename === \`agent-lark-ui-${version}.tgz\``.
   - `files[].path` values sorted unique; required list; allowed prefixes;
     forbidden patterns; `entryCount === files.length` (npm baseline counts
     entries by file path including directories? Baseline showed 115; treat
     `files.length` count and `entryCount` consistency: assert
     `entryCount === files.length` only if npm reports equality at runtime;
     otherwise assert `files.length === entryCount` is documented — npm
     `pack --json` `entryCount` equals files.length for flat entries.
     Implementation must pin whichever npm returns for the release npm
     version and assert `files.length > 0`).
   - Size ceilings: `size <= 786432`, `unpackedSize <= 3145728`.
   - Every `bin` target is present in packed paths; every `exports` target
     present; every `files` prefix contributes at least one entry (except
     files that are empty? none at baseline).
   - `docs/releases/v${package.version}.md` present in packed paths.
   - `skills/agent-lark-ui/references/*.json` count equals 9 and names
     equal the working-tree files under that directory; `SKILL.md` present.
3. **Packed file contents (`CONTENT-*`)** — read working-tree files for
   each packed path (no extraction needed; pack sources come from root):
   - `.env.example`: parse `KEY=VALUE` lines; require empty or placeholder
     values for `LARK_APP_ID`, `LARK_APP_SECRET`, `FEISHU_APP_ID`,
     `FEISHU_APP_SECRET`, `AGENT_WEBHOOK_URL`, `FEISHU_CHAT_ID`,
     `LARK_CHAT_ID`; reject `oc_[0-9a-f]{16,}` and `ou_[0-9a-f]{16,}` and
     `cli_[0-9a-f]{12,}` patterns anywhere; reject `secret` assignments
     that are not empty.
   - Secret-prefix scan over packed text files (`.md`, `.json`, `.mjs`,
     `.env.example`): reject `sk-`-style long tokens? Do not add noisy
     generic patterns; reuse the leak guard's philosophy by invoking the
     shared check? `check-leaks.mjs` is repo-wide and not importable as a
     function. Implement a narrow scan: lines matching
     `/(LARK_APP_SECRET|FEISHU_APP_SECRET)\s*=\s*\S+/` outside
     `.env.example` comments are findings; `Authorization: Bearer <long>`
     in docs/examples; real-looking `cli_[a-f0-9]{16}` app ids; real-looking
     `oc_[a-f0-9]{20,}`; absolute host home prefixes (composed without
     literal patterns in source? The guard itself must pass
     `check-leaks.mjs`, so its patterns must be assembled from fragments
     exactly like `scripts/check-leaks.mjs` does, never written literally).
     Implementation copies the fragment-composition technique from
     `scripts/check-leaks.mjs` to avoid the leak guard flagging the guard.
   - `package.json` inside packed paths: version matches; `files`/`bin`
     unchanged.

### 3.3 Unit tests (`test/tarball-hygiene-guard.test.mjs`)

- Synthetic temp root builder creating a minimal valid package and pack
  JSON fixture (derived from current repo shape, without invoking npm).
- Each check has a positive case and a negative case: missing `.env.example`
  in files, extra `test/` path in pack, forbidden `specs/x.md`, size
  overflow, wrong bin mode/shebang, extra dependency, `private: true`,
  `publishConfig` present, missing `docs/releases/v1.0.0.md`, stale
  `.env.example` chat id, hard-coded secret in packed doc.
- A real-repo smoke test (`runGuard({ root: repoRoot, packJson: ... })`
  skipped only if npm unavailable) asserts clean at current repo state?
  The unit test should not hard-code `1.0.0`; run metadata checks against
  the actual repo package.json and assert `ok` for the file-level checks.
  Full pack check is run by `npm run check:tarball` in gates.

## 4. C2 — Version consistency guard and release-prep change matrix

### 4.1 `scripts/version-consistency-guard.mjs`

- CLI: `--root <dir>`, `--json`, `--help`, `--skip-runtime` (static only; not
  used by gates), `--expected-version <semver>` optional (default: read
  `package.json`; tests pass expected version to simulate mismatch).
- Exports `RULES`, `runGuard({ root, runRuntime = true, spawn = childProcess.spawnSync, expectedVersion })`.
- Static checks (no child process):
  - `VERSION_PACKAGE_INVALID` (semver, package exists/parses).
  - `VERSION_LOCKFILE_MISMATCH` (read `package-lock.json`; both
    `version` and `packages[""].version` equal; fail
    `VERSION_LOCKFILE_INVALID` on bad JSON/missing fields).
  - `VERSION_MCP_MISMATCH` (read `src/mcp-server.mjs`; regex for
    `export const MCP_SERVER_VERSION = '([^']+)'`; equals version; fail
    `VERSION_MCP_LITERAL_MISSING` if absent).
  - `VERSION_UA_NOT_DYNAMIC` (read `src/adapters/webhook.mjs`; require
    `agent-lark-ui/${readPackageVersion({ packageRoot })}` substring; scan
    `src/**/*.mjs` for `agent-lark-ui/\d` literal pattern; report file).
  - `VERSION_CHANGELOG_MISSING` (parse `CHANGELOG.md`: skip leading
    `# Changelog` intro; require a line `## Unreleased`, then the next
    heading starting `## [` is `## [${version}] - \d{4}-\d{2}-\d{2}`, and
    its body contains `Why` and `What` tokens; historical sections below
    not inspected for version equality).
  - `VERSION_RELEASE_NOTES_MISSING` (`docs/releases/v${version}.md` exists;
    contains `v${version}`; for `version === '1.0.0'` contains all required
    headings listed in §9 of this design; otherwise title check only).
  - `VERSION_DOC_STALE` (for `version` compare with `0.9.2` baseline
    semantics: each user doc README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING
    must contain `v${version}`; must not contain `not yet published on the
    npm registry`; must not contain any other `v\d+\.\d+\.\d+` token except
    `v${version}` and any explicitly allowed historical version list —
    allowlist for README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING is
    `['v1.0.0']` derived from `version`; occurrences of `v0.9.2` fail).
    Exempt paths: `CHANGELOG.md`, `docs/releases/**`, `specs/**`.
- Runtime checks (default on; skipped with `--skip-runtime`):
  - Spawn each of the 7 bins in `bin/*.mjs` with `['--version']` and
    `['-v']` using a minimal isolated env (`HOME=<tmp>`,
    `XDG_CONFIG_HOME=<tmp>`, `CODEX_HOME=<tmp>`, no credentials) and no
    preload; timeout 10s; assert exit `0`, stdout `${version}\n`, stderr
    empty. `VERSION_BIN_MISMATCH`.
  - Spawn `bin/agent-lark-mcp.mjs` through `mcp-client` (or child stdin
    lines) with `initialize` request; assert `serverInfo.name ===
    'agent-lark-ui'` and `serverInfo.version === version`
    (`VERSION_MCP_INIT_MISMATCH`); close child cleanly.
  - Spawn `bin/agent-lark-ui.mjs --version` and `bin/agent-lark-ui.mjs -v`
    too (it is one of the 7 bins).
- `runGuard` returns `{ ok, version, findings }`; CLI exit `0/1/2`.
- Guard itself must not write inside `root`; temporary dirs under
  `os.tmpdir()` are cleaned in `finally`.

### 4.2 Release-prep change matrix (W4-T3)

| File | Change | Exact expectation |
| --- | --- | --- |
| `package.json` | `version` | `"0.9.2"` → `"1.0.0"`; add 4 scripts (W4-T2/T3/T4/T1 order) |
| `package-lock.json` | `version`, `packages[""].version` | both `"1.0.0"`; dependency resolved/integrity entries untouched |
| `src/mcp-server.mjs` | line 140 | `export const MCP_SERVER_VERSION = '1.0.0';` only |
| `CHANGELOG.md` | insert under `## Unreleased` | `## [1.0.0] - <release date>` with Why paragraph and What subsection; leave `## Unreleased` empty or with no `[1.0.0]` duplicate; historical sections untouched |
| `docs/releases/v1.0.0.md` | new | per §9; automated evidence filled W4-T11, C9 pending until owner |
| `test/cli-unified.test.mjs` | `PKG.version` assertions at :75, :206, :256 | dynamic (`readPackageVersion()` / `PKG.version`) or `'1.0.0'`; `PKG.scripts` exact updated; `PKG.files` unchanged; README tarball assertions updated to `v1.0.0` or registry lines per §5 |
| `test/mcp-inbound-inbox.test.mjs` | `:119` | fake package fixture version `'1.0.0'` or omitted |
| `test/cli-config-precedence.test.mjs` | `:310` | expected version derived or `'1.0.0'` |
| `test/cli-setup.test.mjs` | `:47` | fake package root version `'1.0.0'` (only affects JSON `mcp_command` path? version not asserted unless doctor/version; keep fixture consistent) |
| `test/cli-onboarding.test.mjs` | `:43`, `:139` | `makePkgRoot` default version `'1.0.0'` and doctor `package_version` expectation |
| `test/security-external-template.test.mjs` | `:498`, `:509`, `:510`, `:511` | assert `pkg.version` / `lock.version` / `MCP_SERVER_VERSION` equal current version or `'1.0.0'` |
| `test/user-docs-onboarding-guard.test.mjs` | `:1100`, `:1109`, `:1117`, `:1225`, `:1227` and fixtures | published-era fixtures; version-derived `1.0.0` (see §5.3) |

Any new literal `0.9.2` introduced outside historical paths is forbidden by
`VERSION_DOC_STALE` and can be added to the guard's forbidden-version scan
for test files? Keep guard scoped to non-historical user docs + package
surfaces; tests may keep arbitrary fixture versions, but release-prep
updates the listed assertions.

## 5. C3 — User docs and anti-drift guard design

### 5.1 Documentation change matrix (exact content contracts)

| File | Required changes |
| --- | --- |
| `README.md` | `## Install (before v1.0.0)` → `## Install`; primary commands: `npm install -g agent-lark-ui` and `npx --yes --package agent-lark-ui -- agent-lark-ui doctor`; keep Node.js 26+ `--` note; keep `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.0.0.tar.gz` as fallback (npx/global from tarball), clone `git clone --branch v1.0.0 ...`; remove "not yet published on the npm registry" and "Registry install is planned for `v1.0.0`"; `## What ships in v0.9.2` → `## What ships in v1.0.0`; `## Current limitations (v0.9.2)` → `## Current limitations (v1.0.0)` with "Not on npm yet" removed and remaining limitations preserved; zero internal vocabulary tokens; keep required tokens from onboarding guard (terms/templates/bins/docs paths/`allow_input: false`/`MISSING_REQUIRED_EVIDENCE`/`scrub`/`AGENT_LARK_DEFAULT_TITLE`/`通知` and permissions links). |
| `docs/QUICKSTART.md` | Registry-first install section; tarball fallback for `v1.0.0`; `## Current limitations (v1.0.0)`; remove "Not on npm yet"; keep real limitations bullets; troubleshooting npx examples updated to registry or `v1.0.0`; heading order required by onboarding guard preserved. |
| `docs/INTEGRATIONS.md` | Install lines updated (`npm install -g agent-lark-ui`, `npx --yes --package agent-lark-ui -- ...`); tarball fallback `v1.0.0`; `$(npm root -g)/agent-lark-ui/skills/agent-lark-ui` remains; inbound/MCP/skill/bridge content unchanged except version strings. |
| `docs/AGENT-ONBOARDING.md` | Step 10 becomes `State the v1.0.0 limits` with published-state text; safety rule updated to registry install + tarball fallback; expected outputs version `1.0.0`; remove "registry installation is planned for `v1.0.0`"; do not mention Wave 3.6 features as shipped. |
| `skills/agent-lark-ui/SKILL.md` | Unchanged (no version literal; line count 35–50 locked). |
| `docs/protocol.md`, `docs/card-previews.md` | Unchanged unless a link or reference to `v0.9.2` install exists (baseline grep zero matches; keep zero). |
| `docs/permissions/*.json` | Unchanged. |
| `docs/release-process.md`, `docs/releases/v1.0.0.md` | New; see §11–§12. |

### 5.2 `scripts/user-docs-onboarding-guard.mjs` changes

Constants become version-derived from `package.json#version`:

- `LIMITATIONS_HEADING = \`## Current limitations (v${version})\`` and the
  matching entry in `QUICKSTART_HEADINGS`. Rule ID `R2_LIMITATIONS_HEADING`
  stays; expected heading is now current version, not `v0.9.1`.
- `LIMITATION_TOKENS`: required tokens in the limitations section become
  `['npm install -g agent-lark-ui', 'agent-lark-ui', 'inbox pull',
  'inbox ack', 'FEISHU_DOMAIN', 'local-hitl']` (keep any baseline tokens
  still required by rule fixtures that are version-neutral such as
  `FEISHU_CHAT_ID`, `AGENT_WEBHOOK_URL` if present in baseline code);
  `not yet published on the npm registry` moves to
  `FORBIDDEN_LIMITATION_TOKENS` with code `R2_UNPUBLISHED_CLAIM`.
- `REGISTRY_INSTALL_PATTERN` becomes a test for registry installation:
  README/QUICKSTART/AGENT-ONBOARDING must contain at least one line with
  `npm install -g agent-lark-ui` or
  `npx --yes --package agent-lark-ui --`; existing code requiring a line
  containing `v1.0.0` is replaced by a `version` allowance check
  (`R3_REGISTRY_INSTALL` still reported when missing).
- Version token allowlist becomes `new Set([\`v${version}\`])`. Any other
  `v\d+\.\d+\.\d+` in user docs (README/QUICKSTART/INTEGRATIONS/
  AGENT-ONBOARDING) is `R4_STALE_VERSION` (baseline rule name may be
  `R4_VERSION_MISMATCH`; preserve the existing rule ID that emits version
  findings and update its expectation).
- `TARBALL_BASE` stays; tarball URL checks require `v${version}`; primary
  install line rejection of stale `v0.9.2` happens through version
  allowlist.
- Static hygiene forbidden markers keep the same fragment-composed
  patterns as `check-leaks.mjs` (no literal forbidden words in guard
  source), add `not yet published on the npm registry` as a
  user-doc-only R2 check (not a global file scan, because historical
  docs/releases/v0.9.2.md legitimately contains it — R2 scans only the
  four user docs).
- R1 required files, R5 `.env.example`/no `specs/`, R6 permissions schemas,
  R7 script exact string unchanged.
- Rule count stays 22 (replacing behavior) or increases only if a new rule
  is added with explicit tests; document final `RULES` export count in
  `05-evidence.md` during Phase 1 (not this Phase 0).

### 5.3 Onboarding guard test updates

`test/user-docs-onboarding-guard.test.mjs` builds synthetic docs fixtures
mirroring the published era:
- base fixture version read from real repo `package.json` (currently
  `0.9.2`, after W4-T3 `1.0.0`) or pinned `1.0.0` with matching headings
  `## Current limitations (v1.0.0)`, registry install lines, no unpublished
  phrase.
- new negative cases: `not yet published on the npm registry` in
  README/QUICKSTART → `R2_UNPUBLISHED_CLAIM`; `v0.9.2` install command in
  README → stale version finding; missing registry install line →
  `R3_REGISTRY_INSTALL`; tarball URL with old version → failure; missing
  limitations heading `## Current limitations (v1.0.0)` → failure.
- existing 22-rule positive fixtures updated with `1.0.0` content; zero
  test removals.

### 5.4 `scripts/docs-link-guard.mjs`

- CLI `--root`, `--json`, `--help`; exports `RULES`, `runGuard({ root })`.
- File set: `README.md`, all `docs/**/*.md`, `skills/**/SKILL.md`.
- Link extraction: strip fenced code blocks (``` or ~~~), strip inline code
  spans; regex `!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)`; skip targets
  starting with `http://`, `https://`, `mailto:`, `tel:`, `#`; strip
  `<...>` angle wrapping; split target at `#`; URL-decode target; resolve
  `path.resolve(path.dirname(file), target)`; reject targets escaping repo
  root (`DOCS_LINK_OUTSIDE_ROOT`); check `fs.existsSync` for files or
  directories; missing → `DOCS_LINK_BROKEN` with `{ file, line, target }`.
  Also scan HTML `href="..."`/`src="..."` in markdown; same rules.
- Internal vocabulary rules in §ADR-W4-005; token matching is
  case-insensitive on word-ish boundaries; `README.md` banned tokens:
  `ADR-`, `REQ-W`, `specs/`, `LoopX`, `Phase 0`, `Gate 1`, `Gate 2`,
  `contract hash`, `W35-`, `W4-T`; other user docs banned:
  `ADR-`, `REQ-W`, `specs/`; `docs/releases/**` banned: `specs/` only
  (release notes may mention `C1–C10` and `Gate 2`).
- Unit tests build synthetic markdown trees: valid relative links
  (file, directory, with `#fragment`, angle-bracket, URL-encoded), broken
  link, link inside fenced code ignored, http/mailto ignored, outside-root
  link, README with each banned token, release notes allowed terms, non-README
  user doc banned token.

## 6. C4 — Clean `/tmp` tarball install E2E

Flow implemented in `scripts/release-gate/checks/c4-tarball-install.mjs`:

```
createSandbox('agent-lark-ui-gate-c4-')
  ├─ npm pack --json --pack-destination <root>/pack          (cwd=repoRoot)
  ├─ assert tarball filename/version + record sha256
  ├─ npm install --prefix <root>/project --no-audit --no-fund --ignore-scripts --no-save <tgz>
  ├─ read installed package.json + @larksuiteoapi/node-sdk presence
  ├─ assert installed tree has no test/, specs/, scripts/, package-lock.json
  ├─ assert 7 bin shims + 7 bin targets (mode 0755)
  ├─ for each bin: shim --version, node <target> --version  → `${version}\n`
  ├─ for each bin: --help → exit 0, non-empty usage
  ├─ npm ls --prefix <root>/project --omit=dev --json → exit 0, no problems
  └─ cleanup() unless --keep
```

- All child processes get `sandboxEnv(sandbox, { network: false,
  protectedRoots })`; the only allowed external interaction is npm's
  dependency resolution for `@larksuiteoapi/node-sdk` (registry or cache).
- If `npm install` fails because the runtime dependency cannot be fetched,
  fail `C4_NETWORK_UNAVAILABLE` with the npm error tail redacted; never
  silently skip.
- `--package-dir <path>` option allows C5/C6/C7/C8 to reuse the installed
  package from the same `run-gate` invocation; when `run-gate` runs
  `all-offline`, C4 produces `sandbox/project` and passes it to C5–C8.
- Checks array names: `pack_manifest`, `tarball_naming`, `install`,
  `installed_version`, `runtime_dependency`, `installed_tree_hygiene`,
  `bin_shims`, `bin_targets`, `bin_version`, `bin_help`, `npm_ls`.

## 7. C5 — Offline tarball smoke

Flow in `scripts/release-gate/checks/c5-offline-smoke.mjs`:

1. Resolve `packageDir` (`--package-dir` or run pack+install into a fresh
   sandbox via the C4 helpers).
2. Create sandbox sub-env: env file `<sandbox>/lark.env` (0600) with
   sentinel values; store path `<sandbox>/store/hitl-requests.json`;
   `HOME`/`XDG_CONFIG_HOME` sandbox; `GATE_NETWORK_LOG=<sandbox>/logs/network.log`.
3. Build `installed bin` map from `<packageDir>/package.json#bin`.
4. Run commands (all with `sandboxEnv(..., { network: true,
   protectedRoots })`, no shell, timeouts 30s):

| Check name | Command (installed bin) | Assertions |
| --- | --- | --- |
| `ui_help` | `agent-lark-ui --help`, `agent-lark-ui help` | exit 0; all 8 subcommand names present in output |
| `doctor_local` | `agent-lark-ui doctor --env-file <env> --json` | exit 0; 9 checks exact order; `token_probe` absent; sentinel not echoed; store dir absent |
| `templates_list` | `agent-lark-send --list-templates --json` | exit 0; `ok:true`; 8 templates |
| `template_schema` | `agent-lark-send --template pr-review --schema` | exit 0; JSON valid; contains `pr-review` |
| `blocks_schema` | `agent-lark-send --blocks-schema` | exit 0; JSON valid; `ok:true` |
| `send_pr_review_dry_run` | `agent-lark-send --template pr-review --request <packageDir>/examples/pr-review-request.json --dry-run --json` | exit 0; JSON `schema:'2.0'` card + `dry_run:true`; no `message_id` |
| `send_plain_dry_run` | `agent-lark-send --request <packageDir>/examples/release-approval-request.json --dry-run --json` | exit 0; card JSON rendered; no `message_id` |
| `reply_card_dry_run` | `agent-lark-reply --format card --title "Offline smoke" --text "Hello" --dry-run --json` | exit 0; card JSON; no target required |
| `table_dry_run` | `agent-lark-table --table <packageDir>/examples/table-native-metrics.json --dry-run --json` | exit 0; rendered JSON |
| `validation_structured` | `agent-lark-send --request <tmp invalid json> --dry-run --json` | exit non-zero; stdout JSON `ok:false` with structured `code`/`errors`; no stack trace; sentinel absent |
| `store_readback` | generated harness `node <sandbox>/lib/store-harness.mjs <packageDir> <store> <request json>` + `agent-lark-send --outbox-status --store <store> --json` + `agent-lark-send --metrics --store <store> --json` | harness imports installed package via `import(pathToFileURL(<packageDir>/src/index.mjs))` (or package export resolution from a sandbox module with `node_modules/agent-lark-ui` symlink? Use direct `src/index.mjs` is not in package exports spec? `.` export exists; use `createRequire`/dynamic import of `<packageDir>/src/index.mjs` is grounded because file exists; better use `import(pathToFileURL(path.join(packageDir,'src','index.mjs')))`). Registers a minimal request with `HitlRequestStore`, reads back `get` and `list`, asserts status `'pending'` and record equality; CLI commands exit 0 with JSON and read same store |
| `network_zero` | inspect `GATE_NETWORK_LOG` | file absent or 0 lines; any line → `C5_NETWORK_ATTEMPTED` |
| `secret_zero` | scan all stdout/stderr | none of the sentinel values appear |

- `validation_structured`: construct invalid request by omitting required
  fields from a copy of `examples/pr-review-request.json`? Use template
  validation: pass `{"request_id":"req_gate_invalid"}` with
  `--template pr-review --dry-run --json` to trigger structured
  `missing[]`/`errors[]`; the exact code list depends on template
  validation and is asserted as `ok:false` plus at least one structured
  diagnostic field; the check records the observed code, and if template
  validation returns `MISSING_REQUIRED_EVIDENCE` for an omitted evidence
  field, assert it. Implementation must not invent a code; assert shape +
  `ok:false`.
- `store-harness.mjs` is generated into the sandbox from a string inside
  the check module (not repo file).
- `network-block.cjs` loaded via `NODE_OPTIONS=--require` from the
  repository `scripts/release-gate/lib/` path; verify with a self-test at
  check start: spawn `node -e "fetch('http://127.0.0.1:9')"` expecting
  `GATE_NETWORK_BLOCKED` and a log line; if the self-test does not fail,
  fail `C5_NETWORK_BLOCKER_UNAVAILABLE`.

## 8. C6 — CLI onboarding E2E

Flow in `scripts/release-gate/checks/c6-cli-onboarding.mjs`:

- Sandbox with `HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, `cwd=<sandbox>/project`,
  env file paths; sentinel values:
  `APP_ID_SENTINEL = 'app_id_sentinel_gate_001'`,
  `SECRET_SENTINEL = 'secret-sentinel-gate-9f3a7c'`,
  `CHAT_SENTINEL = 'oc_gate_sentinel_0001'`,
  `WEBHOOK_SENTINEL = 'https://example.invalid/hook/webhook-sentinel-gate-77aa'`.
- The installed `agent-lark-ui` bin path from `packageDir` bin map.
- Steps and checks:

| Check | Command | Assertions |
| --- | --- | --- |
| `doctor_missing_env` | `agent-lark-ui doctor --env-file <sandbox>/missing.env --json` | exit 1; JSON `ok:false`; check names exact 9; `env_file` fail; no sentinel |
| `init_create` | `agent-lark-ui init --env-file <sandbox HOME>/.config/agent-lark-ui/.env --app-id ... --app-secret ... --chat-id ... --webhook-url ... --json` | exit 0; file exists mode `0600`; parent dir mode `0700`; keys present; secret/webhook token absent from stdout+stderr |
| `init_refuse_existing` | same init without `--force` | exit 1; JSON `code:'ENV_FILE_EXISTS'`; bytes + mtime unchanged |
| `init_dry_run` | `... init --dry-run --force --json` with changed app id | exit 0; file bytes unchanged; secret absent |
| `init_force` | `... init --force --json` with changed app id | exit 0; file updated, mode `0600`; new id present; secret absent |
| `doctor_ok` | `agent-lark-ui doctor --env-file <env> --json` | exact 9 checks in order; `env_file`,`app_id`,`app_secret`,`chat_id_default`,`hitl_store`,`store_writable`,`webhook_url` present; exit 0 (or documented fail statuses consistent with JSON `ok`); store file absent (zero writes); sentinel absent |
| `setup_<client>_dry_run` | `agent-lark-ui setup --client <c> --env-file <env> --install-skill --json --dry-run` | exit 0; `dry_run:true`; config/skill paths absent |
| `setup_<client>_first` | `agent-lark-ui setup --client <c> --env-file <env> --install-skill --json` | exit 0; config mode `0600`; canonical content; `skill_path` default; 10 skill files byte-equal; dir modes `0700`; secret absent |
| `setup_<client>_second` | same again | exit 0; status `already_configured`; `config_changed:false`; bytes identical; mtime unchanged; skill byte-equal |
| `setup_<client>_out` | `--out <sandbox>/custom/<c>.{toml,json}` | path honored; canonical content |
| `env_isolated` | all child env | `assertIsolatedEnv` passes; no host path in any output |

- Canonical config expectations:
  - codex TOML exactly (lines):
    ```
    [mcp_servers.agent-lark-ui]
    command = "<installed package>/bin/agent-lark-mcp.mjs"
    args = []
    env = { AGENT_ENV_FILE = "<env path>" }
    ```
    (`JSON.stringify` quoting for strings as in `src/cli-setup.mjs:767-772`).
  - claude/cursor JSON: `{\n  "mcpServers": {\n    "agent-lark-ui": {\n      "command": "...",\n      "args": [],\n      "env": {\n        "AGENT_ENV_FILE": "..."\n      }\n    }\n  }\n}` shape produced by `src/cli-setup.mjs`; assert parsed JSON deep-equal
    rather than byte layout, plus `config_changed` semantics.
- `--out` for codex must also stay inside sandbox; default targets:
  codex `<CODEX_HOME>/config.toml`, claude `<cwd>/.mcp.json`, cursor
  `<HOME>/.cursor/mcp.json`.
- Cleanup sandbox; report only basenames.

## 9. C7 — MCP stdio E2E

Flow in `scripts/release-gate/checks/c7-mcp-stdio.mjs`:

- Installed MCP bin = `<packageDir>/bin/agent-lark-mcp.mjs` (or shim).
- Session A (no `AGENT_LARK_INBOUND_INBOX_DIR`): `HOME`/`XDG_CONFIG_HOME`/
  `CODEX_HOME` sandbox, `AGENT_ENV_FILE=<sandbox>/lark.env`,
  `AGENT_HITL_STORE=<sandbox>/store/hitl-requests.json`,
  `AGENT_LARK_AUDIT_PATH=<sandbox>/audit/events.jsonl` (or unset; metrics
  works over empty events), network blocker preload + log, sentinel env.
- Steps:
  1. `initialize` (`protocolVersion:'2024-11-05'`, `clientInfo:{name:'release-gate',version:'1.0'}`)
     → assert fields; `notifications/initialized`; `ping`.
  2. `tools/list` → names deep-equal `MCP_TOOLS` expected 14 in order:
     `list_decision_templates`, `get_decision_template_schema`,
     `get_ui_blocks_schema`, `send_decision_card`,
     `invalidate_decision_card`, `cancel_decision_card`,
     `mark_decision_applied`, `mark_decision_failed`,
     `get_decision_status`, `get_decision_metrics`, `wait_for_decision`,
     `peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages`.
     Per-tool schema assertions:
     - every `inputSchema.type === 'object'` and
       `additionalProperties === false`;
     - `send_decision_card` properties deep-equal the 11 baseline keys;
     - `wait_for_decision` closed with 4 properties (`request_id`,
       `store_path`, `timeout_ms`, `poll_interval_ms`), `required:
       ['request_id']`, bounds/pattern present;
     - `get_decision_metrics` closed with 3 properties;
     - `peek_inbound_inbox` 2 props, `claim_inbound_batch` 2 props,
       `ack_inbound_messages` 2 props with `message_ids` required.
     (Implementation derives expected property names from the existing
     `MCP_TOOLS` schema constants imported from the repo at gate time? The
     gate runs from repo, so it can import `../src/mcp-server.mjs` to avoid
     duplication? Better: the gate validates against a frozen list in the
     check file so a schema regression is caught even if code changes; the
     check may import `MCP_SERVER_NAME`/`MCP_TOOLS` from repo for order but
     must assert the frozen names and constraints explicitly. Keep values
     duplicated intentionally in the release check and update only with an
     ADR.)
  3. `list_decision_templates`, `get_decision_template_schema` (valid +
     `UNKNOWN_TEMPLATE`), `get_ui_blocks_schema`.
  4. `send_decision_card` dry-run from `examples/pr-review-request.json`
     (the template expects template input; build `{ template: 'pr-review',
     input: <example JSON>, dry_run: true, store_path }`). Assert
     `payload.ok:true`, `dry_run:true`, `card_schema:'2.0'`, card; store
     absent/unchanged. Also invalid input: `{ template:'pr-review', input:{},
     dry_run:true }` → `isError:true`, structured diagnostics.
     Note: `examples/pr-review-request.json` is a raw template input or a
     DecisionRequest? Baseline example file content is a request JSON; the
     check uses it as `input` if it is template input, else as `request`.
     Implementation must inspect the example at implementation time and use
     the matching schema key (`input` vs `request`) without inventing a new
     shape; the acceptance is `ok:true` dry-run with card.
  5. `get_decision_metrics` `{ store_path }` → payload keys; invalid
     `{ since: 'bad-time', reconcile: true }` → `INVALID_TOOL_ARGUMENTS`,
     store unchanged.
  6. `wait_for_decision`:
     - missing: `{ request_id:'req_gate_missing', store_path, timeout_ms:0 }`
       → NOT_FOUND payload exact fields;
     - pending: generated harness using installed package
       `HitlRequestStore` + `normalizeDecisionRequest` (or
       `src/index.mjs` exports) registers `req_gate_pending`, then call with
       `timeout_ms: 100, poll_interval_ms: 10` → `{ ok:true,
       timed_out:true, code:'TIMEOUT', found:true, status:'pending' }`;
     - resolved terminal (optional if seeding resolution is possible via
       store API/harness; baseline tests use `HitlRequestStore.resolve`):
       if harness can resolve with a valid option, assert
       `timed_out:false`, `decision_resolved:true`; otherwise C7 only
       asserts missing/timeout as required by `REQ-W4-019`;
     - invalid args `{ request_id:'x', timeout_ms:-1, store_path }` →
       `INVALID_TOOL_ARGUMENTS`.
  7. Inbox unconfigured: `peek_inbound_inbox {}`,
     `claim_inbound_batch {}`, `ack_inbound_messages { message_ids:
     ['om_gate_sentinel'] }` → `INBOX_NOT_CONFIGURED`; no inbox dir
     created.
  8. Close session A; assert network log empty; sentinel absent.
- Session B: same with `AGENT_LARK_INBOUND_INBOX_DIR=<sandbox>/inbox`:
  - Harness using installed package exports `createInboundInbox` enqueues
    two records with valid minimal shape (derive from
    `test/mcp-inbound-inbox.test.mjs` fixture shape; sentinel ids
    `om_gate_0001`, `om_gate_0002`, chat `oc_gate_sentinel_0001`).
  - `peek_inbound_inbox { limit: 50 }` → `ok:true`, `configured:true`,
    `mode:'peek'`, `total_batches:2`, `truncated:false`; comparison of
    inbox file metadata before/after unchanged.
  - `claim_inbound_batch { limit: 1 }` → `claimed_count:1`; collect batch's
    claimed message ids + lease id from response (implementation reads the
    documented batch shape; baseline `claimInboundQueue` returns `batches`
    entries with lease metadata and message ids — assert from actual
    response).
  - `ack_inbound_messages` with those message ids + lease id → `ok:true`,
    `mode:'ack'`, `configured:true`; repeated ack idempotent; record
    unacked count decreases.
  - Claim/ack remaining batch; final `peek` `total_batches:0`.
  - Invalid limits: `{ limit: 0 }` and `{ limit: 501 }` on peek →
    `INVALID_TOOL_ARGUMENTS`; `{ limit: 0 }` on claim → invalid.
  - Close; network log empty; sentinel absent.

## 10. C8 — Isolated `CODEX_HOME` Codex CLI MCP smoke

Flow in `scripts/release-gate/checks/c8-codex-cli.mjs`:

1. Resolve mode (CLI `--codex-mode` / `GATE_CODEX_MODE` / default `auto`).
2. `skip` → stage `SKIP`, code `C8_SKIPPED_BY_FLAG`.
3. `which('codex', env)` (or `GATE_CODEX_BIN` if set and executable).
   Missing: `auto` → `SKIP` with `SKIPPED_CODEX_UNAVAILABLE`;
   `required` → `FAIL` `C8_CODEX_MISSING`.
4. Sandbox with `CODEX_HOME=<sandbox>/codex-home` (created `0700`),
   `EMPTY_CODEX_HOME=<sandbox>/empty-codex-home` (created `0700`), env file
   `<sandbox>/lark.env`, `HOME` sandbox; network blocker on Node children;
   Codex binary invoked with sandbox env and timeout 30s.
5. Run installed `agent-lark-ui setup --client codex --env-file <env>
   --install-skill --dry-run --json` → assert no config/skill created.
6. Real run `... --install-skill --json` → assert `config_path`,
   `skill_path`, 10 skill files byte-equal, modes `0600`/`0700`.
7. `codex mcp list --json` → parse JSON array; find entry
   `name === 'agent-lark-ui'`; assert one entry, `enabled === true`,
   `transport.type === 'stdio'`, `transport.command ===
   <packageDir>/bin/agent-lark-mcp.mjs`, `transport.args` deep-equal `[]`,
   `transport.env.AGENT_ENV_FILE === <env>`; output contains no host home
   prefix.
8. `codex mcp get agent-lark-ui --json` → object with `name ===
   'agent-lark-ui'`, same transport fields.
9. `codex mcp list --json` with `CODEX_HOME=<EMPTY_CODEX_HOME>` → `[]`
   (isolation proof).
10. Verify host `~/.codex` untouched via C10 snapshot (C8 itself only reads
    sandbox paths).
- Failure codes in `ADR-W4-010`.

## 11. C9 — Evidence check (`scripts/release-gate/checks/c9-evidence.mjs`)

- Reads `docs/releases/v1.0.0.md` (or `docs/releases/v${version}.md`).
- Required block delimited by HTML comment markers:
  ```markdown
  <!-- C9-SIGNOFF:START -->
  - Tarball SHA-256: `<64 hex>`
  - Tarball source commit: `<40 hex>`
  - Sign-off date (UTC): `YYYY-MM-DD`
  - Operator role: `owner`
  - Checkpoint 1 (Card 2.0 live delivery): PASS
  - Checkpoint 2 (Interactive callback zero 200672): PASS
  - Checkpoint 3 (Wave 3.5 pr-review fidelity and store readback): PASS
  - Checkpoint 4 (Busy-period Pull drain zero loss, N=<int>): PASS
  - Sanitization confirmation: no credentials, chat ids, user ids, or message ids recorded
  <!-- C9-SIGNOFF:END -->
  ```
- Validation: all four checkpoints `PASS`; 64-hex SHA-256; 40-hex commit;
  ISO date; N integer ≥1; block contains no token matching secret patterns
  (`cli_[0-9a-f]{12,}`, `oc_[0-9a-f]{12,}`, `ou_[0-9a-f]{12,}`,
  `om_[0-9a-f]{12,}`, `secret-sentinel`, `Bearer `, `https://open.feishu.cn/open-apis/bot/v2/hook/`),
  no absolute host paths.
- CLI flags: `--root`, `--json`, `--final` (missing/PENDING block fails
  `C9_EVIDENCE_PENDING`; otherwise stage reports `MANUAL_PENDING` with exit 0
  for `all-offline`), `--expect-tarball-sha256 <64hex>` (mismatch fails
  `C9_TARBALL_SHA_MISMATCH`), `--expect-source-commit <40hex>` (optional;
  mismatch fails `C9_COMMIT_MISMATCH`).
- Stage result: `PASS` only when block valid and all PASS; `FAIL` on
  invalid/sanitization; `MANUAL_PENDING` when absent and `--final` not set.

## 12. C10 — Host pollution wrapper

- `run-gate.mjs`:
  - Before any stage: resolve `protectedRoots` from parent env + repo root
    + `os.homedir()`; take `before = takeSnapshot(roots)`; capture
    `gitStatusBefore = runCommand(git, ['status','--porcelain'], {cwd: repoRoot})`.
  - Snapshot the parent env's host env-file vars only; do not read their
    contents (snapshot reads metadata + sha256 of files; this is the
    allowed read for protection verification).
  - For each stage, create sandbox; pass `protectedRoots` and host guard
    into all Node children; pass `GATE_HOST_ACCESS_LOG` unique per sandbox
    (merged into report counts).
  - After stages: `after = takeSnapshot(roots)`; `diffSnapshots`; check
    every host-access log is empty or absent; capture
    `gitStatusAfter`; compare.
  - Emit a synthetic `c10` stage result in the report when `all-offline`
    runs (and for the explicitly requested `c10` stage), including
    `before_digest`, `after_digest`, `mutated_roots` (sanitized labels),
    `blocked_accesses`, `sandbox_leaks`. In `all-offline`, C10 is evaluated
    as a wrapper across C1–C8, not by spawning a second independent
    snapshot (the standalone `--stage c10` runs the same snapshot pair with
    no inner stages; it only validates the host-guard self-test and
    snapshot library).
  - `c10_host_guard_selftest`: spawn
    `node -e "require('node:fs').readFileSync(process.env.HOME + '/.codex/config.toml')"`
    with `HOME=<sandbox>/home`? That path is not protected. Instead spawn
    with `GATE_PROTECTED_ROOTS` containing a temp fixture root and attempt
    read/write → expect `GATE_HOST_ACCESS_BLOCKED` and log entry; also
    attempt access to a non-protected sandbox path → succeeds. Run in
    sandbox, no host read.
- Worktree cleanliness check: `git status --porcelain` before/after must
  be identical and empty at gate start; if gate runs from a dirty worktree,
  the gate fails early `GATE_WORKTREE_DIRTY` (gate requires clean checkout
  for tarball determinism and scope evidence).
- Cleanup: all sandboxes removed unless `--keep`; leftover dirs matching
  `agent-lark-ui-gate-*` created by this run must not exist after; if
  `--keep`, report records keep paths and skips leak failure.

## 13. Release artifacts design

### 13.1 `CHANGELOG.md` `[1.0.0]` section shape

```markdown
## [1.0.0] - 2026-12-21

**本次发版的主要目的（Why）。** 将 v0.9.2 的运行时能力通过完整发布门禁
（C1–C10）固化并首次发布到 npm registry：统一版本为 `1.0.0`，补全
tarball 元数据与离线安装验证、CLI/MCP/Codex 隔离端到端验证与真实租户
签字，确保 `npm install -g agent-lark-ui` 可复现安装；本次不新增运行时
功能（Wave 3.6 的 INB-001/002/003 延后，不在本版本范围）。

### 目的 → 基于该目的修改了什么（What）

- 版本统一：`package.json`、`package-lock.json`、`MCP_SERVER_VERSION` 与
  全部 7 个 bin `--version`、MCP `serverInfo.version`、HTTP `User-Agent`
  统一为 `1.0.0`，并新增 `check:version` 守卫。
- 发布门禁：新增 C1–C10 门禁脚本（`scripts/release-gate/run-gate.mjs`）
  与 `check:tarball` / `check:links` / `gate:release`；...
- 文档：README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING 切换为 npm registry
  安装（tarball 保留为回退），新增 `docs/releases/v1.0.0.md` 与
  `docs/release-process.md`。
- 详细验证日志、双时区测试结果、tarball 清单与 C1–C10 证据矩阵见
  [`docs/releases/v1.0.0.md`](docs/releases/v1.0.0.md)。
```

(Exact bilingual wording finalized in W4-T11; must keep Why then What and
no detailed logs in CHANGELOG.)

### 13.2 `docs/releases/v1.0.0.md` section contract

Headings required (checked by `release-docs` check and version guard):

1. `# agent-lark-ui v1.0.0 Release Notes` (or equivalent title containing
   `v1.0.0`)
2. `## Release summary`
3. `## C1–C10 evidence matrix`
4. `## Dual-TZ test results`
5. `## Tarball manifest`
6. `## Upgrade notes from v0.9.2`

Plus `Release date`, `Base commit` provenance line, `## Verification`, and
the C9 sign-off block markers. The C1–C10 matrix rows contain:
`Slice | Capability | Status | Evidence | Command / checkpoint`.
Statuses before final C9: C1–C8 and C10 `PASS` (or C8 `SKIP` only when run
in auto mode without binary; the release gate run for release uses
`required`), C9 `PENDING` then updated `PASS`.

### 13.3 `docs/release-process.md` section contract

Required headings (checked by `release-docs`):
`## Release gate stages`, `## Exact-HEAD release sequence`,
`## npm publish pre-flight checklist`, `## Post-publish verification`,
`## Rollback and deprecation protocol`, `## Human Gate 2 approval record`,
`## Scope boundary (Wave 3.6 deferred)`.

Pre-flight checklist items match `ADR-W4-013` (file list audit, unpacked
size, name availability, auth, 2FA/OTP, `--access public`, dry-run manifest
comparison, post-publish install smoke for all 7 bins, rollback steps).

## 14. Compatibility and regression-safety matrix

| Surface | v0.9.2 baseline | v1.0.0 target | Compatibility |
| --- | --- | --- | --- |
| Runtime behavior (templates, cards, tables, inbox, store, config) | baseline | unchanged | byte-identical semantics; only version strings differ |
| Store schema | version 2 | version 2 | no migration; existing stores readable |
| MCP tools | 14 | 14 | names/schemas unchanged; `serverInfo.version` now `1.0.0` |
| MCP protocol | newline JSON-RPC 2.0, `2024-11-05` | same | unchanged |
| CLI flags/bins | 7 bins | 7 bins | unchanged; `--version` → `1.0.0` |
| Config precedence/env keys | baseline | unchanged | no new env vars |
| HTTP `User-Agent` | dynamic `agent-lark-ui/<version>` | dynamic `agent-lark-ui/1.0.0` | format unchanged |
| `package.json` scripts | 7 scripts | 11 scripts | additive; existing 7 exact strings unchanged |
| `package.json` files/exports/bin | baseline | unchanged | exact |
| Node.js engine | `>=22.0.0` | `>=22.0.0` | unchanged |
| Dependencies | `@larksuiteoapi/node-sdk ^1.46.0` | same | unchanged |
| User docs | pre-publish `v0.9.2` | published `v1.0.0` | content update |
| Historical docs/releases/CHANGELOG | preserved | preserved | not edited |
| Tests | 1661 pass | existing + new guard/gate tests pass in both TZs | existing assertions only version-literal updates |

## 15. Stage-to-check mapping and report expectations

| Stage | Checks / child checks | Expected pass status |
| --- | --- | --- |
| `static` | `check:tarball`, `check:version`, `check:links`, `check:docs-onboarding`, `check:leaks` | PASS all |
| `c1` | tarball hygiene guard (pack + manifest + content) | PASS |
| `c2` | version consistency guard (static + runtime) | PASS |
| `c3` | docs link guard + onboarding guard | PASS |
| `c4` | install, bins, deps | PASS |
| `c5` | offline smoke table in §7 | PASS |
| `c6` | CLI onboarding table in §8 | PASS |
| `c7` | MCP sessions A/B | PASS |
| `c8` | Codex smoke (`required` for release) | PASS (`SKIP` only auto CI) |
| `c9` | evidence check | `MANUAL_PENDING` until owner; PASS with `--final` after evidence |
| `c10` | host snapshot diff, host-access log, worktree, cleanup | PASS |
| `release-docs` | CHANGELOG Why/What, release notes sections, release process sections, Wave 3.6 non-claim | PASS |
| `all-offline` | `static` + `c1`–`c8` + `c10` wrapper + one report | PASS |
| `all` | `all-offline` + `release-docs` + `c9 --check-evidence` | PASS with C9 `MANUAL_PENDING` or PASS |

`run-gate.mjs --stage all-offline` is the single command for automated
release evidence; `--stage all --final` is the final pre-Gate-2 command
(requires C9 PASS evidence and tarball SHA).
