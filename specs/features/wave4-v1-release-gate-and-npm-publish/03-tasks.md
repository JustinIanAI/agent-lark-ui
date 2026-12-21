# 03 — Implementation Tasks (W4-T1 … W4-T12)

> **Status: planned (not executed in Phase 0).** This PR ships documentation
> only. Tasks below execute only after Gate 1 approval of `04-contract.md`
> (including the Wave 3.6 deferral Decision Checkpoint), in the order given,
> inside the closed Allowed Write Scope of `04-contract.md` §7. Each task or
> atomic boundary ends with all existing gates green; **W4-T2, W4-T3, and
> W4-T4 are one atomic commit boundary** — no commit applying only one of
> them is valid. W4-T11 creates the release-process doc and a structural
> release-notes shell with explicit placeholders; W4-T12 runs full
> verification and populates measured evidence (strict one-way order). Phase
> 1 never merges, tags, releases, publishes, or writes registry
> files; those are `bot:发版运维官` actions after Human Gate 2.

## Task summary and traceability

| Task | Requirement IDs | Primary files | Tests / checks (new or extended) | Depends on |
| --- | --- | --- | --- | --- |
| W4-T1 Gate foundation and shared libraries | `REQ-W4-029`, `REQ-W4-032` | `scripts/release-gate/lib/{sandbox,exec,report,host-snapshot,mcp-client,tarball}.mjs`, `scripts/release-gate/lib/{network-block,host-guard}.cjs`, `scripts/release-gate/run-gate.mjs` | new `test/release-gate-lib.test.mjs` | — |
| W4-T2 C1 tarball hygiene guard + package target metadata (atomic commit with W4-T3 and W4-T4) | `REQ-W4-001`–`003`, `REQ-W4-030` | `scripts/tarball-hygiene-guard.mjs`, `package.json` (`files` 10-entry negation `!docs/releases/v1.0.0.md`; add all four scripts `check:version`, `check:tarball`, `check:links`, `gate:release`), `test/cli-unified.test.mjs` metadata and version/docs assertions | new `test/tarball-hygiene-guard.test.mjs`; updated `test/cli-unified.test.mjs` `PKG.files`/`PKG.scripts`; `npm run check:tarball` (target existing at atomic boundary) | W4-T1 (atomic commit with W4-T3 and W4-T4) |
| W4-T3 C2 version consistency + release-prep bump (atomic commit with W4-T2 and W4-T4) | `REQ-W4-004`–`007`, `REQ-W4-024`, `REQ-W4-025`, `REQ-W4-030`, `REQ-W4-031` | `scripts/version-consistency-guard.mjs`, `package.json` (`version` only), `package-lock.json`, `src/mcp-server.mjs`, `CHANGELOG.md`, `docs/releases/v1.0.0.md` (heading/C1–C10 skeleton, excluded from tarball), seven version-literal test files | new `test/version-consistency-guard.test.mjs`; updated existing tests; `npm run check:version` (target existing at atomic boundary) | W4-T1 (atomic commit with W4-T2 and W4-T4) |
| W4-T4 C3 docs + onboarding guard + link guard (atomic commit with W4-T2 and W4-T3) | `REQ-W4-008`–`010` | `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `scripts/user-docs-onboarding-guard.mjs`, `scripts/docs-link-guard.mjs`, `test/user-docs-onboarding-guard.test.mjs` | new `test/docs-link-guard.test.mjs`; extended `test/user-docs-onboarding-guard.test.mjs`, `test/cli-unified.test.mjs` docs assertions; `npm run check:docs-onboarding`, `npm run check:links` (target existing at atomic boundary) | W4-T1 (atomic commit with W4-T2 and W4-T3) |
| W4-T5 C4 clean `/tmp` tarball install E2E | `REQ-W4-011`, `REQ-W4-012`, `REQ-W4-029` | `scripts/release-gate/checks/c4-tarball-install.mjs`, `scripts/release-gate/run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c4 --json` | W4-T1, atomic W4-T2/T3/T4 boundary |
| W4-T6 C5 offline tarball smoke | `REQ-W4-013`, `REQ-W4-014`, `REQ-W4-029` | `scripts/release-gate/checks/c5-offline-smoke.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c5 --json` | W4-T1, W4-T5 |
| W4-T7 C6 CLI onboarding E2E | `REQ-W4-015`–`017`, `REQ-W4-029` | `scripts/release-gate/checks/c6-cli-onboarding.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c6 --json` | W4-T1, W4-T5 |
| W4-T8 C7 MCP stdio E2E | `REQ-W4-018`–`020`, `REQ-W4-029` | `scripts/release-gate/checks/c7-mcp-stdio.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c7 --json` | W4-T1, W4-T5 |
| W4-T9 C8 isolated Codex CLI smoke | `REQ-W4-021`, `REQ-W4-029` | `scripts/release-gate/checks/c8-codex-cli.mjs`, `run-gate.mjs` | `--codex-mode required node scripts/release-gate/run-gate.mjs --stage c8 --json`; `--codex-mode auto` absent-binary test | W4-T1, W4-T5, W4-T7 |
| W4-T10 C9 evidence check + C10 host pollution wrapper | `REQ-W4-022`, `REQ-W4-023`, `REQ-W4-032` | `scripts/release-gate/checks/{c9-evidence,c10-host-pollution}.mjs`, `run-gate.mjs` | `--stage c10`; `--stage all-offline`; `test/release-gate-lib.test.mjs` additions | W4-T1, W4-T5–T9 |
| W4-T11 Release process doc, structural release-notes shell, pre-flight, rollback, Gate 2 boundary | `REQ-W4-024`–`028` | `docs/release-process.md`, `docs/releases/v1.0.0.md` (structural shell with `<!-- W4-T12:PENDING -->` markers), `CHANGELOG.md`, `scripts/release-gate/checks/release-docs.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage release-docs --json` (structural PASS, no measured evidence/approved SHA); non-publishing structural `npm publish --dry-run --access public` manifest check | atomic W4-T2/T3/T4 boundary, W4-T5–T10 |
| W4-T12 Full verification, release-note evidence population, H1 | `REQ-W4-030`–`032` | `docs/releases/v1.0.0.md` (populate measured evidence and tarball metadata, define H1; bug fixes only otherwise within closed scope) | dual-TZ `npm test`, all guards, `release-docs --final`, `gate:release --stage all-offline`, scope/diff audit | W4-T1–T11 |

## W4-T1 — Gate foundation and shared libraries

**Requirements:** `REQ-W4-029`, `REQ-W4-032`.

**Steps:**
1. Implement `scripts/release-gate/lib/sandbox.mjs` per `02-design.md` §2.1:
   `createSandbox`, `sandboxEnv`, `assertIsolatedEnv` (with
   `GATE_CONTROL_ENV_KEYS` exemption and separate control-key validation;
   non-control values scanned for protected roots, forbidden sentinels, and
   out-of-sandbox path-like values), cleanup.
2. Implement `exec.mjs` (`runCommand`, `which`, `redact`) per §2.2 with
   shell-free spawn, timeout kill sequence, structured results.
3. Implement `report.mjs` per §2.3 with `report_version: 1`, redaction,
   sanitized home paths, and deterministic stage/failure ordering.
4. Implement `network-block.cjs` per §2.4 and verify it can be loaded via
   `NODE_OPTIONS=--require`; include the `patch-failed` fail-closed marker.
5. Implement `host-snapshot.mjs` (root classes gate/environment,
   deterministic gate-owned checks, broad-root quiescence classification)
   and `host-guard.cjs` per `02-design.md` §2.5 with the complete frozen
   path-keyed surface: 69 `fs` functions (including `access`, `appendFile`,
   `chmod`, `chown`, `copyFile`, `cp`, `createReadStream`/
   `createWriteStream`, `exists`/`existsSync`, `glob`/`globSync`, `lchmod`,
   `lchown`, `link`, `lstat`, `lutimes`/`lutimesSync`, `mkdir`, `mkdtemp`/
   `mkdtempSync`, `mkdtempDisposableSync`, `open`/`openSync`, `openAsBlob`,
   `opendir`, `readFile`, `readdir`, `readlink`, `realpath`, `rename`, `rm`,
   `rmdir`, `stat`, `statfs`/`statfsSync`, `symlink`, `truncate`, `unlink`,
   `unwatchFile`, `utimes`, `watch`, `watchFile`, `writeFile`, sync/promises
   variants) plus `.native` aliases (`realpath.native`,
   `realpathSync.native`), and 32 `node:fs/promises` functions (including
   `glob`, `lutimes`, `mkdtempDisposable`, `statfs`, `watch`); patch each
   only when defined on the runtime (Node >=22 compatibility). Define the
   frozen 33-function non-path `fs` allowlist (`Dir`/`Dirent`/`Stats`/stream
   constructors, `_toUnixTimestamp`, fd-based `close`/`fstat`/`fsync`/etc.);
   non-function keys (`constants`, `promises`) are not patched. Runtime
   parity reflection enumerates `Object.keys(fs)` and
   `Object.keys(fs.promises)`; any function not patched-path-keyed or in the
   frozen allowlist fails closed `C10_HOST_GUARD_SURFACE_DRIFT`. Path
   arguments of ordinary APIs normalize string/`Buffer` (UTF-8)/`URL`
   (`file:` via `fileURLToPath`); fd/`FileHandle`/non-path values pass
   through. Two-path calls (`rename`, `copyFile`, `cp`,
   `link`, `symlink`) check both path arguments; `symlink` target resolves
   relative to link parent; `exists`/`watch`/`watchFile`/`unwatchFile` are
   path-checked. Implement the dedicated frozen glob safety rule for
   `glob`/`globSync`/`promises.glob` per `02-design.md` §2.5: non-empty
   `string | string[]` patterns with every element validated (other types
   fail closed, no pass-through); `options.cwd` string or `file:` URL
   resolved and rejected if lexical/canonical base equals/is inside a
   protected root or any protected root equals/is inside base; static
   validation after full brace expansion (`GLOB_BRACE_MAX_ALTERNATIVES =
   256`) rejecting absolute patterns, `\`/NUL, any `..` segment in any
   branch (including `**/../protected/*`), unsupported wildcard syntax, and
   invalid `options.exclude`; bounded `lstat` pre-scan of base
   (`GLOB_PRESCAN_MAX_ENTRIES = 4096`, `GLOB_PRESCAN_MAX_DEPTH = 8`)
   blocking symlinks resolving into protected roots before original
   invocation; post-match canonical check of every result before return /
   user callback / async-iterator yield; all rejections log
   `{api,path,ts}` and throw/deliver/reject `GATE_HOST_ACCESS_BLOCKED`.
   Use symlink-alias canonicalization via saved original
   `realpathSync`, and redacted log writes via saved original
   `appendFileSync`; ensure the guard source contains no forbidden
   leak-guard literals (it builds paths from `os.homedir()` and env values,
   never a literal home prefix).
6. Implement `mcp-client.mjs` per §2.6 and `tarball.mjs` per §2.7.
7. Create `scripts/release-gate/run-gate.mjs` CLI skeleton: parse
   `--stage <name>` (repeatable; validate against the stage list),
   `--json`, `--report <path>`, `--keep`, `--codex-mode`, `--final`,
   `--check-evidence`, `--expect-tarball-sha256`, `--expect-source-commit`,
   `--root <repoRoot>`, `--help/-h`; usage errors exit `2`; unknown stage
   exits `2`.
8. Ensure all scripts use Node builtins only and pass `npm run check:leaks`
   (no forbidden literals; compose any sensitive pattern from fragments as
   `scripts/check-leaks.mjs` does).

**Tests:** `test/release-gate-lib.test.mjs` covers:
- `sandboxEnv` strips parent credentials and host paths; a fully built
  guarded env (with `GATE_PROTECTED_ROOTS`, `GATE_HOST_ACCESS_LOG`,
  `GATE_NETWORK_LOG`, `NODE_OPTIONS`) passes `assertIsolatedEnv`;
  non-control value containing a protected root or secret sentinel fails
  `GATE_ENV_LEAK`; path-like non-control outside sandbox fails; malformed
  control values fail.
- `runCommand` captures exit/stdout/stderr, handles timeout kill, rejects
  shell metacharacters by never using a shell.
- `redact` replaces sentinels and home prefix.
- `network-block.cjs` self-test: in a child with `GATE_NETWORK_LOG`, `fetch`
  and `http.get` fail with `GATE_NETWORK_BLOCKED` and log entries; without
  the env var, loading the preload is inert.
- `host-guard.cjs`: in a child with a temp protected root, blocked
  operations including `fs.readFileSync`, `fs.appendFileSync`,
  `fs.appendFile`, `fs.promises.appendFile`, `fs.chmodSync`,
  `fs.truncateSync`, `fs.rmdirSync`, `fs.cpSync`, `fs.symlinkSync`,
  `fs.realpathSync`, `fs.readlinkSync`, `fs.lutimesSync`,
  `fs.promises.lutimes`, `fs.openAsBlob`, `fs.statfsSync`,
  `fs.watch`/`fs.watchFile`/`fs.unwatchFile`, `fs.exists`/`fs.existsSync`,
  `fs.mkdtempDisposableSync` (when present), `.native` aliases,
  `Buffer`/`URL` path inputs, and a symlink alias resolving into the root
  all throw `GATE_HOST_ACCESS_BLOCKED` and log `{api,path,ts}`; allowed
  sandbox paths, fd/`FileHandle` calls, and invalid non-path arguments pass
  through/behave as Node baseline.
- Dedicated glob rule tests for `fs.globSync`/`fs.glob`/`fs.promises.glob`:
  positive sandbox-only `string`, `string[]`, brace `{a,b}`, and `**`
  patterns return only sandbox matches; negative cases fail closed with
  `GATE_HOST_ACCESS_BLOCKED` and zero original-engine invocations for
  string-array absolute pattern, brace alternatives containing one
  protected branch (absolute and relative), `**/../protected/*`, relative
  `options.cwd` resolving into/equal/ancestor-or-descendant of a protected
  root, non-string/empty patterns, invalid/function `options.exclude`, and
  a sandbox symlink pointing into a protected root blocked by the pre-scan;
  post-match canonical violations are rejected before return (sync), before
  the user callback receives matches (callback), and before the async
  iterator yields (promises).
- Runtime parity reflection: on the test Node runtime, every function key in
  `Object.keys(fs)`/`Object.keys(fs.promises)` is either path-keyed patched
  or in the frozen non-path allowlist; a synthetic unwrapped function key
  fails `C10_HOST_GUARD_SURFACE_DRIFT`; absent-on-older-Node methods do not
  break preload.
- `takeSnapshot`/`diffSnapshots`: missing root, file add/modify/delete,
  metadata change, symlink not followed, truncation behavior (fixture),
  digest determinism, root class gate vs environment classification; all in
  temp dirs.
- `mcp-client` against a tiny mock stdio server fixture (Node script under
  temp dir) verifies id matching, notifications, timeout, clean close.
- `report.mjs` sanitizer.

**Definition of done:** libraries exported and unit-tested offline; no
network; no host access outside temp dirs; `run-gate --help` exits 0; all
existing tests still pass.

## W4-T2 — C1 package metadata and tarball hygiene guard (atomic commit with W4-T3 and W4-T4)

**Requirements:** `REQ-W4-001`–`003`, `REQ-W4-030`.

**Atomic boundary:** W4-T2, W4-T3, and W4-T4 land in ONE commit. All four
new `package.json` scripts registered here have existing targets at this
boundary: `gate:release` → `scripts/release-gate/run-gate.mjs` (W4-T1),
`check:tarball` → `scripts/tarball-hygiene-guard.mjs` (this task),
`check:version` → `scripts/version-consistency-guard.mjs` (W4-T3), and
`check:links` → `scripts/docs-link-guard.mjs` (W4-T4). No T2-only,
T3-only, or T4-only commit is valid.

**Steps:**
1. Add `scripts/tarball-hygiene-guard.mjs` per `02-design.md` §3 with
   `RULES`, `runGuard`, CLI `--root/--json/--help/--no-pack`, exit 0/1/2.
2. Implement all manifest, pack-manifest, and content checks. Run
   `npm pack --dry-run --json` internally when `packJson` is not supplied.
   The guard's secret patterns must be assembled from fragments (no literal
   forbidden patterns in source).
3. Update `package.json` target metadata: append
   `"!docs/releases/v1.0.0.md"` as the 10th `files` entry (baseline order
   preserved); add all four new scripts to the final 11-script exact set:
   `"check:version": "node scripts/version-consistency-guard.mjs"`,
   `"check:tarball": "node scripts/tarball-hygiene-guard.mjs"`,
   `"check:links": "node scripts/docs-link-guard.mjs"`,
   `"gate:release": "node scripts/release-gate/run-gate.mjs"`. Leave `bin`,
   `exports`, dependencies unchanged; `version` is bumped to `1.0.0` by
   W4-T3 in the same atomic commit.
4. Update `test/cli-unified.test.mjs` exact `PKG.files` (10 entries),
   `PKG.scripts` (11 keys), and version/docs URL assertions in this same
   atomic commit (matching W4-T3/W4-T4 changes).
5. Ensure the guard handles both the atomic boundary and the post-W4-T11
   tree cleanly:
   - required packed entries are the baseline entries including the 8
     historical release notes `docs/releases/v0.6.0.md`–`v0.9.2.md`;
   - `docs/release-process.md` is required in the packed manifest whenever
     it exists in the working tree; absence is valid only before W4-T11
     (so the atomic W4-T2/T3/T4 boundary passes with the file absent);
     once W4-T11 creates it, `release-docs` requires the file and sections,
     and a present-but-unpacked file fails C1 `PACK_REQUIRED_MISSING`;
   - exact `docs/releases/v1.0.0.md` is never required and always forbidden
     in the packed manifest (`PACK_EVIDENCE_INCLUDED`);
   - entry-count pin is `entryCount === files.length && files.length > 0`
     (`PACK_ENTRY_COUNT_MISMATCH`), never a hard-coded number: baseline 115
     entries; 116 after W4-T11 adds `docs/release-process.md`.
   At the atomic boundary the pack contains `v0.9.2.md`, excludes
   `v1.0.0.md`, and has no `docs/release-process.md`, so the guard passes.

**Tests:** `test/tarball-hygiene-guard.test.mjs` per `02-design.md` §3.3,
including fixture injection (`packJson`) so unit tests never call npm;
positive and negative cases for every rule code (`PACK_EVIDENCE_INCLUDED`
for packed v1.0.0 notes, missing historical release note,
`PACK_REQUIRED_MISSING` for missing required baseline entry and for a
working-tree-present `docs/release-process.md` omitted from pack, valid
absence of `docs/release-process.md` from both working tree and pack
before W4-T11, `PACK_ENTRY_COUNT_MISMATCH`, wrong `files` missing negation,
forbidden prefixes/content); `--json` output shape; exit code 2 for bad
flags. `test/cli-unified.test.mjs` exact metadata/version/docs tests green.
Run `npm run check:tarball` at the atomic boundary and record output in
Phase 1 evidence.

**Definition of done:** guard passes on the real repo at the atomic
W4-T2/T3/T4 boundary (`1.0.0`, `docs/release-process.md` absent,
`docs/releases/v1.0.0.md` present in tree but excluded from pack) and on
synthetic `0.9.2` fixtures; negative fixtures fail closed with the
documented codes; `check:leaks` passes; all 11 `package.json` scripts have
existing targets and `check:tarball` runs green at this boundary; no
intermediate task-only commit is claimed green.

## W4-T3 — C2 version consistency guard and release-prep bump to `1.0.0` (atomic commit with W4-T2 and W4-T4)

**Requirements:** `REQ-W4-004`–`007`, `REQ-W4-024`, `REQ-W4-025`,
`REQ-W4-030`, `REQ-W4-031`.

**Atomic boundary:** W4-T2, W4-T3, and W4-T4 land in ONE commit. Do not
commit or run gates claiming a green intermediate state that applies only
one task; the version bump, all 17 test-literal updates, user docs, package
metadata/scripts, and the published-era onboarding guard are verified
together.

**Steps:**
1. Add `scripts/version-consistency-guard.mjs` per `02-design.md` §4.1 with
   `RULES`, `runGuard`, CLI `--root/--json/--help/--skip-runtime`,
   `--expected-version`; static checks including
   `VERSION_TEST_LITERAL_STALE` (any `0.9.2` literal in `test/*.mjs`),
   runtime spawns; temp dirs under `os.tmpdir()` cleaned in `finally`.
2. Verify `package.json` script `"check:version"` is registered by W4-T2
   in the same atomic commit and its target
   `scripts/version-consistency-guard.mjs` is created here (do not add
   metadata here beyond `version`).
3. Apply the release-prep change matrix in `02-design.md` §4.2:
   - bump `package.json#version` to `1.0.0` and `package-lock.json` root
     `version` and `packages[""].version` to `1.0.0` (do not rewrite
     dependency entries);
   - set `MCP_SERVER_VERSION = '1.0.0'` in `src/mcp-server.mjs` line 140;
   - update all 17 `0.9.2` literal occurrences across the seven test files
     (`test/cli-unified.test.mjs` 3, `test/mcp-inbound-inbox.test.mjs` 1,
     `test/cli-config-precedence.test.mjs` 1,
     `test/user-docs-onboarding-guard.test.mjs` 5,
     `test/cli-setup.test.mjs` 1, `test/cli-onboarding.test.mjs` 2,
     `test/security-external-template.test.mjs` 4) so assertions derive
     package version or expect `1.0.0`; no `0.9.2` literal remains in
     `test/*.mjs`; arbitrary non-stale fixture versions remain allowed;
   - update `test/cli-unified.test.mjs` README/QUICKSTART/INTEGRATIONS/
     AGENT-ONBOARDING tarball URL assertions to `v1.0.0`/registry lines
     matching W4-T4's docs in the same commit (metadata assertions were
     already updated in T2);
   - land W4-T4 steps 1–5 in the same commit.
4. Add `CHANGELOG.md` `## [1.0.0] - <date>` Why → What section directly
   under `## Unreleased` per `02-design.md` §13.1; do not edit historical
   sections.
5. Create `docs/releases/v1.0.0.md` with the required headings skeleton
   (`02-design.md` §13.2), excluded from the npm tarball by W4-T2 `files`
   negation, and placeholder matrix rows for C1–C10. W4-T11 turns this into
   the structurally complete shell with `<!-- W4-T12:PENDING -->` markers;
   W4-T12 populates measured evidence; C9 remains pending until owner
   sign-off.

**Tests:** `test/version-consistency-guard.test.mjs` with temp roots for:
valid package/lock/MCP/CHANGELOG/release-notes/docs; mismatches for each
static code including `VERSION_TEST_LITERAL_STALE` (fixture `0.9.2`
literal fails; `0.1.0`/`2.3.4` fixture versions pass); runtime checks using
fake bin scripts and a fake MCP server fixture plus one repo smoke run.
Verify `npm run check:version` passes on the real repo and fails when a
temp copy has `package.json` `1.0.0` but MCP `0.9.2`.
Update `test/security-external-template.test.mjs` to assert consistent
`1.0.0` or derive from `pkg.version`.
Run `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` after all W4-T2,
W4-T3, and W4-T4 edits are present.

**Definition of done:** version consistency guard green only in the same
commit as W4-T2 and W4-T4; all 7 bins and MCP initialize report `1.0.0`;
CHANGELOG and release notes exist; historical files unchanged (`git diff`
shows zero edits to `docs/releases/v0.6.0.md`–`v0.9.2.md`, CHANGELOG older
sections); zero `0.9.2` literals in `test/*.mjs`; full tests green in both
TZs.

## W4-T4 — C3 user docs transition, onboarding guard update, docs link guard (atomic commit with W4-T2 and W4-T3)

**Requirements:** `REQ-W4-008`–`010`.

**Atomic boundary:** same single commit as W4-T2 and W4-T3; docs, guards,
and tests are updated together with the version bump and package metadata.

**Steps:**
1. Update `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
   `docs/AGENT-ONBOARDING.md` per `02-design.md` §5.1: registry-first
   install commands matching `REGISTRY_INSTALL_PATTERN` or npx form in all
   four docs, `v1.0.0` tarball fallback, limitations heading
   `## Current limitations (v1.0.0)`, remove all unpublished wording
   (`not yet published on the npm registry`, `registry install is planned`,
   `registry installation is planned`, `not on npm yet`), add literal
   `npm install -g agent-lark-ui` to AGENT-ONBOARDING, preserve every
   `LIMITATION_TOKENS` entry after removing unpublished bullets, zero Wave
   3.6 claims.
2. Update `scripts/user-docs-onboarding-guard.mjs` per §5.2: derived
   `LIMITATIONS_HEADING`/`QUICKSTART_HEADINGS`; exact `LIMITATION_TOKENS`
   (8), `ONBOARDING_PHRASES` (5), `PUBLISHED_ERA_FORBIDDEN` (4); new
   `R2_UNPUBLISHED_CLAIM` appended to `RULES` → exactly 23 rules (baseline
   22 IDs retained, including actual `R2_LIMITATIONS_MISSING`, `R2_TOKEN_MISSING`,
   `R2_TERM_MISSING`, `R3_REGISTRY_INSTALL`, `R6_VERSION_DRIFT`,
   `R5_PACKAGING`, `R7_NPM_SCRIPT`); presence rule for registry install in
   all four docs; version allowlist `v${version}`; keep zero external
   imports and CLI behavior.
3. Add `scripts/docs-link-guard.mjs` per §5.4; `package.json` script
   `check:links` is registered by W4-T2 in the same atomic commit and its
   target is created here.
4. Update `test/user-docs-onboarding-guard.test.mjs` fixtures (version
   derived from fixture `package.json`, published-era `1.0.0`) and add new
   negative cases: each of 4 published-era forbidden phrases →
   `R2_UNPUBLISHED_CLAIM`; stale `v0.9.2`/`v0.9.1` → `R6_VERSION_DRIFT`;
   missing registry install → `R3_REGISTRY_INSTALL`; old tarball URL →
   failure; `v0.9.1` limitations heading or missing token →
   `R2_LIMITATIONS_MISSING`; missing AGENT-ONBOARDING registry phrase →
   `R2_TOKEN_MISSING`; exact 23-rule ID/count lock; zero baseline negative
   removals.
5. Update `test/cli-unified.test.mjs` docs assertions to match final docs
   (registry install lines/tarball `v1.0.0`, limitations tokens as
   required) in the same atomic commit.

**Tests:** new `test/docs-link-guard.test.mjs` per §5.4; extended
`test/user-docs-onboarding-guard.test.mjs`; `npm run check:docs-onboarding`
and `npm run check:links` green; `test/cli-unified.test.mjs` green;
`test/skill-drift.test.mjs` unchanged and green; `check:leaks` green.

**Definition of done:** all 4 user docs describe the published `v1.0.0`
state accurately; onboarding guard final 23-rule contract enforces it;
zero broken links; zero internal vocabulary leaks in README; all tests
green in the same commit as W4-T2 and W4-T3.

## W4-T5 — C4 clean `/tmp` tarball install E2E

**Requirements:** `REQ-W4-011`, `REQ-W4-012`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c4-tarball-install.mjs` per
   `02-design.md` §6 using `sandbox.mjs`, `exec.mjs`, `tarball.mjs`.
2. Support `--package-dir` output propagation in `run-gate.mjs` so C5–C8
   reuse the installed package within one `all-offline` invocation.
3. Wire `--stage c4` and include C4 in `all-offline`.
4. All spawns use `sandboxEnv` with `protectedRoots` from the wrapper and
   `host-guard.cjs`; record `tarball_sha256` and installed package path
   (sandbox-relative).

**Tests / verification:** run `node scripts/release-gate/run-gate.mjs --stage c4 --json`
and confirm:
- pack emits exactly one `agent-lark-ui-1.0.0.tgz`; `docs/releases/v1.0.0.md`
  is absent from packed/installed tree, historical release notes present;
- install succeeds into sandbox (runtime dependency resolved; npm is a Node
  child covered by host-guard preload);
- all 7 bins (7 shims + 7 targets) print `1.0.0`; `--help` exit 0;
- installed tree excludes `test/`, `specs/`, `scripts/`, repo lockfile,
  `docs/releases/v1.0.0.md`;
- `npm ls --omit=dev --json` exit 0;
- sandbox removed (unless `--keep`); host snapshot unchanged on quiescent
  host.

**Definition of done:** C4 stage PASS in report; failures across each C4
code reproducible via fixture (uninstallable dep / wrong version / missing
shim) in unit or manual checks; no host writes.

## W4-T6 — C5 offline tarball smoke

**Requirements:** `REQ-W4-013`, `REQ-W4-014`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c5-offline-smoke.mjs` per
   `02-design.md` §7, including generated `store-harness.mjs`,
   sentinel env file, network-block self-test, and all exact table rows:
   doctor 9 checks; bare `--schema`/`--blocks-schema` JSON without `ok`
   envelope; `--template pr-review` and `--template release-approval`
   dry-runs; reply/table exact shapes; template validation with
   `--template pr-review --request <tmp {"request_id":"req_gate_invalid"}>`
   returning exit 2 / `MISSING_REQUIRED_EVIDENCE` / `missing[]`; store
   harness register→resolve via public APIs.
2. Wire `--stage c5` and `all-offline` (reuse C4 package dir).
3. Ensure assertions match the actual installed CLI output shapes; use
   baseline examples (`examples/pr-review-request.json`,
   `examples/release-approval-request.json` with `--template
   release-approval`, `examples/table-native-metrics.json`); do not invent
   new flags. Do not assert a raw `DecisionRequest` JSON structured error.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c5 --json`
PASS; network log empty; sentinel absent; template validation returns
`ok:false`/`code:'MISSING_REQUIRED_EVIDENCE'`/`missing[]`; store readback
reaches `status:'resolved'`, `decision_resolved:true`; blocking a command's
local path fails with structured C5 code.

**Definition of done:** C5 PASS; zero network attempts; zero credentials
in output.

## W4-T7 — C6 CLI onboarding E2E

**Requirements:** `REQ-W4-015`–`017`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c6-cli-onboarding.mjs` per
   `02-design.md` §8 with the checks table, sentinel values, and exact
   mode/idempotency assertions: missing explicit env file -> exit 2,
   empty stdout, one-line human stderr `agent-lark-ui doctor: Env file not
   found: ...`, no JSON/checks (`C6_DOCTOR_CONFIG_ERROR`); existing empty
   env file -> exit 1 JSON `ok:false`, exact 9 checks/order/statuses,
   `token_probe` absent, zero writes (`C6_DOCTOR_CONTRACT_MISMATCH`);
   post-init sentinel env -> exit 0 JSON `ok:true`, exact 9
   checks/order/statuses, zero writes (`C6_DOCTOR_WROTE_STORE`).
2. Wire `--stage c6` and `all-offline`.
3. Verify default client targets under isolated `HOME`/`CODEX_HOME`/
   `XDG_CONFIG_HOME` and skill copies byte-equal to installed package
   `skills/agent-lark-ui/**`; use documented C6 failure codes.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c6 --json`
PASS; all three doctor contracts pass with no sentinel; init files mode
`0600`/parent `0700`; `ENV_FILE_EXISTS`; setup second run
`already_configured` with unchanged bytes/mtime; dry-run writes nothing.

**Definition of done:** C6 PASS; no host path touched; sandbox cleanup.

## W4-T8 — C7 MCP stdio E2E

**Requirements:** `REQ-W4-018`–`020`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c7-mcp-stdio.mjs` per
   `02-design.md` §9 using `mcp-client.mjs`; implement Session A and
   Session B and all schema assertions.
2. `send_decision_card` uses canonical property `input` only (never the
   `request` alias); invalid `{ template:'pr-review', input:{},
   dry_run:true }` returns `isError:true` with payload keys
   `ok,code,template,missing`, `MISSING_REQUIRED_EVIDENCE`, `missing[]`.
   `wait_for_decision` requires the resolved terminal case seeded via
   public `HitlRequestStore.register` + `resolve`, asserting
   `status:'resolved'`, `decision_resolved:true`,
   `resolution.choice_id:'approve'`, `timed_out:false` in addition to
   NOT_FOUND and TIMEOUT.
3. Seed stores/inboxes via a generated harness importing installed package
   `src/index.mjs` exports (`HitlRequestStore`, `normalizeDecisionRequest`,
   `createInboundInbox`, etc. — only exports verified in `00-context.md` §2).
   Session B uses the two-chat fixture (`oc_gate_sentinel_0001`/`om_gate_0001`
   and `oc_gate_sentinel_0002`/`om_gate_0002`) with `enqueue` →
   `claimEnrichment` → `completeEnrichment` so both groups are claimable,
   and asserts the exact order: peek 2; claim limit 1 takes chat 0001;
   wrong lease while `in_flight` returns `INBOX_LEASE_MISMATCH` and leaves
   state/bytes unchanged; correct lease acks; re-ack returns
   `already_acked`; second claim/ack takes chat 0002; final peek 0; invalid
   limits return `INVALID_TOOL_ARGUMENTS` with `arguments.limit` path.
4. Wire `--stage c7` and `all-offline`.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c7 --json`
PASS: `initialize` version `1.0.0`; 14 tools exact; dry-run card preview;
template validation `MISSING_REQUIRED_EVIDENCE`/`missing[]`; metrics keys;
wait NOT_FOUND/TIMEOUT/resolved; inbox `INBOX_NOT_CONFIGURED`; Session B
two-chat zero-loss/lease assertion order; network log empty; sentinel
absent.

**Definition of done:** C7 PASS; both sessions close cleanly; no network.

## W4-T9 — C8 isolated `CODEX_HOME` Codex CLI MCP smoke

**Requirements:** `REQ-W4-021`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c8-codex-cli.mjs` per
   `02-design.md` §10 with modes `auto|required|skip`, binary discovery,
   sandbox setup, installed `setup --client codex`, and `codex mcp list
   --json` / `codex mcp get agent-lark-ui --json` / empty-home isolation.
2. Wire `--codex-mode` in `run-gate.mjs` and `--stage c8`.
3. Record explicit SKIP code `SKIPPED_CODEX_UNAVAILABLE` only in `auto`; in
   `required` fail `C8_CODEX_MISSING`. Document that `codex` is a native
   Rust binary and does not load Node preloads (`NODE_OPTIONS=--require`),
   so C8 relies on sandbox isolation plus C10 snapshot/host-guard; `npm`
   is a Node.js program and does honor the preload (covered in C4/C5).

**Tests / verification:** on a machine with `codex`:
`--codex-mode required node scripts/release-gate/run-gate.mjs --stage c8 --json`
PASS; on absent-binary path fixture (e.g. `PATH` without codex) with
`--codex-mode auto` → SKIP; with `--codex-mode required` → FAIL. Host
`~/.codex` snapshot unchanged on a quiescent host.

**Definition of done:** C8 PASS (or documented deterministic skip in auto);
isolated config readback confirmed; host untouched.

## W4-T10 — C9 evidence check and C10 host pollution wrapper

**Requirements:** `REQ-W4-022`, `REQ-W4-023`, `REQ-W4-032`.

**Steps:**
1. Implement `scripts/release-gate/checks/c9-evidence.mjs` per
   `02-design.md` §11, including block markers, validation, sanitization,
   `--final`, `--expect-tarball-sha256`, `--expect-source-commit`, and the
   immutable-artifact assertions: block SHA equals expected
   (`C9_TARBALL_SHA_MISMATCH`); fresh `npm pack` from current HEAD equals
   block/expected SHA (`C9_PUBLISH_TARBALL_MISMATCH`); `git diff
   --name-only H1..HEAD` is exactly `docs/releases/v1.0.0.md`
   (`C9_DELTA_SCOPE_INVALID`).
2. Implement `scripts/release-gate/checks/c10-host-pollution.mjs` and wire
   classified pre/post snapshots (gate-owned deterministic roots vs broad
   live-host roots under quiescent-host prerequisite), env-isolation
   `assertIsolatedEnv` checks, host-guard log checks, worktree cleanliness,
   and sandbox cleanup in `run-gate.mjs` per `02-design.md` §12.
3. Add `c10_host_guard_selftest` covering the full guarded fs API surface
   (`appendFileSync`/`appendFile`/`fs.promises.appendFile`, `chmod`,
   `truncate`, `rmdir`, `cp`, `symlink`, `realpath`, `readlink`, `lutimes`,
   `openAsBlob`, `statfs`, `watch`/`watchFile`/`unwatchFile`,
   `exists`/`existsSync`, `mkdtempDisposableSync` when present, `.native`
   aliases, `Buffer`/`URL` path inputs, symlink-alias bypass), dedicated
   glob rule positives/negatives (string-array absolute pattern, brace
   alternative protected branch, `**/../protected/*`, relative protected
   `options.cwd`, pre-scan symlink-to-protected blocked before original,
   post-match canonical rejection, positive sandbox-only glob), runtime
   parity reflection over `Object.keys(fs)`/`Object.keys(fs.promises)`
   failing `C10_HOST_GUARD_SURFACE_DRIFT` on synthetic drift, plus env-leak
   positives/negatives, and ensure `all-offline` wraps C1–C8 with one
   snapshot pair.
4. Ensure `--stage c10` standalone (synthetic temp roots, deterministic)
   passes, `--stage all-offline` reports classified host pollution summary
   + C10 stage, and broad-root deltas report `C10_ENVIRONMENT_MUTATED` /
   `ENV_INVALIDATED` (`invalidation:'environmental'`, exit 1, rerun
   required) rather than a deterministic product failure.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c10 --json`
PASS; `--stage all-offline` PASS on a quiescent exclusive host with
`host_pollution.before_digest === after_digest`, `blocked_accesses:0`,
`mutated_roots:[]`, `invalidation:'none'`, `quiescent_prerequisite_met:true`;
fixture tests for gate-class vs environment-class `diffSnapshots` mutation
detection, `ENV_INVALIDATED` classification, env-leak cases, and `c9`
evidence PENDING/invalid/hash-mismatch/delta-scope/PASS cases.

**Definition of done:** C10 wrapper works across C1–C8 with deterministic
gate-owned assertions and explicit environmental invalidation; C9 evidence
checker enforces sanitization, exact tarball SHA, fresh-pack equality, and
H1→H2 delta scope.

## W4-T11 — Release process doc, structural release-notes shell, publish pre-flight, rollback, Gate 2 boundary

**Requirements:** `REQ-W4-024`–`028`.

**Ordering:** W4-T11 runs strictly after automated evidence tasks
(W4-T1–T10) and strictly before W4-T12. W4-T11 writes no measured evidence
and performs no approved-SHA comparison; W4-T12 populates measured evidence
and defines `H1`.

**Steps:**
1. Create `docs/release-process.md` per `02-design.md` §13.3 and
   `ADR-W4-013`: stage documentation, exact-HEAD sequence, npm publish
   pre-flight checklist, post-publish verification, rollback/deprecation
   protocol, Human Gate 2 approval record template, Wave 3.6 deferral scope
   note.
2. Create `docs/releases/v1.0.0.md` per §13.2 as a structurally complete
   shell: every required heading and C1–C10 matrix row present; measured
   sections (`## Dual-TZ test results`, `## Tarball manifest`, automated
   evidence cells, `## Verification`) contain explicit
   `<!-- W4-T12:PENDING -->` markers; C9 stays `PENDING`; non-measured
   sections (`## Release summary`, `## Upgrade notes from v0.9.2`,
   provenance lines) are written. Write no measured counts, tarball
   metadata, `H1` SHA, or approved-SHA values. The file is excluded from
   the npm tarball by `files` negation.
3. Finalize `CHANGELOG.md` `[1.0.0]` Why → What per §13.1; detailed logs
   remain only in `docs/releases/v1.0.0.md`.
4. Implement `scripts/release-gate/checks/release-docs.mjs`: validates
   CHANGELOG Why→What tokens, release notes required headings + C1–C10
   matrix rows + dual-TZ/tarball/upgrade/verification sections (missing
   heading/section fails `RELEASE_NOTES_SECTION_MISSING`), release-process
   required headings (missing file, section, or packed manifest entry fails
   `RELEASE_PROCESS_SECTION_MISSING`), no Wave 3.6 shipped claims in user
   docs, and sanitization patterns (secrets/tokens/live ids/internal host
   paths) in either release artifact failing
   `RELEASE_NOTES_SANITIZATION_FAILED`; with `--final`, any remaining
   `<!-- W4-T12:PENDING -->` marker fails
   `RELEASE_NOTES_SECTION_MISSING`. Wire `--stage release-docs` and
   `--final`; include negative sanitization tests in
   `test/release-gate-lib.test.mjs`.
5. Run only a non-publishing structural
   `npm publish --dry-run --access public` manifest check: confirm the
   manifest matches expected packed entries (including
   `docs/release-process.md`, now present in the working tree and packed)
   and excludes `docs/releases/v1.0.0.md`; compare `npm pack --dry-run
   --json` manifest structurally (baseline 115 → 116 entries). Do NOT
   compare against any C9/Gate 2-approved SHA in W4-T11 (none exists yet);
   the fresh-pack SHA-256 equality check with the C9-signed/Gate 2-approved
   tarball is executed post-`H1`/pre-publish by the operator per the process
   doc and re-verified on `H2` by `c9-evidence --final`.
6. Ensure `docs/release-process.md` and `docs/releases/v1.0.0.md` have zero
   broken links and pass leak guard; update any internal links in user docs
   if added.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage release-docs --json`
PASS on the structural shell (without `--final`; markers permitted);
`--stage release-docs --final --json` fails
`RELEASE_NOTES_SECTION_MISSING` while any
`<!-- W4-T12:PENDING -->` marker remains; negative tests cover missing
section (`RELEASE_NOTES_SECTION_MISSING`), missing release-process
file/section/packed entry (`RELEASE_PROCESS_SECTION_MISSING`), and
secret/internal-path content in both release artifacts
(`RELEASE_NOTES_SANITIZATION_FAILED`). `npm run check:docs-onboarding`,
`check:links`, `check:leaks`, and `check:tarball` PASS
(`docs/release-process.md` present in working tree and packed; 116 entries;
`docs/releases/v1.0.0.md` absent from pack). Structural
`npm publish --dry-run --access public` manifest excludes
`docs/releases/v1.0.0.md`; no approved-SHA comparison is performed. Raw
output is captured in the Phase 1 evidence handoff, not committed if it
contains machine paths.

**Definition of done:** release process doc complete and gate-validated;
release notes structurally complete shell with every required heading and
explicit W4-T12 placeholders; CHANGELOG finalized Why → What; structural
manifest/pack checks pass with release-process present, release notes
excluded, and no approved-SHA comparison or measured evidence written;
C9 remains the only manual pending item; Gate 2 boundary documented with
H1/H2/approved tarball SHA record.

## W4-T12 — Full verification, release-note evidence population, H1

**Requirements:** `REQ-W4-030`–`032`.

**Primary files:** `docs/releases/v1.0.0.md` (populate measured evidence
and tarball metadata, define `H1`; bug fixes only otherwise within closed
scope).

**Ordering:** W4-T12 runs strictly after W4-T11; it is the only task that
removes `<!-- W4-T12:PENDING -->` markers, records measured evidence, and
defines `H1`.

**Steps:**
1. Run:
   - `TZ=UTC npm test`
   - `TZ=Asia/Shanghai npm test`
   - `npm run check:leaks`
   - `npm run check:docs-onboarding`
   - `npm run check:tarball`
   - `npm run check:version`
   - `npm run check:links`
   - `node scripts/release-gate/run-gate.mjs --stage all-offline --json`
   - `node scripts/release-gate/run-gate.mjs --stage release-docs --json`
     (structural)
   - `node scripts/release-gate/run-gate.mjs --stage all --json` (C9
     `MANUAL_PENDING` expected until owner sign-off; capture the exact
     status)
   After step 2 replaces every `<!-- W4-T12:PENDING -->` marker, run
   `node scripts/release-gate/run-gate.mjs --stage release-docs --final
   --json` and confirm PASS with zero remaining markers.
2. Capture actual counts/durations, tarball metadata (filename, entries,
   packed/unpacked sizes, sha256/shasum/integrity), and gate report summary
   into `docs/releases/v1.0.0.md`; replace every
   `<!-- W4-T12:PENDING -->` marker with the measured automated evidence
   (sanitized; no machine paths); keep C9 `PENDING` until owner sign-off.
   The tarball is immutable because `docs/releases/v1.0.0.md` is excluded
   from `package.json#files`; pack from the release-prep tree, record the
   metadata in release notes, and re-pack to confirm identical SHA-256
   (no self-reference). This defines `H1`, the C9 tarball source commit.
   The `H1` commit SHA is recorded in the handoff and later in the `H2` C9
   block, not embedded in `H1`'s own release notes (a commit cannot contain
   its own SHA); `H1` notes contain the tarball metadata/SHA computed from
   the `H1` tree.
3. Fixed-point-free evidence protocol (no either/or alternative):
   - `H1` is the final source HEAD after W4-T12; its tarball SHA-256 is the
     immutable C9/Gate 2/published artifact.
   - Owner executes C9 checkpoints on the installed package from the `H1`
     tarball.
   - Implementer commits `H2` changing only `docs/releases/v1.0.0.md` (C9
     evidence block and finalized notes). Because that file is excluded
     from `files`, `H2` packs to the exact same SHA-256 as `H1`.
   - Post-`H1`/pre-publish: the operator executes the fresh-pack SHA-256
     equality check against the C9-signed/Gate 2-approved tarball per
     `docs/release-process.md`.
   - Re-run all gates on `H2`, including
     `node scripts/release-gate/run-gate.mjs --stage all --final
     --expect-tarball-sha256 <H1 sha>`; `c9-evidence --final` freshly packs
     current HEAD (`H2`) and asserts SHA equality with the signed/approved
     tarball (`C9_PUBLISH_TARBALL_MISMATCH`) and `git diff --name-only
     H1..H2 === docs/releases/v1.0.0.md` (`C9_DELTA_SCOPE_INVALID`).
   - Gate 2 approval names `H1`, `H2`, `H2` tree SHA, and the approved
     tarball SHA-256; operator/tag/publish uses those exact bytes and
     confirms fresh-pack SHA equality with the Gate 2-approved tarball
     immediately before publish.
4. Verify scope:
   - `git diff --stat origin/main...HEAD` shows only files in the closed
     allowed write scope (`04-contract.md` §7), including `package.json`
     metadata changes (10-entry `files` with v1.0.0 negation from W4-T2, 11
     scripts, `version` from W4-T3).
   - Zero changes to `src/` other than `src/mcp-server.mjs` line 140; zero
     changes to `bin/`, `skills/`, `examples/`, `.env.example`.
   - Zero forbidden vocabulary from `check:leaks`; zero host paths in
     committed evidence.
5. Do not merge; report HEAD SHA, PR URL/number, verification outputs, and
   gate report link to the coordinator for review and Gate 2.

**Tests / verification:** all commands above pass or report the expected
C9 `MANUAL_PENDING` before owner sign-off; `release-docs --final` passes
with zero remaining `<!-- W4-T12:PENDING -->` markers; fresh pack before
and after note population is identical; `all-offline` runs on a quiescent
exclusive host with `invalidation:'none'`, `before_digest ===
after_digest`, `blocked_accesses:0`; exact counts recorded in
`docs/releases/v1.0.0.md` and the handoff.

**Definition of done:** Phase 1 PR is green, scoped, and ready for owner
C9 sign-off and Gate 2; release notes contain complete measured evidence
and zero placeholders; tarball bytes from `H1` and `H2` are byte-identical
and fixed-point-free; `H1` SHA is recorded in the handoff and `H2` C9
block, not embedded in `H1`'s own notes.

## Definition of done (Phase 1 overall)

- C1–C10 acceptance criteria `AC-01`–`AC-35` in `04-contract.md` §5 are
  satisfied or explicitly `MANUAL_PENDING` only for C9 until owner sign-off.
- All new guards and gate libraries have unit tests; `npm test` passes in
  both `TZ=UTC` and `TZ=Asia/Shanghai`.
- `check:leaks`, `check:docs-onboarding`, `check:tarball`, `check:version`,
  `check:links` pass.
- `gate:release --stage all-offline` passes on a quiescent exclusive host
  with zero host pollution (`invalidation:'none'`, `before_digest ===
  after_digest`, `blocked_accesses:0`) and zero network attempts in C5/C7;
  broad-root mutation produces `ENV_INVALIDATED` and rerun, not pass.
- W4-T2, W4-T3, and W4-T4 were landed in one atomic commit; no intermediate
  task-only commit is claimed green.
- `docs/releases/v1.0.0.md` and `docs/release-process.md` contain all
  required sections; `CHANGELOG.md` is Why → What.
- Wave 3.6 remains deferred and is not claimed anywhere as shipped.
- No merge, tag, release, live service change, publish, or registry write
  occurred in the worker.
