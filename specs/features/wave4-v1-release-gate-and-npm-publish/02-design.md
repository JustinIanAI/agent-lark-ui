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
2–4. **W4-T2 + W4-T3 + W4-T4 — one atomic release-prep commit boundary**
   (no commit applying only one of T2/T3/T4 is valid; all four new scripts
   have existing targets at this boundary)
   - W4-T2 C1 guard + package target metadata:
     - `scripts/tarball-hygiene-guard.mjs`
     - `test/tarball-hygiene-guard.test.mjs`
     - `package.json` (`files` 10-entry array with
       `"!docs/releases/v1.0.0.md"` negation; add all four new scripts
       `check:version`, `check:tarball`, `check:links`, `gate:release` to
       the final 11-script exact set; version bumped by W4-T3 in the same
       commit)
     - `test/cli-unified.test.mjs` exact `PKG.files`/`PKG.scripts` metadata
       and version/docs assertions updated in this same atomic commit
   - W4-T3 C2 guard + release-prep version bump:
     - `scripts/version-consistency-guard.mjs` (target of `check:version`)
     - `test/version-consistency-guard.test.mjs`
     - `package.json` (`version: "1.0.0"` only; scripts/files set by W4-T2
       in the same commit)
     - `package-lock.json` (`version`, `packages[""].version` → `1.0.0`)
     - `src/mcp-server.mjs` (`MCP_SERVER_VERSION = '1.0.0'` only)
     - `CHANGELOG.md` (`## [1.0.0] - <date>` Why → What section)
     - `docs/releases/v1.0.0.md` (created with all required headings/C1–C10
       skeleton rows; excluded from npm tarball by W4-T2 `files` negation;
       structural shell completed in W4-T11, evidence populated in W4-T12)
     - version-literal test updates (all 17 occurrences): `test/cli-unified.test.mjs`,
       `test/mcp-inbound-inbox.test.mjs`,
       `test/cli-config-precedence.test.mjs`,
       `test/user-docs-onboarding-guard.test.mjs`,
       `test/cli-setup.test.mjs`, `test/cli-onboarding.test.mjs`,
       `test/security-external-template.test.mjs`
   - W4-T4 C3 docs + guards:
     - `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
       `docs/AGENT-ONBOARDING.md`
     - `scripts/user-docs-onboarding-guard.mjs`
     - `scripts/docs-link-guard.mjs` (target of `check:links`),
       `test/docs-link-guard.test.mjs`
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
11. **W4-T11 — Release docs (structural shell and process)**
    - `docs/release-process.md` (complete process document)
    - `docs/releases/v1.0.0.md` (structurally complete shell with all
      headings and explicit `<!-- W4-T12:PENDING -->` markers in measured
      sections; C9 stays `PENDING`; no measured evidence or approved-SHA
      values yet)
    - `CHANGELOG.md` (final Why → What)
    - `scripts/release-gate/checks/release-docs.mjs`
12. **W4-T12 — Full verification, release-note evidence population, H1**
    - `docs/releases/v1.0.0.md` (replace every `<!-- W4-T12:PENDING -->`
      marker with measured automated evidence and tarball metadata; define
      `H1`; C9 remains `PENDING` until owner sign-off; bug fixes only
      otherwise within closed scope)

Not in Phase 1: `src/*` other than `src/mcp-server.mjs` constant;
`bin/*`; `skills/*`; `examples/*`; `.env.example`; `scripts/check-leaks.mjs`;
historical docs/releases (`v0.6.0`–`v0.9.2`) and existing
`user-docs-onboarding-guard` rule IDs except adding `R2_UNPUBLISHED_CLAIM`
per §5.2. `docs/releases/v1.0.0.md` is a repository/GitHub Release artifact
excluded from the npm tarball via `package.json#files` negation; it is
never required in or allowed in the packed manifest.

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
- `assertIsolatedEnv(env, { sandbox, protectedRoots, forbiddenValues })`:
  - `GATE_CONTROL_ENV_KEYS = new Set(['GATE_PROTECTED_ROOTS',
    'GATE_HOST_ACCESS_LOG', 'GATE_NETWORK_LOG', 'NODE_OPTIONS'])` are exempt
    from the non-control protected-root/secret substring scan because they
    carry gate control paths/preload flags. Each control key is validated
    separately: `GATE_HOST_ACCESS_LOG` and `GATE_NETWORK_LOG` resolve inside
    the sandbox; `GATE_PROTECTED_ROOTS` parses as a JSON array of absolute
    normalized paths equal to the expected protected-root set; `NODE_OPTIONS`
    contains only the exact `--require <repo host-guard.cjs>` / network-block
    preload entries (existing unrelated NODE_OPTIONS stripped).
  - Every non-control env value is rejected with `GATE_ENV_LEAK` if it
    contains a protected root, a forbidden secret sentinel, or the parent
    `AGENT_ENV_FILE` path. Path-like non-control keys (`HOME`,
    `XDG_CONFIG_HOME`, `CODEX_HOME`, `AGENT_ENV_FILE`, `AGENT_HITL_STORE`,
    `AGENT_LARK_INBOUND_INBOX_DIR`, `npm_config_cache`,
    `npm_config_userconfig`, `TMPDIR`, and any value that looks like an
    absolute path for a path-keyed env var) must resolve inside the sandbox;
    outside paths fail `GATE_ENV_LEAK`.
  - Tests in `test/release-gate-lib.test.mjs`: a fully built
    `sandboxEnv(..., { protectedRoots, network: true })` child env passes
    `assertIsolatedEnv` (control exemption works); a non-control value
    containing a protected root or secret sentinel fails `GATE_ENV_LEAK`; a
    path-like non-control value outside the sandbox fails; malformed control
    values (log outside sandbox, wrong protected-root set, arbitrary
    NODE_OPTIONS preload) fail.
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
    "blocked_accesses": 0,
    "invalidation": "none",
    "quiescent_prerequisite_met": true
  },
  "failures": []
}
```

- Stage `status` is one of `PASS`, `FAIL`, `SKIP`, `MANUAL_PENDING`,
  `ENV_INVALIDATED` (broad live-host root mutation under a non-quiescent
  host; report `ok:false`, exit `1`, rerun required).
- Failure entries `{ code, stage, message, detail? }`; codes are uppercase
  snake case prefixed by stage (`C4_*`, `C5_*`, …).
- `redactSecrets(text, secrets)` replaces sentinel values with
  `<redacted>`; report sanitizer also rejects absolute home prefixes other
  than tmp sandbox paths (replaces `os.homedir()` with `~`).
- `printReport(report, { json })` prints human lines or one JSON line.
- Exit code mapping lives in `run-gate.mjs`: `report.ok === false` → `1`
  (including `ENV_INVALIDATED`); usage errors → `2`. Report structure and
  field ordering are deterministic under the quiescent-host prerequisite;
  only timestamps/durations vary.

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

- `protectedRoots({ home, repoRoot, env })` builds the list and assigns each
  root a snapshot class:
  - **Gate-owned deterministic roots (`class:'gate'`)**: `path.join(repoRoot,
    '.loopx')`, `path.join(repoRoot, '.env')`, `path.join(repoRoot,
    '.runtime')`, plus the two explicit LoopX registry files
    `<repo>/.loopx/registry.json` and `~/.loopx/registry.global.json` which
    are also always checked explicitly. Mutation here is a deterministic
    product failure (`C10_HOST_MUTATED`, `invalidation:'gate'`).
  - **Broad live-host roots (`class:'environment'`, require quiescent
    exclusive host)**: `path.join(home, '.codex')`,
    `path.join(home, '.claude')`, `path.join(home, '.cursor')`,
    `path.join(home, '.config', 'agent-lark-ui')`,
    `path.join(home, 'Library', 'LaunchAgents')`,
    `path.join(home, 'Library', 'Launch' + 'Daemons')`,
    `path.join(home, '.config', 'systemd', 'user')`,
    `path.join(home, '.loopx')`, and, when set in the parent env before the
    gate starts (non-empty, trimmed), resolved paths of `AGENT_ENV_FILE`,
    `FEISHU_ENV_FILE`, `FEISHU_BRIDGE_ENV_FILE`, `AGENT_HITL_STORE`,
    `FEISHU_HITL_STORE`, `AGENT_LARK_INBOUND_INBOX_DIR` (file itself or
    directory root if directory). Any delta fails closed with
    `C10_ENVIRONMENT_MUTATED`, `invalidation:'environmental'`, stage status
    `ENV_INVALIDATED`, exit `1`, rerun required; it is environmental
    invalidation, not a deterministic product failure.
  Dedupe and sort; emit sanitized labels only (`~/.codex`, `<repo>/.loopx`).
- `takeSnapshot(roots)` → array of root records + `digest`. For each root
  `lstat`; if missing `{ path, exists: false }`. If present, recursively
  `readdirSync` sorted by name; entry `{ rel, type, size, mtimeMs, mode,
  sha256? }`; regular files `size <= 1048576` hashed with `createHash
  ('sha256')`; symlinks recorded without following; depth > 8 or read error
  → `{ truncated: true, errorCode }`; snapshot fails closed via
  `C10_SNAPSHOT_INCOMPLETE` when truncated. `digest = sha256(canonicalJSON)`.
- `diffSnapshots(before, after)` → `{ mutated: [{ root, rootClass, rel,
  change: 'added'|'removed'|'type'|'size'|'mtime'|'mode'|'sha256' }] }`;
  roots are reported by index + sanitized label and class, never full home
  paths. Report `quiescent_prerequisite_met` records the host-quiescence
  assertion prerequisite; `all-offline` PASS requires
  `before_digest === after_digest`, `blocked_accesses === 0`,
  `invalidation === 'none'`, and zero broad-root mutations.
- `host-guard.cjs` reads `GATE_PROTECTED_ROOTS` JSON and
  `GATE_HOST_ACCESS_LOG`. It patches the complete frozen path-keyed surface
  of `fs` and `node:fs/promises` (all present on Node v26.3.0; each patch is
  applied only when the runtime defines that function, so older supported
  Node versions (>=22) remain loadable):
  - `node:fs` path-keyed (69 functions): `access`/`accessSync`,
    `appendFile`/`appendFileSync`, `chmod`/`chmodSync`,
    `chown`/`chownSync`, `copyFile`/`copyFileSync`, `cp`/`cpSync`,
    `createReadStream`, `createWriteStream`, `exists`/`existsSync`,
    `glob`/`globSync`, `lchmod`/`lchmodSync`, `lchown`/`lchownSync`,
    `link`/`linkSync`, `lstat`/`lstatSync`, `lutimes`/`lutimesSync`,
    `mkdir`/`mkdirSync`, `mkdtemp`/`mkdtempSync`,
    `mkdtempDisposableSync`, `open`/`openSync`, `openAsBlob`,
    `opendir`/`opendirSync`, `readFile`/`readFileSync`,
    `readdir`/`readdirSync`, `readlink`/`readlinkSync`,
    `realpath`/`realpathSync`, `rename`/`renameSync`, `rm`/`rmSync`,
    `rmdir`/`rmdirSync`, `stat`/`statSync`, `statfs`/`statfsSync`,
    `symlink`/`symlinkSync`, `truncate`/`truncateSync`,
    `unlink`/`unlinkSync`, `unwatchFile`, `utimes`/`utimesSync`, `watch`,
    `watchFile`, `writeFile`/`writeFileSync`, plus the `.native` aliases
    `realpath.native` and `realpathSync.native`.
  - `node:fs/promises` path-keyed (32 functions): `access`, `appendFile`,
    `chmod`, `chown`, `copyFile`, `cp`, `glob`, `lchmod`, `lchown`, `link`,
    `lstat`, `lutimes`, `mkdir`, `mkdtemp`, `mkdtempDisposable`, `open`,
    `opendir`, `readFile`, `readdir`, `readlink`, `realpath`, `rename`, `rm`,
    `rmdir`, `stat`, `statfs`, `symlink`, `truncate`, `unlink`, `utimes`,
    `watch`, `writeFile`.
  - Frozen non-path-keyed `fs` function allowlist (33 functions):
    `Dir`, `Dirent`, `FileReadStream`, `FileWriteStream`, `ReadStream`,
    `Stats`, `Utf8Stream`, `WriteStream`, `_toUnixTimestamp`, and fd-based
    `close`/`closeSync`, `fchmod`/`fchmodSync`, `fchown`/`fchownSync`,
    `fdatasync`/`fdatasyncSync`, `fstat`/`fstatSync`, `fsync`/`fsyncSync`,
    `ftruncate`/`ftruncateSync`, `futimes`/`futimesSync`,
    `read`/`readSync`, `readv`/`readvSync`, `write`/`writeSync`,
    `writev`/`writevSync`. Non-function keys (`constants`, `promises` on
    `fs`; `constants` on `fs.promises`) are not patched.
  - Runtime parity reflection: on preload, enumerate `Object.keys(fs)` and
    `Object.keys(fs.promises)`; every function export must be either patched
    as path-keyed (frozen table) or in the frozen non-path allowlist,
    otherwise fail closed with `C10_HOST_GUARD_SURFACE_DRIFT`. This makes an
    omitted path-keyed API or a newly added runtime API a hard failure rather
    than a silent gap.
  - Path arguments of ordinary path-keyed APIs accept string, `Buffer`
    (decoded UTF-8), and `URL` (`file:` URLs via `fileURLToPath`);
    fd/`FileHandle` numbers/objects and non-path values pass through
    unpatched. Two-path calls (`rename`, `copyFile`, `cp`, `link`,
    `symlink`, `lchmod` is single-path) check both path arguments; for
    `symlink`, target resolves relative to the link's parent directory.
    `exists`/`existsSync`, `watch`/`watchFile`/`unwatchFile` are path-checked
    as well.
  - **Dedicated glob safety rule** for `glob`/`globSync`/`fs.promises.glob`
    (never routed through the generic path normalizer):
    - pattern container must be a non-empty `string` or non-empty
      `string[]` with every element a string; empty arrays, Buffer/URL
      patterns, and non-string elements fail closed
      `GATE_HOST_ACCESS_BLOCKED` before the original runs (no pass-through);
    - `options.cwd` (default `process.cwd()`) accepts only string or
      `file:` URL (`fileURLToPath`), resolves relative values with
      `path.resolve`, and fails closed if the lexical or canonical (saved
      `realpathSync`) base equals/is inside a protected root, or if any
      protected root equals/is inside that base (no descent into a
      protected child); invalid cwd types fail closed;
    - before invoking the original, fully expand brace alternatives
      (`{a,b}`, nested; bounded by `GLOB_BRACE_MAX_ALTERNATIVES = 256`;
      unbalanced/over-cap/unparseable fail closed) and validate every
      expanded pattern of every string[] element: reject absolute patterns
      (`path.isAbsolute`, leading `/`, drive/UNC), `\` or NUL, any `..`
      segment in any expanded branch (including `**/../protected/*`), and
      any normalized segment escaping base; `**` only as a complete
      relative path segment; wildcard syntax other than `*`, `?`, `[...]`,
      whole-segment `**` fails closed; validate `options.exclude` with the
      same rule when string/string[], other types fail closed;
    - pre-scan the resolved base with `lstat` (no symlink following),
      bounded by `GLOB_PRESCAN_MAX_ENTRIES = 4096` and
      `GLOB_PRESCAN_MAX_DEPTH = 8` (cap exceeded fails closed); if any
      symlink inside base resolves via saved `realpathSync` to/into a
      protected root, fail closed before invoking the original engine;
    - after the original returns, canonicalize every match with saved
      `realpathSync` and fail closed if it equals/is inside a protected
      root or resolves outside the normalized base; `globSync` validates
      before returning, callback `glob` validates before invoking the user
      callback (delivering Error `GATE_HOST_ACCESS_BLOCKED`, never
      matches), and `promises.glob` wraps its async iterator so each path
      is validated before yield; every rejection logs `{ api, path, ts }`
      (redacted path/pattern) and throws/delivers/rejects
      `GATE_HOST_ACCESS_BLOCKED`; static/type/cwd/pre-scan violations call
      the original zero times.
- Path matching in `host-guard.cjs` canonicalizes against symlink aliases:
  save original unwrapped `realpathSync`/`appendFileSync` before patching;
  resolve each path argument with `path.resolve`, walk to nearest existing
  ancestor, resolve that ancestor with original `realpathSync`, append
  remaining segments, and block if either lexical-resolved or canonical-real
  path equals/is inside a canonicalized protected root. Non-existent paths
  with no existing ancestor use `path.resolve` normalization. This prevents
  a symlink inside the sandbox from aliasing a protected root. On block,
  append `{ api, path, ts }` (redacted path only; never file contents) to
  `GATE_HOST_ACCESS_LOG` using the saved original `appendFileSync`, then
  throw `Error` with `code = 'GATE_HOST_ACCESS_BLOCKED'`. The log lives in
  the sandbox and is not exposed in the report; the report records only
  count and API names.
- Enforceable scope is documented: the preload covers Node children,
  including `npm` (a Node.js program that honors `NODE_OPTIONS=--require`;
  verified with a marker file on npm 11.16.0). Native binaries and shells do
  not load it; `codex` is a native Rust binary and relies on sandbox
  isolation plus C10 snapshot invariants. Tests include the runtime parity
  reflection test (`C10_HOST_GUARD_SURFACE_DRIFT` on synthetic drift), and
  positive plus negative coverage for `appendFileSync`/`appendFile`/
  `fs.promises.appendFile`, `chmod`, `truncate`, `rmdir`, `cp`, `symlink`,
  `realpath`, `readlink`, symlink-alias bypasses, `fs.lutimesSync` and
  `fs.promises.lutimes`, `fs.openAsBlob`, `fs.statfsSync`,
  `fs.watch`/`fs.watchFile`/`fs.unwatchFile`, `fs.exists`/`fs.existsSync`,
  `fs.mkdtempDisposableSync` (when present), `.native` aliases,
  `Buffer`/`URL` path inputs, and allowed sandbox paths. Glob tests include
  positive sandbox-only string/string[]/brace/`**` patterns and negative
  vectors: string-array absolute pattern, brace alternatives with one
  protected branch, `**/../protected/*`, relative `options.cwd` resolving
  into/equal/ancestor-or-descendant of a protected root, non-string/empty
  pattern, invalid exclude, a sandbox symlink pointing into a protected
  root blocked by pre-scan before original invocation (spy asserts zero
  original calls), and post-match canonical violation blocked for
  `globSync`, callback `glob`, and the `fs.promises.glob` async iterator.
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
   line equals `#!/usr/bin/env -S node --`; `files` deep-equals the exact
   10-entry array `["src","bin","docs","examples","skills","CHANGELOG.md",
   "README.md","LICENSE",".env.example","!docs/releases/v1.0.0.md"]`;
   `exports` deep-equals baseline object; dependency maps; scripts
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
   - `files[].path` values sorted unique; required list of baseline entries
     (including historical release notes `docs/releases/v0.6.0.md`–
     `docs/releases/v0.9.2.md`); `docs/release-process.md` is required in the
     packed manifest whenever it exists in the working tree (absent is valid
     only before W4-T11; from W4-T11 `release-docs` requires the file and its
     sections, and if the file exists but is missing from the pack, C1 fails
     `PACK_REQUIRED_MISSING`); `docs/releases/v1.0.0.md` is never required
     and must always be absent from the pack; allowed prefixes; forbidden
     patterns. Entry-count pin is deterministic:
     `entryCount === files.length && files.length > 0` (baseline 115; 116
     after W4-T11 adds `docs/release-process.md`; never hard-coded);
     mismatch fails `PACK_ENTRY_COUNT_MISMATCH`. Exact
     `docs/releases/v1.0.0.md` in `files[]` fails `PACK_EVIDENCE_INCLUDED`
     (it is excluded from the immutable npm tarball even though present in
     the repository); missing any required baseline entry or a
     working-tree-present `docs/release-process.md` fails
     `PACK_REQUIRED_MISSING`.
   - Size ceilings: `size <= 786432`, `unpackedSize <= 3145728`.
   - Every `bin` target is present in packed paths; every `exports` target
     present; every `files` prefix contributes at least one entry (the
     negation entry is an exclusion directive, not a prefix requirement).
   - `skills/agent-lark-ui/references/*.json` count equals 9 and names
     equal the working-tree files under that directory; `SKILL.md` present.
   - Current release notes file existence (`docs/releases/v1.0.0.md` in the
     working tree) is a C2 version-guard assertion, not a packed entry.
3. **Packed file contents (`CONTENT-*`)** — read working-tree files for
   each packed path (no extraction needed; pack sources come from root):
   - `.env.example`: parse `KEY=VALUE` lines; require empty or placeholder
     values for `LARK_APP_ID`, `LARK_APP_SECRET`, `FEISHU_APP_ID`,
     `FEISHU_APP_SECRET`, `AGENT_WEBHOOK_URL`, `FEISHU_CHAT_ID`,
     `LARK_CHAT_ID`; reject `oc_[0-9a-f]{16,}` and `ou_[0-9a-f]{16,}` and
     `cli_[0-9a-f]{12,}` patterns anywhere; reject `secret` assignments
     that are not empty.
   - Secret-prefix scan over packed text files (`.md`, `.json`, `.mjs`,
     `.env.example`): do not add noisy generic patterns and do not call the
     repo-wide, non-importable `check-leaks.mjs`. Implement a narrow scan:
     lines matching `/(LARK_APP_SECRET|FEISHU_APP_SECRET)\s*=\s*\S+/`
     outside `.env.example` comments are findings; `Authorization: Bearer
     <long>` in docs/examples; real-looking `cli_[a-f0-9]{16}` app ids;
     real-looking `oc_[a-f0-9]{20,}`; absolute host home prefixes must be
     assembled from fragments exactly like `scripts/check-leaks.mjs` does,
     never written literally, so the guard itself passes `check-leaks.mjs`.
     Implementation copies the fragment-composition technique from
     `scripts/check-leaks.mjs` to avoid the leak guard flagging the guard.
   - `package.json` inside packed paths: version matches; `files`/`bin`
     unchanged.

### 3.3 Unit tests (`test/tarball-hygiene-guard.test.mjs`)

- Synthetic temp root builder creating a minimal valid package and pack
  JSON fixture (derived from current repo shape, without invoking npm).
- Each check has a positive case and a negative case: missing `.env.example`
  in files, wrong `files` array missing the v1.0.0 negation, extra `test/`
  path in pack, forbidden `specs/x.md`, packed `docs/releases/v1.0.0.md`
  (`PACK_EVIDENCE_INCLUDED`), missing historical
  `docs/releases/v0.9.2.md` from pack, `entryCount !== files.length`
  (`PACK_ENTRY_COUNT_MISMATCH`), size overflow, wrong bin mode/shebang,
  extra dependency, `private: true`, `publishConfig` present, working-tree
  `docs/releases/v1.0.0.md` absent from pack being valid for C1,
  `docs/release-process.md` absent from both working tree and pack being
  valid before W4-T11, working-tree-present `docs/release-process.md`
  absent from pack failing `PACK_REQUIRED_MISSING`, stale `.env.example`
  chat id, hard-coded secret in packed doc.
- A real-repo smoke test (`runGuard({ root: repoRoot, packJson: ... })`,
  skipped only if npm is unavailable) runs metadata checks against the
  actual repository `package.json` and asserts `ok` for the file-level
  checks without hard-coding `1.0.0`; at the atomic W4-T2/W4-T3/W4-T4
  boundary the real-repo pack check passes at `1.0.0` with
  `docs/release-process.md` absent and `docs/releases/v1.0.0.md` excluded.
  The full pack check runs via `npm run check:tarball` in gates.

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
    headings listed in §13.2 of this design; otherwise title check only).
  - `VERSION_DOC_STALE` (for `version` compare with `0.9.2` baseline
    semantics: each user doc README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING
    must contain `v${version}`; must not contain `not yet published on the
    npm registry`; must not contain any other `v\d+\.\d+\.\d+` token except
    the dynamic allowlist `v${version}` derived from `version`; occurrences
    of `v0.9.2` fail). Exempt paths: `CHANGELOG.md`, `docs/releases/**`,
    `specs/**`.
  - `VERSION_TEST_LITERAL_STALE` (scan all `test/*.mjs`; any literal
    occurrence matching `/0\.9\.2/` fails with sorted `{ file, line }`
    findings). After the atomic W4-T2/W4-T3/W4-T4 commit the 17 baseline
    occurrences across 7 files are zero. Other fixture versions (for example `0.1.0`, `2.3.4`)
    are allowed; release-version assertions derive from package.json or use
    `1.0.0`.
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

### 4.2 Release-prep change matrix (W4-T2 + W4-T3 + W4-T4 atomic commit)

`W4-T2`, `W4-T3`, and `W4-T4` are one atomic commit boundary: no commit
applying only one task is valid, and post-commit `check:tarball`,
`check:version`, `check:links`, `check:docs-onboarding`, and `gate:release`
all have existing script targets and are green. The same commit lands
`package.json` scripts/files/version metadata, all four guard script
targets (`run-gate.mjs` from W4-T1, plus `tarball-hygiene-guard.mjs`,
`version-consistency-guard.mjs`, `docs-link-guard.mjs`), and
`test/cli-unified.test.mjs` `PKG.scripts`/`PKG.files`/version/docs
assertion updates.

| File | Change | Exact expectation |
| --- | --- | --- |
| `package.json` | `version` | `"0.9.2"` → `"1.0.0"` (same atomic commit as scripts/files metadata in W4-T2) |
| `package-lock.json` | `version`, `packages[""].version` | both `"1.0.0"`; dependency resolved/integrity entries untouched |
| `src/mcp-server.mjs` | line 140 | `export const MCP_SERVER_VERSION = '1.0.0';` only |
| `CHANGELOG.md` | insert under `## Unreleased` | `## [1.0.0] - <release date>` with Why paragraph and What subsection; leave `## Unreleased` empty or with no `[1.0.0]` duplicate; historical sections untouched |
| `docs/releases/v1.0.0.md` | new | per §9; excluded from npm tarball by W4-T2 `files` negation; structural shell with `<!-- W4-T12:PENDING -->` markers in W4-T11, automated evidence populated in W4-T12, C9 pending until owner |
| `test/cli-unified.test.mjs` | `PKG.version` assertions at :75, :206, :256 | dynamic (`readPackageVersion()` / `PKG.version`) or `'1.0.0'`; README tarball assertions updated to `v1.0.0` or registry lines per §5; `PKG.scripts`/`PKG.files` metadata and version/docs assertions updated in the same atomic commit |
| `test/mcp-inbound-inbox.test.mjs` | `:119` | fake package fixture version `'1.0.0'` or omitted |
| `test/cli-config-precedence.test.mjs` | `:310` | expected version derived or `'1.0.0'` |
| `test/cli-setup.test.mjs` | `:47` | fake package root version `'1.0.0'`; the fixture version is not asserted by `mcp_command` checks, update it to stay consistent |
| `test/cli-onboarding.test.mjs` | `:43`, `:139` | `makePkgRoot` default version `'1.0.0'` and doctor `package_version` expectation |
| `test/security-external-template.test.mjs` | `:498`, `:509`, `:510`, `:511` | assert `pkg.version` / `lock.version` / `MCP_SERVER_VERSION` equal current version or `'1.0.0'` |
| `test/user-docs-onboarding-guard.test.mjs` | `:1100`, `:1109`, `:1117`, `:1225`, `:1227` and fixtures | published-era fixtures; version-derived `1.0.0` (see §5.3) |

`VERSION_TEST_LITERAL_STALE` fails any `0.9.2` literal remaining in
`test/*.mjs` after release-prep; all 17 baseline occurrences are removed.
Arbitrary non-stale fixture versions remain allowed for generic tests;
release assertions derive the package version or expect `1.0.0`.

## 5. C3 — User docs and anti-drift guard design

### 5.1 Documentation change matrix (exact content contracts)

| File | Required changes |
| --- | --- |
| `README.md` | `## Install (before v1.0.0)` → `## Install`; primary commands: `npm install -g agent-lark-ui` and `npx --yes --package agent-lark-ui -- agent-lark-ui doctor`; keep Node.js 26+ `--` note; keep `https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.0.0.tar.gz` as fallback (npx/global from tarball), clone `git clone --branch v1.0.0 ...`; remove "not yet published on the npm registry" and "Registry install is planned for `v1.0.0`"; `## What ships in v0.9.2` → `## What ships in v1.0.0`; `## Current limitations (v0.9.2)` → `## Current limitations (v1.0.0)` with "Not on npm yet" removed and remaining limitations preserved; zero internal vocabulary tokens; keep required tokens from onboarding guard (terms/templates/bins/docs paths/`allow_input: false`/`MISSING_REQUIRED_EVIDENCE`/`scrub`/`AGENT_LARK_DEFAULT_TITLE`/`通知` and permissions links). |
| `docs/QUICKSTART.md` | Registry-first install section; tarball fallback for `v1.0.0`; `## Current limitations (v1.0.0)`; remove "Not on npm yet"; keep real limitations bullets; troubleshooting npx examples updated to registry or `v1.0.0`; heading order required by onboarding guard preserved. |
| `docs/INTEGRATIONS.md` | Install lines updated (`npm install -g agent-lark-ui`, `npx --yes --package agent-lark-ui -- ...`); tarball fallback `v1.0.0`; `$(npm root -g)/agent-lark-ui/skills/agent-lark-ui` remains; inbound/MCP/skill/bridge content unchanged except version strings. |
| `docs/AGENT-ONBOARDING.md` | Step 10 becomes `State the v1.0.0 limits` with published-state text; safety rule updated to registry install containing the literal `npm install -g agent-lark-ui` + tarball fallback (satisfies `ONBOARDING_PHRASES`); expected outputs version `1.0.0`; remove baseline unpublished phrases "not yet published on the npm registry" and "registry installation is planned for `v1.0.0`"; do not mention Wave 3.6 features as shipped. |
| `skills/agent-lark-ui/SKILL.md` | Unchanged (no version literal; line count 35–50 locked). |
| `docs/protocol.md`, `docs/card-previews.md` | Unchanged unless a link or reference to `v0.9.2` install exists (baseline grep zero matches; keep zero). |
| `docs/permissions/*.json` | Unchanged. |
| `docs/release-process.md`, `docs/releases/v1.0.0.md` | New; see §11–§12. |

### 5.2 `scripts/user-docs-onboarding-guard.mjs` changes

All constants become version-derived from `package.json#version`. All 22
baseline `RULES` IDs are retained unchanged; one new ID
`R2_UNPUBLISHED_CLAIM` is appended, so `RULES` has exactly 23 entries.
Actual baseline IDs referenced here are `R2_LIMITATIONS_MISSING` (missing
limitations heading or missing limitation tokens), `R2_TOKEN_MISSING`
(missing `ONBOARDING_PHRASES` phrase or required doc tokens),
`R2_TERM_MISSING` (README terminology terms), `R3_REGISTRY_INSTALL`,
`R6_VERSION_DRIFT` (version allowlist), `R5_PACKAGING` (`.env.example` in
files, no `specs/`), and `R7_NPM_SCRIPT` (exact
`scripts["check:docs-onboarding"]`).

- `LIMITATIONS_HEADING` is ``## Current limitations (v${version})`` and the
  matching entry in `QUICKSTART_HEADINGS` replaces the baseline `v0.9.1`
  literal. Heading failure emits existing `R2_LIMITATIONS_MISSING`.
- `LIMITATION_TOKENS` final array (8 tokens, exact):
  ``[`v${version}`, 'agent-lark-bridge', 'AGENT_WEBHOOK_URL',
  'wait_for_decision', 'FEISHU_CHAT_ID', '--chat-id', 'FEISHU_DOMAIN',
  'open.feishu.cn']``. The baseline unpublished phrase is removed and the
  baseline literal `v1.0.0` token becomes the dynamic `v${version}` token;
  no install-copy tokens (`npm install -g agent-lark-ui`, `inbox ack`,
  etc.) are required inside limitations sections. Baseline README/QUICKSTART
  limitations contain the remaining tokens after the unpublished
  bullet/heading is updated. Missing heading or token emits existing
  `R2_LIMITATIONS_MISSING`.
- `ONBOARDING_PHRASES` final array (5 phrases, case-insensitive substring
  checks in `docs/AGENT-ONBOARDING.md`, exact):
  ``['never echo', 'explicit confirmation', 'npm install -g agent-lark-ui',
  `v${version}`, 'FEISHU_DOMAIN']``. Missing phrase emits existing
  `R2_TOKEN_MISSING`.
- `PUBLISHED_ERA_FORBIDDEN` final array (case-insensitive scan over the
  four user docs, exact): `['not yet published on the npm registry',
  'registry install is planned', 'registry installation is planned',
  'not on npm yet']`. Any match fails new `R2_UNPUBLISHED_CLAIM` with sorted
  `{ file, line, phrase }`. Scoped to the four user docs only so historical
  `docs/releases/v0.9.2.md` stays valid.
- `REGISTRY_INSTALL_PATTERN = /\bnpm\s+install\s+(?:-g\s+)?agent-lark-ui\b/`.
  Each of the four user docs (README, QUICKSTART, INTEGRATIONS,
  AGENT-ONBOARDING) must contain at least one line matching that pattern or
  `/\bnpx\s+--yes\s+--package\s+agent-lark-ui\s+--\b/`; missing fails
  existing `R3_REGISTRY_INSTALL`. Per-line `v1.0.0` annotation is no longer
  required; stale version tokens fail `R6_VERSION_DRIFT`.
- Version token allowlist is ``new Set([`v${version}`])``; any other
  `v\d+\.\d+\.\d+` token in the four user docs fails existing
  `R6_VERSION_DRIFT`.
- `TARBALL_BASE` stays; tarball URL checks require `v${version}`
  (`R3_TARBALL_URL` in README/QUICKSTART, `R2_TOKEN_MISSING` in
  INTEGRATIONS/AGENT-ONBOARDING).
- Static hygiene forbidden markers keep the same fragment-composed
  patterns as `check-leaks.mjs` (no literal forbidden words in guard
  source).
- R1 required files/schema/scope checks, R5 packaging, and R7 script exact
  string are unchanged.
- Final count is 23, asserted by a test locking `RULES` IDs; Phase 1
  `05-evidence.md`/release notes record the final count (Phase 0 makes no
  code change).

### 5.3 Onboarding guard test updates

`test/user-docs-onboarding-guard.test.mjs` builds synthetic docs fixtures
mirroring the published era:
- base fixture version read from fixture `package.json` (published-era
  fixtures use `1.0.0`) with matching headings
  `## Current limitations (v1.0.0)`, registry install lines, no unpublished
  phrase, `ONBOARDING_PHRASES` including `npm install -g agent-lark-ui`, and
  all 8 `LIMITATION_TOKENS`.
- new negative cases: each of the 4 `PUBLISHED_ERA_FORBIDDEN` phrases in
  README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING →
  `R2_UNPUBLISHED_CLAIM`; `v0.9.2` install command/token in README →
  `R6_VERSION_DRIFT`; `v0.9.1` limitations heading → `R2_LIMITATIONS_MISSING`;
  missing registry install line in any of the four docs →
  `R3_REGISTRY_INSTALL`; tarball URL with old version → failure; missing
  `npm install -g agent-lark-ui` in AGENT-ONBOARDING → `R2_TOKEN_MISSING`;
  missing any `LIMITATION_TOKENS` entry → `R2_LIMITATIONS_MISSING`; exact
  23-rule `RULES` ID/count lock.
- existing positive fixtures updated with version-derived/`1.0.0` content;
  zero baseline negative tests removed.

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
  ├─ assert installed tree has no test/, specs/, scripts/, package-lock.json, docs/releases/v1.0.0.md
  ├─ assert 7 bin shims + 7 bin targets (mode 0755)
  ├─ for each bin: shim --version, node <target> --version  → `${version}\n`
  ├─ for each bin: --help → exit 0, non-empty usage
  ├─ npm ls --prefix <root>/project --omit=dev --json → exit 0, no problems
  └─ cleanup() unless --keep
```

- All child processes get `sandboxEnv(sandbox, { network: false,
  protectedRoots })` and pass `assertIsolatedEnv`; npm is a Node.js program
  so it loads the host-guard preload via `NODE_OPTIONS=--require`
  (verified), while the only allowed external interaction is npm's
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
| `doctor_local` | `agent-lark-ui doctor --env-file <env> --json` | exit 0; JSON keys `ok,version,env_file,store_path,checks`, `ok:true`; 9 checks exact order/statuses `node_version:ok`, `package_version:ok`, `env_file:ok`, `app_id:ok`, `app_secret:ok`, `chat_id_default:ok`, `hitl_store:warn`, `store_writable:ok`, `webhook_url:ok`; `token_probe` absent; sentinel not echoed; store dir/file absent |
| `templates_list` | `agent-lark-send --list-templates --json` | exit 0; JSON keys `ok,templates`; `ok:true`; 8 built-in names |
| `template_schema` | `agent-lark-send --template pr-review --schema` | exit 0; bare JSON keys `template,schema_version,json_schema,minimal_example` (no `ok` envelope); `template:'pr-review'`, `schema_version:'1.0'` |
| `blocks_schema` | `agent-lark-send --blocks-schema` | exit 0; bare JSON Schema keys `$schema,$id,title,description,type,maxItems,items,$defs` (no `ok` envelope); `$schema` draft 2020-12, `$id` ends `/schemas/blocks-v1.json`, `type:'array'` |
| `send_pr_review_dry_run` | `agent-lark-send --template pr-review --request <packageDir>/examples/pr-review-request.json --dry-run --json` | exit 0; JSON keys `ok,dry_run,request_id,card_schema,template,blocks,card`; `ok:true`, `dry_run:true`, `card_schema:'2.0'`, `template:'pr-review'`, non-empty `blocks`, `card.schema:'2.0'`; no `message_id` |
| `send_release_approval_dry_run` | `agent-lark-send --template release-approval --request <packageDir>/examples/release-approval-request.json --dry-run --json` | exit 0; same exact keys; `template:'release-approval'`, `card_schema:'2.0'`, non-empty `blocks`, `card.schema:'2.0'`; no `message_id` (`--template` mandatory) |
| `reply_card_dry_run` | `agent-lark-reply --format card --title "Offline smoke" --text "Hello" --dry-run --json` | exit 0; keys `ok,dry_run,target,format,chunks,warnings,card_schema,payloads`; `ok:true`, `dry_run:true`, `target:null`, `format:'card'`, `chunks:1`, `card_schema:'2.0'`; `payloads[0].msg_type:'interactive'` and `JSON.parse(payloads[0].content).schema === '2.0'` |
| `table_dry_run` | `agent-lark-table --table <packageDir>/examples/table-native-metrics.json --dry-run --json` | exit 0; keys `ok,dry_run,mode,requested_mode,table,target,card_schema,card,message`; `ok:true`, `dry_run:true`, `mode:'native_table'`, `requested_mode:'auto'`, `target:null`, `card_schema:'2.0'`, `card.schema:'2.0'` |
| `validation_structured` | write temp `{"request_id":"req_gate_invalid"}`; `agent-lark-send --template pr-review --request <tmp> --dry-run --json` | exit 2; stdout JSON exact keys `ok,code,template,missing`; `ok:false`, `code:'MISSING_REQUIRED_EVIDENCE'`, `template:'pr-review'`, `missing` non-empty array of `{field,why,hint}`; stderr one line matching `agent-lark-send: template "pr-review" validation failed (MISSING_REQUIRED_EVIDENCE).`; no stack trace; sentinel absent |
| `store_readback` | generated harness `node <sandbox>/lib/store-harness.mjs <packageDir> <store>` + `agent-lark-send --outbox-status --store <store> --json` + `agent-lark-send --metrics --store <store> --json` | harness dynamically imports `<packageDir>/src/index.mjs` (public export `.`), calls `normalizeDecisionRequest({request_id:'req_gate_c5',source_bot:'release-gate',kind:'approval',title:'Offline smoke',summary:'Offline store readback'})`, `new HitlRequestStore({filePath: <store>})`, `register(req,{})`, asserts `get` `status:'pending'`; then `resolve('req_gate_c5', {choice_id:'approve',choice_label:'Approve',input_text:'',operator_id:'ou_gate_sentinel',resolved_at:'2026-12-21T00:00:00.000Z',event_id:'evt_gate_sentinel'})`, asserts `get` `status:'resolved'`, `decision_resolved:true`; CLI commands exit 0 with JSON and read same store |
| `network_zero` | inspect `GATE_NETWORK_LOG` | file absent or 0 lines; any line → `C5_NETWORK_ATTEMPTED` |
| `secret_zero` | scan all stdout/stderr | none of the sentinel values appear |

- `validation_structured` asserts the observed template-validation shape
  above; it does not assert raw `DecisionRequest` structured errors (raw
  invalid requests exit 2 with stderr only, no JSON).
- `store-harness.mjs` is generated into the sandbox from a string inside
  the check module (not repo file) and uses only public `src/index.mjs`
  exports named in `00-context.md` §2.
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
| `doctor_missing_env` | `agent-lark-ui doctor --env-file <sandbox>/missing.env --json` | exit 2; stdout exactly empty (no JSON/checks); stderr single line `agent-lark-ui doctor: Env file not found: <path>`; no sentinel; store path absent; mismatch → `C6_DOCTOR_CONFIG_ERROR` |
| `doctor_unconfigured_env` | write empty `<sandbox>/empty.env`; `agent-lark-ui doctor --env-file <sandbox>/empty.env --json` | exit 1; JSON exact keys `ok,version,env_file,store_path,checks`, `ok:false`; 9 checks exact order/statuses `node_version:ok`, `package_version:ok`, `env_file:ok`, `app_id:fail`, `app_secret:fail`, `chat_id_default:warn`, `hitl_store:warn`, `store_writable:ok`, `webhook_url:warn`; `token_probe` absent; zero writes; mismatch → `C6_DOCTOR_CONTRACT_MISMATCH` |
| `init_create` | `agent-lark-ui init --env-file <sandbox HOME>/.config/agent-lark-ui/.env --app-id ... --app-secret ... --chat-id ... --webhook-url ... --json` | exit 0; file exists mode `0600`; parent dir mode `0700`; keys present; secret/webhook token absent from stdout+stderr |
| `init_refuse_existing` | same init without `--force` | exit 1; JSON `code:'ENV_FILE_EXISTS'`; bytes + mtime unchanged |
| `init_dry_run` | `... init --dry-run --force --json` with changed app id | exit 0; file bytes unchanged; secret absent |
| `init_force` | `... init --force --json` with changed app id | exit 0; file updated, mode `0600`; new id present; secret absent |
| `doctor_ok` | `agent-lark-ui doctor --env-file <env> --json` | exit 0; JSON exact keys `ok,version,env_file,store_path,checks`, `ok:true`; same 9 checks exact order/statuses `node_version:ok`, `package_version:ok`, `env_file:ok`, `app_id:ok`, `app_secret:ok`, `chat_id_default:ok`, `hitl_store:warn`, `store_writable:ok`, `webhook_url:ok`; `token_probe` absent; store file/dir absent (zero writes; violation → `C6_DOCTOR_WROTE_STORE`); sentinel absent |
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
- C6 failure codes: `C6_DOCTOR_CONFIG_ERROR`,
  `C6_DOCTOR_CONTRACT_MISMATCH`, `C6_DOCTOR_WROTE_STORE`, `C6_INIT_FAILED`,
  `C6_SETUP_FAILED`, `C6_SKILL_COPY_MISMATCH`, `C6_SECRET_ECHOED`,
  `C6_PATH_ESCAPED`.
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
     (The check validates against a frozen list in the check file so a
     schema regression is caught even if code changes; it may import
     `MCP_SERVER_NAME`/`MCP_TOOLS` from repo for order but must assert the
     frozen names and constraints explicitly. Values are duplicated
     intentionally in the release check and update only with an ADR.)
  3. `list_decision_templates`, `get_decision_template_schema` (valid +
     `UNKNOWN_TEMPLATE`), `get_ui_blocks_schema`.
  4. `send_decision_card` dry-run with the canonical `input` property:
     `{ template: 'pr-review', input: <examples/pr-review-request.json JSON>,
     dry_run: true, store_path }` (only `input`; the `request` alias is not
     used). Assert `isError:false`, `payload.ok:true`,
     `payload.dry_run:true`, `payload.card_schema:'2.0'`, `payload.card`
     object, `payload.request_id` present, no `message_id`; store
     absent/unchanged. Invalid input: `{ template:'pr-review', input:{},
     dry_run:true }` → `isError:true`, payload exact keys
     `ok,code,template,missing` with `ok:false`,
     `code:'MISSING_REQUIRED_EVIDENCE'`, `template:'pr-review'`, non-empty
     `missing` array of `{field,why,hint}`; zero writes, no stack trace.
  5. `get_decision_metrics` `{ store_path }` → payload keys; invalid
     `{ since: 'bad-time', reconcile: true }` → `INVALID_TOOL_ARGUMENTS`,
     store unchanged.
  6. `wait_for_decision` (all four cases required):
     - missing: `{ request_id:'req_gate_missing', store_path, timeout_ms:0 }`
       → `isError:false`, `ok:false`, `code:'NOT_FOUND'`, `found:false`,
       `timed_out:false`, null status fields present;
     - pending: generated harness using installed package public
       `HitlRequestStore` + `normalizeDecisionRequest` registers
       `req_gate_pending`, then call with `timeout_ms: 100,
       poll_interval_ms: 10` → `ok:true`, `timed_out:true`,
       `code:'TIMEOUT'`, `found:true`, `status:'pending'`;
     - resolved terminal (mandatory, not conditional): harness normalizes
       `{request_id:'req_gate_resolved',source_bot:'release-gate',
       kind:'approval',title:'Gate',summary:'Resolved seed'}`,
       `store.register(req,{})`, `store.resolve('req_gate_resolved',{
       choice_id:'approve',choice_label:'Approve',input_text:'',
       operator_id:'ou_gate_sentinel',
       resolved_at:'2026-12-21T00:00:00.000Z',
       event_id:'evt_gate_sentinel'})`; call
       `{ request_id:'req_gate_resolved', store_path, timeout_ms:0 }` →
       `isError:false`; payload keys include `ok,found,request_id,status,
       decision_resolved,resolution,timed_out,expired,waited_ms,poll_count`;
       assert `ok:true`, `found:true`, `timed_out:false`, `expired:false`,
       `status:'resolved'`, `decision_resolved:true`,
       `resolution.choice_id === 'approve'`;
     - invalid args `{ request_id:'x', timeout_ms:-1, store_path }` →
       `INVALID_TOOL_ARGUMENTS`.
  7. Inbox unconfigured: `peek_inbound_inbox {}`,
     `claim_inbound_batch {}`, `ack_inbound_messages { message_ids:
     ['om_gate_sentinel'] }` → `INBOX_NOT_CONFIGURED`; no inbox dir
     created.
  8. Close session A; assert network log empty; sentinel absent.
- Session B: same with `AGENT_LARK_INBOUND_INBOX_DIR=<sandbox>/inbox`:
  - Harness uses installed package public `createInboundInbox({ dir, now:
    () => t0, ackTimeoutMs: 60000, scrubber: (t) => String(t) })`; enqueues
    two enrichment-ready records (pending enqueued records are preview-only
    and not claimable): record 1 `{ message_id:'om_gate_0001',
    chat_id:'oc_gate_sentinel_0001', chat_type:'p2p',
    sender_open_id:'ou_gate_sentinel', message_type:'text', text:'gate one' }`
    and record 2 `{ message_id:'om_gate_0002',
    chat_id:'oc_gate_sentinel_0002', chat_type:'p2p',
    sender_open_id:'ou_gate_sentinel', message_type:'text', text:'gate two' }`.
    For each: `enqueue(record)` → `claimEnrichment(message_id,{at:t0})` →
    `completeEnrichment(message_id,{text:record.text,at:t0})`. With default
    `batchByRoot=false`, distinct chats form two claimable groups sorted by
    chat id (`oc_gate_sentinel_0001` first). Capture baseline inbox bytes.
  - Step 1 `peek_inbound_inbox { limit: 50 }` → `ok:true`, `configured:true`,
    `mode:'peek'`, `total_batches:2`, `truncated:false`; batch fields
    `chat_id,batch_id,state,claimable,message_ids,message_count,records`;
    each `state:'received'`, `claimable:true`, singleton `message_ids`
    (`om_gate_0001` / `om_gate_0002`), `message_count:1`; bytes unchanged.
  - Step 2 `claim_inbound_batch { limit: 1 }` → `ok:true`, `mode:'claim'`,
    `claimed_count:1`, one batch for chat `oc_gate_sentinel_0001`, records
    containing `om_gate_0001`, non-empty `lease_id`, `lease_expires_at`;
    record `in_flight` on disk.
  - Step 3 wrong lease while `in_flight`: `ack_inbound_messages {
    message_ids:['om_gate_0001'], lease_id:'wrong-lease' }` →
    `isError:true`, `ok:false`, `acked:[]`,
    `in_flight:['om_gate_0001']`,
    `errors:[{message_id:'om_gate_0001',code:'INBOX_LEASE_MISMATCH'}]`;
    record remains `in_flight`, bytes unchanged.
  - Step 4 correct lease ack: `ack_inbound_messages {
    message_ids:['om_gate_0001'], lease_id:<claimed lease> }` →
    `isError:false`, `ok:true`, `mode:'ack'`, `configured:true`,
    `acked:['om_gate_0001']`, `errors:[]`, state `acked`.
  - Step 5 re-ack without lease: `ack_inbound_messages {
    message_ids:['om_gate_0001'] }` → `isError:false`, `ok:true`,
    `acked:[]`, `already_acked:['om_gate_0001']`, `errors:[]`; idempotent,
    bytes unchanged.
  - Step 6 second `claim_inbound_batch { limit: 1 }` → `claimed_count:1`,
    one batch for chat `oc_gate_sentinel_0002`, records containing
    `om_gate_0002`, new lease; ack with correct lease → `ok:true`,
    `acked:['om_gate_0002']`.
  - Step 7 `peek_inbound_inbox { limit: 50 }` → `ok:true`,
    `total_batches:0`, `batches:[]`, `truncated:false`.
  - Step 8 invalid limits: `peek_inbound_inbox { limit: 0 }` and
    `{ limit: 501 }`, `claim_inbound_batch { limit: 0 }` → `isError:true`,
    `ok:false`, `code:'INVALID_TOOL_ARGUMENTS'`, `tool` matches invoked
    tool, `errors[].path === 'arguments.limit'`, `errors[].why` includes
    the documented 1..500 / 1..50 bound; zero disk writes (bytes unchanged).
  - Step 9 ack results include envelope fields
    `ok,acked,already_acked,received,in_flight,dead_letter,unknown,errors`;
    close session; network log empty; sentinel absent.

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
- `codex` is a native Rust executable and does not load Node preloads
  (`NODE_OPTIONS=--require`); C8 relies on sandbox isolation and C10
  snapshot/host-guard invariants. Node children (including `npm`, which is
  a Node.js program and honors `NODE_OPTIONS=--require`) are covered by the
  host-guard and network-block preloads.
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
  - Checkpoint 4 accounting: bridge_dispatched_unique_count=<int>, manual_cli_claimed_count=<int>, manual_mcp_claimed_count=<int>, acked_count=<int>, dead_letter=0, final_peek_total_batches=0
  - Sanitization confirmation: no credentials, chat ids, user ids, or message ids recorded
  <!-- C9-SIGNOFF:END -->
  ```
- Validation: all four checkpoints `PASS`; 64-hex SHA-256; 40-hex commit;
  ISO date; N integer ≥1; aggregate accounting fields present with
  non-negative integers satisfying
  `bridge_dispatched_unique_count + manual_cli_claimed_count +
  manual_mcp_claimed_count === acked_count === N`, `dead_letter=0`, and
  `final_peek_total_batches=0`; block contains no token matching secret patterns
  (`cli_[0-9a-f]{12,}`, `oc_[0-9a-f]{12,}`, `ou_[0-9a-f]{12,}`,
  `om_[0-9a-f]{12,}`, `secret-sentinel`, `Bearer `, `https://open.feishu.cn/open-apis/bot/v2/hook/`),
  no absolute host paths.
- CLI flags: `--root`, `--json`, `--final` (missing/PENDING block fails
  `C9_EVIDENCE_PENDING`; when absent and `--final` is not set the stage
  reports `MANUAL_PENDING`, and `all-offline` exits 0),
  `--expect-tarball-sha256 <64hex>` (mismatch with block fails
  `C9_TARBALL_SHA_MISMATCH`), `--expect-source-commit <40hex>` (optional;
  mismatch fails `C9_COMMIT_MISMATCH`).
- Immutable-artifact assertions in `c9-evidence.mjs`:
  - Block's `Tarball source commit` is `H1`; `Tarball SHA-256` must equal
    `--expect-tarball-sha256` when provided (`C9_TARBALL_SHA_MISMATCH`).
  - `gate:release --stage c9 --check-evidence --final` (and `--check-evidence
    --expect-tarball-sha256`) freshly runs `npm pack --json` from current
    HEAD (`H2`) into a temp path and compares the computed `.tgz` SHA-256 to
    the block/expected SHA; mismatch fails `C9_PUBLISH_TARBALL_MISMATCH`.
    This proves current HEAD packs to the exact C9-signed bytes; because
    `docs/releases/v1.0.0.md` is excluded from `files`, the `H1`→`H2`
    release-notes commit cannot change the tarball hash.
  - When `H1` is present in git and differs from current HEAD, run
    `git diff --name-only <H1>..HEAD`; it must be exactly
    `docs/releases/v1.0.0.md`, else fail `C9_DELTA_SCOPE_INVALID`.
- Stage result: `PASS` only when block valid, all four PASS, delta scope
  valid (`H1`→HEAD only release notes), and fresh pack SHA equals the
  block/expected SHA; `FAIL` on invalid/sanitization/hash/delta mismatch;
  `MANUAL_PENDING` when absent and `--final` not set.
- Checkpoint 4 evidence and assertions follow the ownership-agnostic shared
  inbox protocol in `ADR-W4-011` (bridge may claim/dispatch; manual CLI/MCP
  claims remaining received groups and is sole acker; each batch owned by
  exactly one claimant via CAS; aggregate unique-id accounting N =
  bridge-dispatched + manual-CLI-claimed + manual-MCP-claimed = acked).

## 12. C10 — Host pollution wrapper

- **Deterministic vs environmental assertions.** Gate-owned invariants are
  deterministic product assertions and always evaluated as such: worktree
  cleanliness, sandbox cleanup, LoopX registry files unchanged,
  `GATE_HOST_ACCESS_LOG` empty, host-guard blocked-access self-tests,
  repo-local protected roots (`<repo>/.loopx`, `<repo>/.env`,
  `<repo>/.runtime`) unchanged, and `assertIsolatedEnv` tests. Broad
  live-host roots (`~/.codex`, `~/.claude`, `~/.cursor`,
  `~/.config/agent-lark-ui`, service-manager dirs, `~/.config/systemd/user`,
  `~/.loopx`, and live parent env/store paths) require the documented
  **quiescent, exclusive host prerequisite** for snapshot equality. For
  release evidence the operator attests no concurrent agents, editors, or
  service managers write those roots, recorded in the report as
  `host_pollution.quiescent_prerequisite_met:true`; `all-offline` PASS
  requires this attestation, and no CLI flag is added for it (it is a
  documented run precondition). CI must use an ephemeral
  dedicated runner/VM/container or dedicated ephemeral OS user/HOME with no
  parallel jobs sharing `HOME`; local runs use a quiet window with no
  concurrent sessions. A broad-root delta fails closed as
  `C10_ENVIRONMENT_MUTATED`, `host_pollution.invalidation:'environmental'`,
  stage status `ENV_INVALIDATED`, report `ok:false`, exit `1`, rerun
  required — environmental invalidation, not a deterministic product
  failure. Gate-owned deltas fail `C10_HOST_MUTATED` with
  `invalidation:'gate'`, stage status `FAIL`.
- `run-gate.mjs`:
  - Before any stage: resolve `protectedRoots` with root classes from
    parent env + repo root + `os.homedir()`; take
    `before = takeSnapshot(roots)`; capture
    `gitStatusBefore = runCommand(git, ['status','--porcelain'], {cwd: repoRoot})`.
  - Snapshot the parent env's host env-file vars only; do not read their
    contents (snapshot reads metadata + sha256 of files; this is the
    allowed read for protection verification).
  - For each stage, create sandbox; pass `protectedRoots` and host guard
    into all Node children; pass `GATE_HOST_ACCESS_LOG` unique per sandbox
    (merged into report counts); run `assertIsolatedEnv` on every built
    child env before spawn (control-key exemption per §2.1; leaks fail
    `C10_ENV_LEAK`).
  - After stages: `after = takeSnapshot(roots)`; `diffSnapshots`; check
    every host-access log is empty or absent; capture
    `gitStatusAfter`; compare. Explicit deterministic checks run first:
    LoopX registry digests unchanged (failure `C10_HOST_MUTATED`); repo
    gate-owned roots unchanged (`C10_HOST_MUTATED`); broad-root diff
    (`C10_ENVIRONMENT_MUTATED` / `ENV_INVALIDATED`).
  - Emit a synthetic `c10` stage result in the report when `all-offline`
    runs (and for the explicitly requested `c10` stage), including
    `before_digest`, `after_digest`, `mutated_roots` (sanitized labels),
    `blocked_accesses`, `sandbox_leaks`, `invalidation`
    (`none|gate|environmental`), and `quiescent_prerequisite_met`.
    `all-offline` PASS requires `before_digest === after_digest`,
    `blocked_accesses === 0`, `invalidation === 'none'`, and zero
    broad-root mutations. In `all-offline`, C10 is evaluated as a wrapper
    across C1–C8, not by spawning a second independent snapshot (the
    standalone `--stage c10` uses synthetic temp fixture roots and the
    host-guard self-test only, deterministic on any host).
  - `c10_host_guard_selftest`: in a temp fixture root (never a live host
    root), spawn Node children with `GATE_PROTECTED_ROOTS` pointing at the
    fixture root and attempt blocked operations covering the full guarded
    surface: `readFileSync`, `appendFileSync`, `appendFile`,
    `fs.promises.appendFile`, `chmodSync`, `truncateSync`, `rmdirSync`,
    `cpSync`, `symlinkSync`, `realpathSync`, `readlinkSync`,
    `fs.lutimesSync`/`fs.promises.lutimes`, `fs.openAsBlob`,
    `fs.statfsSync`, `fs.watch`/`fs.watchFile`/`fs.unwatchFile`,
    `fs.exists`/`fs.existsSync`, `fs.mkdtempDisposableSync` (when present),
    `.native` aliases, and `Buffer`/`URL` path inputs; glob self-test
    covers positive sandbox-only glob plus negative string-array absolute
    pattern, brace alternative protected branch, `**/../protected/*`,
    relative protected `options.cwd`, pre-scan symlink-to-protected block
    before original invocation, and post-match canonical rejection for
    `globSync`/callback/`fs.promises.glob` iterator, plus a
    sandbox-created symlink alias whose target resolves into the fixture
    root; each expects `GATE_HOST_ACCESS_BLOCKED` and a log entry
    `{api,path,ts}`, and an allowed sandbox path succeeds. Runtime parity
    reflection over `Object.keys(fs)` and `Object.keys(fs.promises)` must
    pass, and a synthetic unwrapped key must fail
    `C10_HOST_GUARD_SURFACE_DRIFT`. Also assert the
    fully built child env passes `assertIsolatedEnv`, a non-control value
    containing protected root/secret sentinel fails `GATE_ENV_LEAK`, and
    path-like non-control env values outside sandbox fail.
- Worktree cleanliness check: `git status --porcelain` before/after must
  be identical and empty at gate start; if gate runs from a dirty worktree,
  the gate fails early `C10_WORKTREE_DIRTY` (gate requires clean checkout
  for tarball determinism and scope evidence).
- Cleanup: all sandboxes removed unless `--keep`; leftover dirs matching
  `agent-lark-ui-gate-*` created by this run must not exist after; if
  `--keep`, report records keep paths and skips leak failure.
- Report determinism: report JSON structure/field ordering/statuses/codes
  are deterministic under the quiescent-host prerequisite; only
  `started_at`/`finished_at`/`duration_ms` vary. Environmental invalidation
  is explicitly represented by `ENV_INVALIDATED` + `invalidation:
  'environmental'`, not conflated with a deterministic bug; evidence
  requires `invalidation:'none'`.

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
the C9 sign-off block markers. W4-T11 creates this file as a structurally
complete shell with every required heading and explicit
`<!-- W4-T12:PENDING -->` markers in measured sections (`## Dual-TZ test
results`, `## Tarball manifest`, automated evidence cells, `## Verification`;
C9 stays `PENDING`); W4-T11 writes no measured counts, tarball metadata, or
approved-SHA values. W4-T12 runs verification, replaces every
`<!-- W4-T12:PENDING -->` marker with measured automated evidence and
tarball metadata, and defines `H1`; `release-docs --final` fails
`RELEASE_NOTES_SECTION_MISSING` if any marker remains. `release-docs` fails
`RELEASE_NOTES_SECTION_MISSING` when a required heading/section is missing,
and fails `RELEASE_NOTES_SANITIZATION_FAILED` when the release notes or
release-process doc contains secret/token/live-id/internal-host-path
patterns (negative sanitization tests in `test/release-gate-lib.test.mjs`).
The H1 commit SHA is recorded in the handoff and later in the H2 C9 block,
not embedded in H1's own release notes because a commit cannot contain its
own SHA; H1 notes contain the tarball metadata/SHA computed from the H1
tree. The C1–C10 matrix rows contain:
`Slice | Capability | Status | Evidence | Command / checkpoint`.
Statuses before final C9: C1–C8 and C10 `PASS` (or C8 `SKIP` only when run
in auto mode without binary; the release gate run for release uses
`required`), C9 `MANUAL_PENDING` before owner sign-off then updated
`PASS`. `## Tarball manifest`
records the immutable tarball's filename, entry count, packed/unpacked
sizes, SHA-256, integrity, and manifest summary, computed with
`docs/releases/v1.0.0.md` excluded by `files` negation; release notes are
repository/GitHub Release artifacts and never part of the packed tarball,
so no self-hash loop exists. The C9 block records `H1` (tarball source
commit) and the same tarball SHA-256; `H2` changes only this excluded file
and packs byte-identically.

### 13.3 `docs/release-process.md` section contract

Required headings (checked by `release-docs`):
`## Release gate stages`, `## Exact-HEAD release sequence`,
`## npm publish pre-flight checklist`, `## Post-publish verification`,
`## Rollback and deprecation protocol`, `## Human Gate 2 approval record`,
`## Scope boundary (Wave 3.6 deferred)`.

`docs/release-process.md` is authored in W4-T11. `release-docs` fails
`RELEASE_PROCESS_SECTION_MISSING` when the file, a required section, or its
packed manifest entry is missing, and fails
`RELEASE_NOTES_SANITIZATION_FAILED` on secret/token/live-id/internal-host-path
patterns in the release-process doc.

Pre-flight checklist items match `ADR-W4-013` (file list audit, unpacked
size, fresh pack SHA-256 equality with the C9/Gate 2-approved tarball,
name availability, auth, 2FA/OTP, `--access public`, dry-run manifest
comparison including absence of `docs/releases/v1.0.0.md` from the npm
tarball and GitHub Release body sourced from the repository file,
post-publish `dist.integrity`/`dist.shasum` equality and install smoke for
all 7 bins, rollback steps). W4-T11 documents the checklist and runs only a
non-publishing structural `npm publish --dry-run --access public` manifest
check (no approved SHA exists before H1/Gate 2); the fresh-pack SHA-256
equality with the C9-signed/Gate 2-approved tarball is executed post-H1 and
pre-publish by the operator and re-verified on H2 by `c9-evidence --final
--expect-tarball-sha256 <approved sha>`.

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
| `package.json` files | 9 entries | 10 entries (adds `"!docs/releases/v1.0.0.md"`) | baseline entries preserved in order; v1.0.0 release notes excluded from tarball |
| `package.json` exports/bin | baseline | unchanged | exact |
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
| `c9` | evidence check + H1→H2 delta scope + fresh-pack SHA equality | `MANUAL_PENDING` until owner; PASS with `--final` after evidence and hash match |
| `c10` | host snapshot diff (classified), env isolation, host-access log, worktree, cleanup, guard self-test | PASS on quiescent host (`invalidation:'none'`); `ENV_INVALIDATED` on broad-root mutation and rerun required |
| `release-docs` | CHANGELOG Why/What, release notes sections, release process sections, Wave 3.6 non-claim; sanitization scan (`RELEASE_NOTES_SANITIZATION_FAILED`); `--final` requires zero `<!-- W4-T12:PENDING -->` markers | PASS (structural shell passes before `--final`; `--final` only after W4-T12) |
| `all-offline` | `static` + `c1`–`c8` + `c10` wrapper + one report | PASS with `before_digest === after_digest`, `blocked_accesses === 0`, `invalidation:'none'` |
| `all` | `all-offline` + `release-docs` + `c9 --check-evidence` | PASS with C9 `MANUAL_PENDING` or PASS |

`run-gate.mjs --stage all-offline` is the single command for automated
release evidence; `--stage all --final` is the final pre-Gate-2 command
(requires C9 PASS evidence and tarball SHA).
