# 04 — Contract (Wave 4, Item #66 — v1.0.0 Release Gate & First npm publish)

| Field | Value |
| --- | --- |
| **Contract-Status** | DRAFT — Phase 0 frozen for Gate 1 review; not approved or implemented |
| **Feature** | agent-lark-ui Wave 4 — v1.0.0 Release Gate & First npm publish (Slice C C1–C10) |
| **Feature Slug** | `wave4-v1-release-gate-and-npm-publish` |
| **Feature Branch** | `JustinIanAI/wave4-v1-phase0-contract` |
| **Base Commit** | `2453be2e38435d1611daec7ff0c84590404a71ae` (`origin/main`, `v0.9.2`) |
| **Spec Anchors** | `00-context.md`, `01-decisions.md` (`ADR-W4-001`–`014`), `02-design.md`, `03-tasks.md`, `05-evidence.md` |
| **Freeze Rule** | After Gate 1 approval, any behavior change requires a new ADR and this contract's SHA-256 (recorded in `05-evidence.md`) must be re-pinned. |

## 1. Purpose

Freeze the acceptance contract for promoting `v0.9.2` to `v1.0.0` through a
complete release gate: (C1) package metadata and tarball hygiene; (C2) version
consistency `0.9.2` → `1.0.0` across package, lockfile, 7 bins, MCP server,
HTTP `User-Agent`, CHANGELOG, and release notes; (C3) user documentation and
anti-drift gates for the published-on-npm era; (C4) clean isolated `/tmp`
tarball install E2E; (C5) offline tarball smoke with network blocked; (C6)
isolated CLI onboarding E2E; (C7) MCP stdio E2E against the installed package;
(C8) isolated `CODEX_HOME` local Codex CLI MCP smoke; (C9) owner live Feishu
tenant sign-off; and (C10) a zero host pollution gate. It also freezes the
release artifacts (`CHANGELOG.md` Why → What, `docs/releases/v1.0.0.md`,
`docs/release-process.md`), the first `npm publish` pre-flight and rollback
protocol, the Human Gate 2 / `bot:发版运维官` execution boundary, and the
Wave 3.6 deferral decision checkpoint.

This Phase 0 PR is documentation-only: exactly the six files in this
directory, zero source/test/script/doc/skill/package/lockfile changes, version
frozen at `0.9.2`. Wave 4 adds zero runtime features beyond the version string.

## 2. Scope

### 2.1 In scope

- Phase 0: this six-file contract capsule.
- Phase 1 (after Gate 1 and after the Wave 3.6 Decision Checkpoint is
  resolved): all 32 technical requirements in §4, acceptance criteria
  `AC-01`–`AC-35` in §5, and the closed Allowed Write Scope in §7.
- Release gate stages C1–C10, release artifacts, pre-flight checklist,
  rollback/deprecation protocol, and owner/operator release boundary.

### 2.2 Out of scope

- Any implementation in this Phase 0 PR; merge, tag, GitHub Release, live
  service change, or `npm publish` by workers; direct writes to
  `.loopx/registry.json` or `~/.loopx/registry.global.json`.
- Wave 3.6 `INB-001` (Message Recall), `INB-002` (Message Append), `INB-003`
  (Priority Interrupt / Steer) unless the owner explicitly pulls them in at
  the Gate 1 Decision Checkpoint, which invalidates this capsule and requires
  a new approved contract.
- New runtime features, templates, card kinds, MCP tools (count remains 14),
  protocol/store schema changes, config precedence changes, new env vars,
  dependency changes, devDependencies, CI workflow files, or bundling/build
  tooling.
- Editing historical docs (`docs/releases/v0.6.0.md`–`v0.9.2.md`, old
  `CHANGELOG.md` sections, `specs/archive/**`).
- Creating or requiring `docs/middleware-architecture-and-v1-roadmap.md`
  (absent at base and in git history).

## 3. Definitions

- **Release gate**: `scripts/release-gate/run-gate.mjs`, an orchestrator with
  stages `static`, `c1`–`c10`, `release-docs`, `all-offline`, `all`; zero
  external dependencies; Node.js builtins only.
- **Sandbox**: a unique directory created under `os.tmpdir()` by
  `fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-'))` with
  isolated `HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, npm cache, and logs;
  removed on exit unless `--keep`.
- **Protected roots (host)**: `~/.codex`, `~/.claude`, `~/.cursor`,
  `~/.config/agent-lark-ui`, `~/Library/LaunchAgents`, the paired macOS
  system daemon plist directory `~/Library/Launch` + `Daemons`,
  `~/.config/systemd/user`, `~/.loopx`,
  `<repo>/.loopx`, `<repo>/.env`, `<repo>/.runtime`, plus any parent-env
  `AGENT_ENV_FILE`, `FEISHU_ENV_FILE`, `FEISHU_BRIDGE_ENV_FILE`,
  `AGENT_HITL_STORE`, `FEISHU_HITL_STORE`, or `AGENT_LARK_INBOUND_INBOX_DIR`
  path resolved before the gate starts. Snapshot roots are classified:
  gate-owned deterministic roots (`<repo>/.loopx`, `<repo>/.env`,
  `<repo>/.runtime`, and explicit LoopX registry files) and broad live-host
  roots (all other HOME roots and live parent paths) whose equality requires
  a quiescent, exclusive host. Mutation of a gate-owned root is a
  deterministic product failure (`C10_HOST_MUTATED`); mutation of a broad
  root is environmental invalidation (`C10_ENVIRONMENT_MUTATED`,
  `ENV_INVALIDATED`, rerun required).
- **Tarball manifest**: the JSON output of `npm pack --dry-run --json`
  (single pack) listing `name`, `version`, `filename`, `files[]`,
  `entryCount`, `size`, `unpackedSize`, `shasum`, `integrity`.
- **Exact HEAD**: the publish commit SHA `H2` approved at Gate 2; C9 source
  commit `H1` differs from `H2` only by the excluded release notes, the
  merged `main` tree must equal the approved `H2` tree, and the approved
  tarball SHA-256 must equal a fresh pack of `H2` (and the C9-signed tarball
  from `H1`).
- **Immutable C9 release tarball**: the `.tgz` produced from C9 source
  commit `H1` (after W4-T12). `docs/releases/v1.0.0.md` is excluded from
  `package.json#files` by `"!docs/releases/v1.0.0.md"`; the later evidence
  commit `H2` changes only that excluded file, so `H1` and `H2` pack to
  byte-identical tarball bytes (npm pack determinism verified). The
  C9-signed SHA-256, the Gate 2-approved SHA-256, and the published tarball
  SHA-256 are the same artifact; there is no self-hash loop.
- **Sentinel**: a synthetic placeholder value used in gate fixtures (for
  example `secret-sentinel-gate-...`, `oc_gate_sentinel_...`,
  `app_id_sentinel_gate_...`) that must never appear in output or committed
  evidence.
- **Why → What**: `CHANGELOG.md` structure where each release states the
  purpose (`Why`) then a concise summary of the changes (`What`); detailed
  verification logs live in `docs/releases/v1.0.0.md`.
- **Human Gate 2**: owner approval after Gate 1-approved implementation, all
  automated gates, and C9 PASS; names `H1`, publish HEAD `H2`, `H2` tree
  SHA, and the approved immutable tarball SHA-256; authorizes
  `bot:发版运维官` to merge `H2`, tag `v1.0.0`, create the GitHub Release,
  upgrade the live service, and perform the first `npm publish` of those
  exact bytes.
- **Wave 3.6 deferral**: `INB-001`, `INB-002`, `INB-003` are deferred to
  after `v1.0.0` (default recommended) unless pulled in by owner decision at
  Gate 1.

## 4. Technical Requirements

### C1 — Package Metadata & Tarball Hygiene

- **REQ-W4-001 — Package metadata invariants.** `package.json` keeps:
  `name: agent-lark-ui`; strict semver `version`; non-empty `description`;
  `type: module`; `license: MIT`; non-empty `author`; `repository.url` =
  `https://github.com/JustinIanAI/agent-lark-ui.git` (or https equivalent);
  `homepage: https://github.com/JustinIanAI/agent-lark-ui#readme`;
  `bugs.url: https://github.com/JustinIanAI/agent-lark-ui/issues`;
  `keywords` ≥ 10 unique non-empty; `engines.node: >=22.0.0`; absent/false
  `private`; absent `publishConfig`; exactly the 7 baseline `bin` entries
  (files exist, mode `0755`, shebang `#!/usr/bin/env -S node --`); exactly
  the 2 baseline `exports` keys with existing targets; exact 10-entry
  `files` array in baseline order plus the final exclusion negation:
  `["src","bin","docs","examples","skills","CHANGELOG.md","README.md","LICENSE",".env.example","!docs/releases/v1.0.0.md"]`;
  runtime `dependencies` exactly `{"@larksuiteoapi/node-sdk":"^1.46.0"}`;
  no dev/optional/peer/bundled dependencies; `scripts` exactly the 11-script
  set (the 7 baseline scripts byte-identical plus `check:version`,
  `check:tarball`, `check:links`, `gate:release`). The `files` negation is
  what keeps `docs/releases/v1.0.0.md` out of the npm tarball so C9 evidence
  edits never change published bytes; the 10-entry `files` and 11-script
  metadata land in the atomic W4-T2/W4-T3/W4-T4 commit boundary together
  with the version bump to `1.0.0`. All four new script targets exist at
  that boundary: `run-gate.mjs` (W4-T1), `tarball-hygiene-guard.mjs`
  (W4-T2), `version-consistency-guard.mjs` (W4-T3), and
  `docs-link-guard.mjs` (W4-T4).
- **REQ-W4-002 — Tarball manifest allowlist and hygiene.** `npm pack
  --dry-run --json` (one pack) must: report `name: agent-lark-ui`,
  `version` equal to package version, `filename:
  agent-lark-ui-${version}.tgz`; include required entries (`package.json`,
  `README.md`, `CHANGELOG.md`, `LICENSE`, `.env.example`, 7 `bin/*.mjs`,
  `src/index.mjs`, `skills/agent-lark-ui/SKILL.md` + all 9
  `skills/agent-lark-ui/references/*.json`, the 4 user docs,
  `docs/protocol.md`, `docs/card-previews.md`, both
  `docs/permissions/*.json`, the 8 historical
  release notes `docs/releases/v0.6.0.md`–`docs/releases/v0.9.2.md`, and
  every `examples/*` file; `docs/release-process.md` is required in the
  packed manifest whenever that file exists in the working tree — it is
  absent before W4-T11 (so the W4-T2/T3/T4 boundary is green), and from
  W4-T11 onward `release-docs` requires the file and its sections and a
  pack missing the file fails `PACK_REQUIRED_MISSING`); contain only paths under allowed prefixes
  (`package.json`, `README.md`, `CHANGELOG.md`, `LICENSE`, `.env.example`,
  `bin/`, `src/`, `docs/`, `examples/`, `skills/`); exclude `test/`,
  `specs/`, `scripts/`, `.github/`, `.git/`, `.runtime/`, `.loopx/`,
  `node_modules/`, `package-lock.json`, any `.env`/`.env.*` other than
  `.env.example`, any `*.log`, any `*.tgz`, and the exact entry
  `docs/releases/v1.0.0.md` (fails `PACK_EVIDENCE_INCLUDED`); pin
  `entryCount === files.length && files.length > 0` (mismatch fails
  `PACK_ENTRY_COUNT_MISMATCH`); keep packed `size <= 786432` bytes and
  `unpackedSize <= 3145728` bytes; keep `.env.example` placeholder-only and
  packed text free of real-looking credentials/chat ids/host home prefixes
  (patterns composed from fragments so the guard passes `check:leaks`).
  `docs/releases/v1.0.0.md` exists in the repository/GitHub Release only,
  never in the tarball; it is never a required packed entry and is
  always rejected if unexpectedly present (`PACK_EVIDENCE_INCLUDED`).
  Entry-count pin is equality, not a fixed number: baseline pack is 115
  entries; after W4-T11 adds `docs/release-process.md` the repo pack has
  116 entries.
- **REQ-W4-003 — Tarball hygiene guard contract.** New zero-dependency
  `scripts/tarball-hygiene-guard.mjs` exports `RULES` and
  `runGuard({ root, packJson })`, accepts `--root/--json/--help/--no-pack`,
  exits `0` clean / `1` findings / `2` usage, returns deterministic sorted
  findings with stable `code`s, does not write inside `root`, and has
  `test/tarball-hygiene-guard.test.mjs` covering every rule positively and
  negatively via injected `packJson` (unit tests never invoke npm),
  including packed `docs/releases/v1.0.0.md` rejection
  (`PACK_EVIDENCE_INCLUDED`), missing historical release note rejection,
  `PACK_ENTRY_COUNT_MISMATCH`, the 10-entry `files` array, a valid case
  where `docs/release-process.md` is absent from the working tree before
  W4-T11, and a failing case where it exists in the working tree but is
  omitted from the injected pack manifest (`PACK_REQUIRED_MISSING`). The
  `check:tarball` script key is part of the 11-script exact set.

### C2 — Version Consistency `0.9.2` → `1.0.0`

- **REQ-W4-004 — Canonical version sync.** `package.json#version` is
  canonical (`0.9.2` in Phase 0; `1.0.0` in Phase 1). `package-lock.json`
  root `version` and `packages[""].version` equal it. `src/mcp-server.mjs`
  exports `MCP_SERVER_VERSION` equal to it (`src/mcp-server.mjs:140`;
  `'1.0.0'` in Phase 1). Dependency tree entries in the lockfile are not
  rewritten.
- **REQ-W4-005 — Runtime version surfaces.** All 7 bins (`agent-lark-ui`,
  `agent-lark-send`, `agent-lark-reply`, `agent-lark-bridge`,
  `agent-lark-image`, `agent-lark-table`, `agent-lark-mcp`) print exactly
  `${version}\n` for `--version`/`-v` with exit `0` and empty stderr; MCP
  `initialize` returns `serverInfo: { name: 'agent-lark-ui', version:
  MCP_SERVER_VERSION }`; HTTP `User-Agent` continues to be dynamically
  derived as ``agent-lark-ui/${readPackageVersion({ packageRoot })}`` in
  `src/adapters/webhook.mjs` with no hard-coded version literal in `src/`.
- **REQ-W4-006 — Changelog and release notes version anchor.**
  `CHANGELOG.md` has `## [1.0.0] - YYYY-MM-DD` as the first released
  section after `## Unreleased`, in Why → What form. `docs/releases/v1.0.0.md`
  exists in the repository and contains `v1.0.0`; it is excluded from the
  npm tarball by `package.json#files` negation. Historical `CHANGELOG.md`
  sections and `docs/releases/v0.6.0.md`–`v0.9.2.md` are unchanged.
- **REQ-W4-007 — Version consistency guard contract.** New zero-dependency
  `scripts/version-consistency-guard.mjs` exports `RULES` and `runGuard`,
  supports `--root/--json/--help/--skip-runtime/--expected-version`, exits
  `0/1/2`, and fails closed with stable codes: `VERSION_PACKAGE_INVALID`,
  `VERSION_LOCKFILE_MISMATCH`, `VERSION_LOCKFILE_INVALID`,
  `VERSION_MCP_MISMATCH`, `VERSION_MCP_LITERAL_MISSING`,
  `VERSION_UA_NOT_DYNAMIC`, `VERSION_BIN_MISMATCH`,
  `VERSION_MCP_INIT_MISMATCH`, `VERSION_CHANGELOG_MISSING`,
  `VERSION_RELEASE_NOTES_MISSING`, `VERSION_DOC_STALE`,
  `VERSION_TEST_LITERAL_STALE` (any literal matching `/0\.9\.2/` in
  `test/*.mjs`; other fixture versions such as `0.1.0`/`2.3.4` are allowed).
  It is generic over the current package version, cleans its temp dirs, and
  has `test/version-consistency-guard.test.mjs`. Release-prep removes all
  17 `0.9.2` literal occurrences across the seven test files
  (`test/cli-unified.test.mjs` 3, `test/mcp-inbound-inbox.test.mjs` 1,
  `test/cli-config-precedence.test.mjs` 1,
  `test/user-docs-onboarding-guard.test.mjs` 5, `test/cli-setup.test.mjs`
  1, `test/cli-onboarding.test.mjs` 2,
  `test/security-external-template.test.mjs` 4), deriving package version
  or expecting `1.0.0`, without changing test intent, in the atomic
  W4-T2/W4-T3/W4-T4 commit boundary. `check:version` is part of the
  11-script exact set.

### C3 — User Documentation & Anti-Drift Gates

- **REQ-W4-008 — Published-era user documentation.** `README.md`,
  `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, and
  `docs/AGENT-ONBOARDING.md` each contain at least one registry-primary
  install line matching `/\bnpm\s+install\s+(?:-g\s+)?agent-lark-ui\b/` or
  `/\bnpx\s+--yes\s+--package\s+agent-lark-ui\s+--\b/`; retain the `v1.0.0`
  tag tarball and clone as fallback; state
  `## Current limitations (v1.0.0)` with all still-true limitations and all
  `LIMITATION_TOKENS`; remove all baseline unpublished wording ("not yet
  published on the npm registry", "registry install is planned",
  "registry installation is planned", "not on npm yet"); `AGENT-ONBOARDING`
  contains the literal `npm install -g agent-lark-ui`; retain all baseline
  required tokens and valid relative links; do not claim Wave 3.6 features
  exist; contain no internal ADR/REQ/task vocabulary. `SKILL.md`,
  `docs/protocol.md`, and `docs/card-previews.md` stay unchanged unless a
  link/version reference requires a targeted edit within scope.
- **REQ-W4-009 — Onboarding guard final 23-rule contract.** All 22 baseline
  `RULES` IDs are retained (including actual `R2_LIMITATIONS_MISSING`,
  `R2_TOKEN_MISSING`, `R2_TERM_MISSING`, `R3_REGISTRY_INSTALL`,
  `R5_PACKAGING`, `R6_VERSION_DRIFT`, `R7_NPM_SCRIPT`) and one new ID
  `R2_UNPUBLISHED_CLAIM` is appended → exactly 23 rules. Constants derive
  from `package.json#version`: `LIMITATIONS_HEADING`/`QUICKSTART_HEADINGS`
  use ``## Current limitations (v${version})`` (no `v0.9.1` literal);
  `LIMITATION_TOKENS` exact 8 tokens
  ``[`v${version}`, 'agent-lark-bridge', 'AGENT_WEBHOOK_URL',
  'wait_for_decision', 'FEISHU_CHAT_ID', '--chat-id', 'FEISHU_DOMAIN',
  'open.feishu.cn']`` (no install-copy tokens; missing emits
  `R2_LIMITATIONS_MISSING`); `ONBOARDING_PHRASES` exact 5 phrases
  ``['never echo', 'explicit confirmation', 'npm install -g agent-lark-ui',
  `v${version}`, 'FEISHU_DOMAIN']`` (missing emits `R2_TOKEN_MISSING`);
  `PUBLISHED_ERA_FORBIDDEN` exact 4 phrases `['not yet published on the npm
  registry', 'registry install is planned', 'registry installation is
  planned', 'not on npm yet']` scanned case-insensitively over the four user
  docs → `R2_UNPUBLISHED_CLAIM`; registry presence rule over all four user
  docs uses `REGISTRY_INSTALL_PATTERN = /\bnpm\s+install\s+(?:-g\s+)?agent-lark-ui\b/`
  or npx form (missing → `R3_REGISTRY_INSTALL`, no per-line version
  annotation requirement); version allowlist is ``new Set([`v${version}`])``
  (other `vX.Y.Z` → `R6_VERSION_DRIFT`); tarball URLs require
  `v${version}`. Keeps zero external imports, `--root/--json/--help`, exit
  `0/1/2`, R1 baseline file/schema/scope checks, R5 `.env.example`/no
  `specs/`, R7 exact `check:docs-onboarding`.
  `test/user-docs-onboarding-guard.test.mjs` fixtures move to the published
  era (version derived from fixture package.json) with new negatives for
  each forbidden phrase, missing registry install, stale versions/heading,
  missing onboarding phrase/limitation token, and exact 23-rule lock; no
  baseline negative test is removed.
- **REQ-W4-010 — Docs link and internal-vocabulary isolation guard.** New
  zero-dependency `scripts/docs-link-guard.mjs` exports `RULES` and
  `runGuard`, accepts `--root/--json/--help`, exits `0/1/2`, scans
  `README.md`, `docs/**/*.md`, `skills/**/SKILL.md` for relative markdown
  and HTML links (ignoring fenced/inline code, `http(s)`, `mailto:`,
  `tel:`, `#fragments`), fails `DOCS_LINK_BROKEN` / `DOCS_LINK_OUTSIDE_ROOT`
  on missing/escaping targets, fails `README_INTERNAL_VOCAB` for
  `ADR-`, `REQ-W`, `specs/`, `LoopX`, `Phase 0`, `Gate 1`, `Gate 2`,
  `contract hash`, `W35-`, `W4-T` in README and `DOCS_INTERNAL_VOCAB` for
  `ADR-`, `REQ-W`, `specs/` in other user docs, and `specs/` links in
  `docs/releases/**`. Has `test/docs-link-guard.test.mjs`. Add
  `package.json` script `check:links`.

### C4 — Clean `/tmp` Tarball Install E2E

- **REQ-W4-011 — Isolated install and bin resolution.** C4 creates a fresh
  sandbox under `os.tmpdir()`, runs `npm pack --json --pack-destination
  <sandbox>/pack` from the repo root, asserts exactly one
  `agent-lark-ui-${version}.tgz`, installs with `npm install --prefix
  <sandbox>/project --no-audit --no-fund --ignore-scripts --no-save
  <tgz>`, asserts installed `agent-lark-ui/package.json` version equals
  `${version}`, `@larksuiteoapi/node-sdk` is installed, installed tree
  contains no `test/`, `specs/`, `scripts/`, repo `package-lock.json`, or
  `docs/releases/v1.0.0.md` (excluded from the immutable tarball),
  all 7 bin shims and targets exist (targets executable), each bin via shim
  and direct `node` prints `${version}\n` for `--version` and exits `0`
  for `--help` with non-empty usage, `npm ls --omit=dev --json` exits `0`
  clean, and the sandbox is removed unless `--keep`. No repository
  devDependencies are used.
- **REQ-W4-012 — C4 check contract.** New
  `scripts/release-gate/checks/c4-tarball-install.mjs` runs inside
  `run-gate.mjs` `--stage c4` and `all-offline`, spawns shell-free with
  sandbox env + host guard, records `tarball_sha256` and manifest summary,
  emits check names `pack_manifest`, `tarball_naming`, `install`,
  `installed_version`, `runtime_dependency`, `installed_tree_hygiene`,
  `bin_shims`, `bin_targets`, `bin_version`, `bin_help`, `npm_ls`, and
  fails closed with `C4_PACK_FAILED`, `C4_TARBALL_NAME_INVALID`,
  `C4_INSTALL_FAILED`, `C4_INSTALLED_VERSION_MISMATCH`,
  `C4_DEPENDENCY_MISSING`, `C4_INSTALLED_TREE_LEAK`,
  `C4_BIN_SHIM_MISSING`, `C4_BIN_TARGET_MISSING`,
  `C4_BIN_VERSION_MISMATCH`, `C4_BIN_HELP_FAILED`, `C4_NPM_LS_FAILED`,
  `C4_NETWORK_UNAVAILABLE`.

### C5 — Offline Tarball Smoke

- **REQ-W4-013 — Offline local-only smoke.** Using the C4 installed
  package with the network blocker preload (`NODE_OPTIONS=--require
  scripts/release-gate/lib/network-block.cjs`, proxy env set to
  `http://127.0.0.1:9`, no Feishu credentials/webhook in env), C5 verifies
  the actual CLI shapes:
  - `agent-lark-ui --help`/`help` (exit 0, 8 subcommands); `doctor
    --env-file <sandbox sentinel env> --json` → exit 0, JSON keys
    `ok,version,env_file,store_path,checks`, `ok:true`, exact 9 checks in
    order `node_version:ok`, `package_version:ok`, `env_file:ok`,
    `app_id:ok`, `app_secret:ok`, `chat_id_default:ok`, `hitl_store:warn`,
    `store_writable:ok`, `webhook_url:ok`; `token_probe` absent; zero
    writes; no secret echo.
  - `agent-lark-send --list-templates --json` → exit 0, keys `ok,templates`
    with `ok:true`, 8 built-in names. `--template pr-review --schema` → exit
    0, bare JSON keys `template,schema_version,json_schema,minimal_example`
    (no `ok` envelope). `--blocks-schema` → exit 0, bare JSON Schema keys
    `$schema,$id,title,description,type,maxItems,items,$defs` (no `ok`
    envelope; `type:'array'`; `$id` ends `/schemas/blocks-v1.json`).
  - Template dry-runs (exit 0, exact keys
    `ok,dry_run,request_id,card_schema,template,blocks,card`; `ok:true`,
    `dry_run:true`, `card_schema:'2.0'`, `card.schema:'2.0'`, no
    `message_id`): `--template pr-review --request
    <package>/examples/pr-review-request.json --dry-run --json` and
    `--template release-approval --request
    <package>/examples/release-approval-request.json --dry-run --json`
    (`--template` mandatory).
  - `agent-lark-reply --format card --title "Offline smoke" --text "Hello"
    --dry-run --json` → exit 0, keys
    `ok,dry_run,target,format,chunks,warnings,card_schema,payloads`;
    `target:null`, `format:'card'`, `chunks:1`, `card_schema:'2.0'`;
    `payloads[0].msg_type:'interactive'`,
    `JSON.parse(payloads[0].content).schema:'2.0'`.
  - `agent-lark-table --table
    <package>/examples/table-native-metrics.json --dry-run --json` → exit
    0, keys `ok,dry_run,mode,requested_mode,table,target,card_schema,card,message`;
    `mode:'native_table'`, `requested_mode:'auto'`, `target:null`,
    `card_schema:'2.0'`, `card.schema:'2.0'`.
  - Template validation: write temp `{"request_id":"req_gate_invalid"}`;
    `agent-lark-send --template pr-review --request <tmp> --dry-run --json`
    → exit 2, stdout JSON exact keys `ok,code,template,missing`
    (`ok:false`, `code:'MISSING_REQUIRED_EVIDENCE'`,
    `template:'pr-review'`, `missing` non-empty array of
    `{field,why,hint}`), one human stderr line `agent-lark-send: template
    "pr-review" validation failed (MISSING_REQUIRED_EVIDENCE).`, no stack
    trace, no sentinel echo. No raw `DecisionRequest` JSON error shape is
    asserted.
  - Local store readback via generated harness importing public
    `src/index.mjs` exports: `normalizeDecisionRequest` +
    `new HitlRequestStore({filePath: <sandbox store>})`, `register` request
    `req_gate_c5`, assert `status:'pending'`, `resolve('req_gate_c5',
    {choice_id:'approve', choice_label:'Approve', input_text:'',
    operator_id:'ou_gate_sentinel', resolved_at:'2026-12-21T00:00:00.000Z',
    event_id:'evt_gate_sentinel'})`, assert `status:'resolved'` and
    `decision_resolved:true`; then `agent-lark-send --outbox-status --store
    <sandbox store> --json` and `--metrics --store <sandbox store> --json`
    exit 0 with JSON without host writes.
  - Zero sentinel values in any output; zero lines in `GATE_NETWORK_LOG`.
- **REQ-W4-014 — Network blocker and C5 check contract.** New
  `scripts/release-gate/lib/network-block.cjs` intercepts `net`, `tls`,
  `dns`, `http`, `https`, and `fetch`, logs attempts to
  `GATE_NETWORK_LOG`, throws `GATE_NETWORK_BLOCKED`, and fails closed via a
  `patch-failed` marker. New
  `scripts/release-gate/checks/c5-offline-smoke.mjs` runs the self-test
  (spawned `fetch` must be blocked), all commands above, and fails closed
  with `C5_NETWORK_ATTEMPTED`, `C5_NETWORK_BLOCKER_UNAVAILABLE`,
  `C5_COMMAND_FAILED`, `C5_OUTPUT_ASSERTION_FAILED`,
  `C5_SECRET_ECHOED`, `C5_STORE_READBACK_FAILED`.

### C6 — CLI Onboarding E2E

- **REQ-W4-015 — `doctor` presence-only.** Three distinct contracts in an
  isolated sandbox with installed `agent-lark-ui doctor --env-file <path>
  --json`:
  1. Missing explicit env file: exit `2`, stdout exactly empty (no JSON/no
     checks), stderr single human line
     `agent-lark-ui doctor: Env file not found: <path>`; no store created;
     mismatch fails `C6_DOCTOR_CONFIG_ERROR`.
  2. Existing empty env file: exit `1`, JSON exact keys
     `ok,version,env_file,store_path,checks`, `ok:false`, exactly 9 checks
     in order `node_version:ok`, `package_version:ok`, `env_file:ok`,
     `app_id:fail`, `app_secret:fail`, `chat_id_default:warn`,
     `hitl_store:warn`, `store_writable:ok`, `webhook_url:warn`;
     `token_probe` absent; zero writes; no sentinel echo; mismatch fails
     `C6_DOCTOR_CONTRACT_MISMATCH`.
  3. After `init` with sentinel credentials/chat id/webhook: exit `0`,
     `ok:true`, same JSON keys and 9-check order with `node_version`,
     `package_version`, `env_file`, `app_id`, `app_secret`,
     `chat_id_default`, `store_writable`, `webhook_url` all `ok` and
     `hitl_store` `warn`; `token_probe` absent; zero writes (store path
     absent; violation fails `C6_DOCTOR_WROTE_STORE`); never echoes sentinel
     app id, app secret, webhook token, or chat id. `--live` is never
     invoked in C6.
- **REQ-W4-016 — `init` permission and refusal contract.** Installed
  `agent-lark-ui init --env-file <sandbox config path> --app-id
  <sentinel> --app-secret <sentinel> --chat-id <sentinel> --webhook-url
  <sentinel> --json` exits `0`, writes the env file atomically with mode
  `0600` inside a `0700` parent, never echoes the secret/webhook token;
  a second run without `--force` exits `1` with JSON
  `code:'ENV_FILE_EXISTS'` and leaves file bytes/mtime unchanged;
  `--dry-run --force` writes nothing; `--force` updates atomically with
  mode `0600`.
- **REQ-W4-017 — `setup --client codex|claude|cursor --install-skill`
  isolation and idempotency.** For each client in isolated sandbox
  (`HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, cwd sandbox): `--dry-run
  --install-skill --json` exits `0` and creates nothing; the first real
  run exits `0`, writes the canonical config with mode `0600` at the
  client default (`$CODEX_HOME/config.toml` with
  `[mcp_servers.agent-lark-ui]` + `command`/`args = []`/`env =
  { AGENT_ENV_FILE = "<env>" }`; claude `<cwd>/.mcp.json`; cursor
  `~/.cursor/mcp.json` with `mcpServers["agent-lark-ui"]`), honors `--out`,
  installs 10 skill files (`SKILL.md` + 9 sorted `references/*.json`)
  byte-identical to the installed package's `skills/agent-lark-ui/` with
  skill dir and `references` mode `0700`; the second real run exits `0`
  with status `already_configured`/`config_changed:false`, config bytes
  identical, config mtime unchanged, and skills byte-identical; zero
  sentinel echo. New
  `scripts/release-gate/checks/c6-cli-onboarding.mjs` fails closed with
  exact codes `C6_DOCTOR_CONFIG_ERROR`, `C6_DOCTOR_CONTRACT_MISMATCH`,
  `C6_DOCTOR_WROTE_STORE`, `C6_INIT_FAILED`, `C6_SETUP_FAILED`,
  `C6_SKILL_COPY_MISMATCH`, `C6_SECRET_ECHOED`, `C6_PATH_ESCAPED`.

### C7 — MCP stdio E2E

- **REQ-W4-018 — Protocol, version, and tool schema completeness.** Spawn
  installed `agent-lark-mcp` over stdin/stdout with newline-delimited
  JSON-RPC 2.0 and the network blocker. Verify `initialize` returns
  `protocolVersion` echoed (`2024-11-05`), `serverInfo.name ===
  'agent-lark-ui'`, `serverInfo.version === package version`,
  `capabilities.tools.listChanged === false`, non-empty `instructions`;
  `notifications/initialized` accepted with no response; `ping` returns
  `{}`; `tools/list` returns exactly 14 tools in baseline order
  (`list_decision_templates`, `get_decision_template_schema`,
  `get_ui_blocks_schema`, `send_decision_card`,
  `invalidate_decision_card`, `cancel_decision_card`,
  `mark_decision_applied`, `mark_decision_failed`,
  `get_decision_status`, `get_decision_metrics`, `wait_for_decision`,
  `peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages`),
  each with non-empty description, `inputSchema.type === 'object'`, and
  `additionalProperties === false`; spot-check closed properties:
  `send_decision_card` 11 baseline properties; `wait_for_decision` 4
  properties with `required:['request_id']`, request id pattern/max 128,
  `timeout_ms` integer `0..600000`, `poll_interval_ms` `10..5000`;
  `get_decision_metrics` 3 properties (`store_path`, `since`, `reconcile`);
  inbox tools limits `1..500`, `1..50`, `1..500` message ids + optional
  `lease_id`.
- **REQ-W4-019 — Deterministic local tool calls.** Against installed
  `agent-lark-mcp` with sandbox env/store and network blocked: verify
  `list_decision_templates` (`ok:true`, 8 built-in templates),
  `get_decision_template_schema` valid + `UNKNOWN_TEMPLATE`,
  `get_ui_blocks_schema`; `send_decision_card` dry-run uses the canonical
  `input` property only (`{template:'pr-review', input:<example JSON>,
  dry_run:true, store_path}`) and returns `isError:false`, `ok:true`,
  `dry_run:true`, `card_schema:'2.0'`, `card`, `request_id`, no
  `message_id`, no store write; invalid `{template:'pr-review', input:{},
  dry_run:true}` returns `isError:true`, payload exact keys
  `ok,code,template,missing` (`ok:false`,
  `code:'MISSING_REQUIRED_EVIDENCE'`, `template:'pr-review'`, non-empty
  `missing` array of `{field,why,hint}`), zero writes, no stack trace;
  `get_decision_metrics` returns `tool:'get_decision_metrics'` with
  `counts_by_state{sent,resolved,applied,failed,expired,cancelled,invalidated,unauthorized_attempts}`,
  `closed_loop_rate`, `response_latency_ms`, `execution_latency_ms`,
  `outbox`, `unauthorized_attempts`, and invalid `since` returns
  `INVALID_TOOL_ARGUMENTS` with zero writes; `wait_for_decision` returns
  `NOT_FOUND` for missing id with `timeout_ms: 0`, `{ ok:true,
  timed_out:true, code:'TIMEOUT', found:true, status:'pending' }` for a
  seeded pending request with `timeout_ms: 100, poll_interval_ms: 10`, a
  required resolved terminal case seeded via public APIs
  (`normalizeDecisionRequest({request_id:'req_gate_resolved',
  source_bot:'release-gate', kind:'approval', title:'Gate',
  summary:'Resolved seed'})`, `store.register(req,{})`,
  `store.resolve('req_gate_resolved', {choice_id:'approve',
  choice_label:'Approve', input_text:'', operator_id:'ou_gate_sentinel',
  resolved_at:'2026-12-21T00:00:00.000Z', event_id:'evt_gate_sentinel'})`)
  returning `ok:true`, `found:true`, `timed_out:false`, `expired:false`,
  `status:'resolved'`, `decision_resolved:true`,
  `resolution.choice_id:'approve'`, and `INVALID_TOOL_ARGUMENTS` for
  negative timeout; every `tools/call` `content[0].text` JSON deep-equals
  `structuredContent`; zero sentinel echo; zero network attempts.
- **REQ-W4-020 — Inbound inbox MCP tools.** With
  `AGENT_LARK_INBOUND_INBOX_DIR` unset, `peek_inbound_inbox`,
  `claim_inbound_batch`, and `ack_inbound_messages` return `isError:true`,
  `ok:false`, `code:'INBOX_NOT_CONFIGURED'` with zero writes/dir creation.
  With a configured temp inbox seeded via public `createInboundInbox` and
  enrichment-ready (enqueued pending records are preview-only):
  - Two records in distinct chats `oc_gate_sentinel_0001`/`om_gate_0001`
    and `oc_gate_sentinel_0002`/`om_gate_0002`, each via
    `enqueue(record)` → `claimEnrichment(id,{at:t0})` →
    `completeEnrichment(id,{text,at:t0})`; default `batchByRoot=false`.
  - `peek_inbound_inbox {limit:50}` → `ok:true`, `configured:true`,
    `mode:'peek'`, `total_batches:2`, `truncated:false`, batches sorted by
    chat id, each `state:'received'`, `claimable:true`, singleton
    `message_ids`/`message_count:1`; inbox bytes unchanged.
  - `claim_inbound_batch {limit:1}` → `ok:true`, `mode:'claim'`,
    `claimed_count:1`, batch chat `oc_gate_sentinel_0001`, records
    containing `om_gate_0001`, `lease_id`/`lease_expires_at` present,
    record `in_flight`.
  - Wrong lease while `in_flight`: `ack_inbound_messages {message_ids:
    ['om_gate_0001'], lease_id:'wrong-lease'}` → `isError:true`,
    `ok:false`, `acked:[]`, `in_flight:['om_gate_0001']`,
    `errors:[{message_id:'om_gate_0001', code:'INBOX_LEASE_MISMATCH'}]`;
    state unchanged, bytes unchanged.
  - Correct lease ack → `isError:false`, `ok:true`, `mode:'ack'`,
    `configured:true`, `acked:['om_gate_0001']`, `errors:[]`, state
    `acked`; re-ack without lease → `isError:false`, `ok:true`,
    `acked:[]`, `already_acked:['om_gate_0001']`, `errors:[]`, bytes
    unchanged.
  - Second claim `{limit:1}` → chat `oc_gate_sentinel_0002`, `om_gate_0002`,
    new lease; correct ack → `ok:true`, `acked:['om_gate_0002']`; final
    `peek {limit:50}` → `total_batches:0`, `batches:[]`, `truncated:false`.
  - Invalid limits (`peek {limit:0}` / `{limit:501}`, `claim {limit:0}`) →
    `isError:true`, `ok:false`, `code:'INVALID_TOOL_ARGUMENTS'`, `tool`
    matches invoked tool, `errors[].path:'arguments.limit'`, `errors[].why`
    includes documented bound; zero disk writes. Ack envelope always carries
    `ok,acked,already_acked,received,in_flight,dead_letter,unknown,errors`.
  New `scripts/release-gate/checks/c7-mcp-stdio.mjs` +
  `scripts/release-gate/lib/mcp-client.mjs` fail closed with
  `C7_SPAWN_FAILED`, `C7_PROTOCOL_ERROR`, `C7_INITIALIZE_MISMATCH`,
  `C7_TOOLS_LIST_MISMATCH`, `C7_SCHEMA_MISMATCH`,
  `C7_TOOL_RESULT_MISMATCH`, `C7_WAIT_CONTRACT_MISMATCH`,
  `C7_METRICS_CONTRACT_MISMATCH`, `C7_INBOX_CONTRACT_MISMATCH`,
  `C7_NETWORK_ATTEMPTED`, `C7_SECRET_ECHOED`.

### C8 — Isolated `CODEX_HOME` Local Codex CLI MCP Smoke

- **REQ-W4-021 — Isolated Codex setup and CLI readback with deterministic
  skip/require.** New `scripts/release-gate/checks/c8-codex-cli.mjs`
  supports `--codex-mode auto|required|skip` (env `GATE_CODEX_MODE`, flag
  wins). `skip` → `SKIP` `C8_SKIPPED_BY_FLAG`. Binary absent: `auto` →
  `SKIP` `SKIPPED_CODEX_UNAVAILABLE` (non-failing, explicit in report);
  `required` → `FAIL` `C8_CODEX_MISSING`. Binary present: create sandbox
  with `CODEX_HOME=<sandbox>/codex-home` and `EMPTY_CODEX_HOME`; run
  installed `agent-lark-ui setup --client codex --env-file <sandbox env>
  --install-skill --dry-run --json` (writes nothing), then real run
  (config `0600`, 10 skill files, dirs `0700`); `codex mcp list --json`
  returns an array with exactly one `agent-lark-ui` entry
  (`enabled:true`, `transport.type:'stdio'`, `transport.command` equal to
  installed `<packageDir>/bin/agent-lark-mcp.mjs`, `transport.args:[]`,
  `transport.env.AGENT_ENV_FILE` equal to sandbox env path);
  `codex mcp get agent-lark-ui --json` matches; `codex mcp list --json`
  with `CODEX_HOME=<EMPTY_CODEX_HOME>` returns `[]`; host `~/.codex`
  untouched (C10 snapshot). C8 explicitly records that `codex` is a native
  Rust binary that does not load the Node preload host guard; its host
  isolation relies on sandbox `CODEX_HOME`, bounded snapshot, and C10.
  npm is a Node.js program and is covered by the host-guard preload where
  invoked in Node-children tests. Failure codes per `ADR-W4-010`.

### C9 — Owner Live Feishu Tenant Sign-Off

- **REQ-W4-022 — Owner live sign-off quad checkpoints, immutable
  artifact model, and sanitized evidence.** Fixed-point-free artifact
  model: `package.json#files` includes `"!docs/releases/v1.0.0.md"`, so
  release notes are versioned in the repo but never included in the npm
  tarball. Owner executes on the immutable release tarball freshly packed
  from C9 source commit `H1` (installed, not repo checkout): all four
  owner checkpoints run against that tarball, and C9 signs the tarball
  SHA-256. The owner then commits `H2` as a docs-only commit adding
  `docs/releases/v1.0.0.md` (the sole file changed by `H2`; release notes
  are excluded from the tarball). Because release notes are excluded,
  `H2` produces byte-identical npm pack output; the C9-signed tarball
  bytes equal the Gate 2-approved tarball bytes and the published
  tarball bytes, with no self-hash loop. Owner checkpoints (recorded
  PASS/FAIL):
  (1) Card 2.0 live delivery with `ok:true`, real `message_id` and store
  readback (`agent-lark-send --status <id> --store <owner store> --json`
  `found:true`); (2) interactive callback with
  `agent-lark-bridge --local-hitl` commits resolution and sanitized bridge
  logs contain zero Feishu error code `200672`; (3) Wave 3.5 `pr-review`
  card fidelity (native five-column round matrix + prose sum match) and
  built-in store readback with no `STORE_PERSIST_FAILED` /
  `STORE_READBACK_FAILED`; (4) busy-period Pull drain zero-loss for N
  messages using installed `agent-lark-ui inbox pull --peek|--claim` and
  `inbox ack` and one MCP cycle of `peek_inbound_inbox` /
  `claim_inbound_batch` / `ack_inbound_messages`. Checkpoint 4 is
  ownership-agnostic over one shared inbox: the bridge may claim/dispatch
  groups (bridge never acks); manual CLI/MCP claims the remaining
  received groups via CAS and is the sole acker (manual-acked own
  in-flight groups with their lease; bridge-dispatched groups without a
  lease). Aggregate accounting:
  `bridge_dispatched_unique_count + manual_cli_claimed_count +
  manual_mcp_claimed_count = acked_count = N`; every message observed,
  claimed, acked exactly once; final peek empty; re-ack idempotent;
  gateway idempotency key unchanged. Evidence block markers
  `<!-- C9-SIGNOFF:START -->` … `<!-- C9-SIGNOFF:END -->` in
  `docs/releases/v1.0.0.md` contain tarball SHA-256 (64 hex), source
  commit (`H1`), UTC date, operator role `owner`, four PASS lines
  including `N`, aggregate accounting fields
  (`bridge_dispatched_unique_count`, `manual_cli_claimed_count`,
  `manual_mcp_claimed_count`, `acked_count`, `dead_letter`,
  `final_peek_total_batches`), sanitization confirmation,
  and zero secret/id/host-path patterns. `scripts/release-gate/checks/c9-evidence.mjs`
  validates this block; `--final` fails `C9_EVIDENCE_PENDING` when
  missing/incomplete/PENDING; `--expect-tarball-sha256` freshly packs the
  release tarball from current HEAD and fails `C9_PUBLISH_TARBALL_MISMATCH`
  if that freshly packed tarball SHA-256 differs from the expected
  tarball SHA-256, and fails `C9_TARBALL_SHA_MISMATCH` if the block's
  recorded tarball SHA-256 differs from the expected value;
  `--expect-source-commit` fails `C9_COMMIT_MISMATCH`; a diff `H1..HEAD`
  touching any file other than `docs/releases/v1.0.0.md` fails
  `C9_DELTA_SCOPE_INVALID`; sanitization fail
  `C9_EVIDENCE_SANITIZATION`.

### C10 — Zero Host Pollution Gate

- **REQ-W4-023 — Host protected-roots invariant, child guard, and sandbox
  cleanup.** `scripts/release-gate/lib/host-snapshot.mjs` computes
  deterministic pre/post snapshots of the protected roots in §3, each
  root tagged with class `gate` (gate-owned deterministic roots) or
  `environment` (broad live-host roots), missing roots recorded absent;
  recursive `lstat` entries with `type/size/mtimeMs/mode`, SHA-256 for
  files ≤ 1 MiB; depth limit 8; digest; `diffSnapshots` reports root
  class. `scripts/release-gate/lib/host-guard.cjs` preloaded into every
  Node child via `NODE_OPTIONS=--require` (including npm, which is a
  Node.js program) wraps every path-keyed export of `node:fs` and
  `node:fs/promises` present at runtime, conditionally skipping methods
  absent on a given supported Node version (Node `>=22.0.0`; enumerated on
  Node v26.3.0). Frozen path-keyed surface — `node:fs` (69 functions):
  `access`/`accessSync`, `appendFile`/`appendFileSync`,
  `chmod`/`chmodSync`, `chown`/`chownSync`, `copyFile`/`copyFileSync`,
  `cp`/`cpSync`, `createReadStream`, `createWriteStream`, `exists`,
  `existsSync`, `glob`/`globSync`, `lchmod`/`lchmodSync`,
  `lchown`/`lchownSync`, `link`/`linkSync`, `lstat`/`lstatSync`,
  `lutimes`/`lutimesSync`, `mkdir`/`mkdirSync`, `mkdtemp`/`mkdtempSync`,
  `mkdtempDisposableSync`, `open`/`openSync`, `openAsBlob`,
  `opendir`/`opendirSync`, `readFile`/`readFileSync`,
  `readdir`/`readdirSync`, `readlink`/`readlinkSync`,
  `realpath`/`realpathSync` plus `realpath.native` and
  `realpathSync.native` aliases, `rename`/`renameSync`, `rm`/`rmSync`,
  `rmdir`/`rmdirSync`, `stat`/`statSync`, `statfs`/`statfsSync`,
  `symlink`/`symlinkSync`, `truncate`/`truncateSync`,
  `unlink`/`unlinkSync`, `unwatchFile`, `utimes`/`utimesSync`, `watch`,
  `watchFile`, `writeFile`/`writeFileSync`; and `node:fs/promises` (32
  functions): `access`, `appendFile`, `chmod`, `chown`, `copyFile`, `cp`,
  `glob`, `lchmod`, `lchown`, `link`, `lstat`, `lutimes`, `mkdir`,
  `mkdtemp`, `mkdtempDisposable`, `open`, `opendir`, `readFile`, `readdir`,
  `readlink`, `realpath`, `rename`, `rm`, `rmdir`, `stat`, `statfs`,
  `symlink`, `truncate`, `unlink`, `utimes`, `watch`, `writeFile`. The
  frozen non-path-keyed allowlist is constructors/non-path functions
  (`Dir`, `Dirent`, `FileReadStream`, `FileWriteStream`, `ReadStream`,
  `Stats`, `Utf8Stream`, `WriteStream`, `_toUnixTimestamp`) and fd-based
  calls (`close`/`closeSync`, `fchmod`/`fchmodSync`, `fchown`/`fchownSync`,
  `fdatasync`/`fdatasyncSync`, `fstat`/`fstatSync`, `fsync`/`fsyncSync`,
  `ftruncate`/`ftruncateSync`, `futimes`/`futimesSync`, `read`/`readSync`,
  `readv`/`readvSync`, `write`/`writeSync`, `writev`/`writevSync`);
  non-function keys (`constants`, `promises`, `fs.promises.constants`) are
  ignored. A parity test reflects `Object.keys(fs)` and
  `Object.keys(fs.promises)` at runtime and fails
  `C10_HOST_GUARD_SURFACE_DRIFT` if any function export is neither a
  wrapped path-keyed API nor in that frozen allowlist, or if any present
  path-keyed API is not wrapped. String, Buffer (decoded UTF-8), and
  `URL` (`file:` converted via `fileURLToPath`) path arguments are
  normalized before matching; integer fd, `FileHandle`, and invalid-type
  arguments pass through to the original implementation unchanged. Two-path
  APIs (`rename`, `copyFile`, `cp`, `link`, `symlink`) check both path
  arguments; for `symlink` the target resolves relative to the link's
  parent directory. `exists`, `watch`, `watchFile`, and `unwatchFile` are
  path-checked like every other path-keyed API. **Dedicated glob safety
  rule for `glob`/`globSync`/`fs.promises.glob`** (glob patterns are not
  ordinary single paths and never use the generic path normalizer):
  - pattern container is a non-empty `string` or non-empty `string[]`
    with every element a string; empty arrays, Buffer/URL patterns, and
    non-string elements fail closed `GATE_HOST_ACCESS_BLOCKED` before the
    original runs (no pass-through);
  - `options.cwd` (default `process.cwd()`) accepts only string or `file:`
    URL (`fileURLToPath`), resolves relative values with `path.resolve`,
    and fails closed if the lexical or canonical (saved `realpathSync`)
    base equals/is inside a protected root or any protected root equals/is
    inside that base (no descent into protected children); invalid cwd
    types fail closed;
  - before invoking the original, fully expand brace alternatives
    (`{a,b}`, nested; bounded by `GLOB_BRACE_MAX_ALTERNATIVES = 256`;
    unbalanced/over-cap/unparseable fail closed) and validate every
    expanded pattern of every string[] element: reject absolute patterns
    (`path.isAbsolute`, leading `/`, drive/UNC), `\` or NUL, any `..`
    segment in any branch (including `**/../protected/*`), and any
    normalized segment escaping base; `**` only as a complete relative path
    segment; wildcard syntax other than `*`, `?`, `[...]`, whole-segment
    `**` fails closed; validate `options.exclude` with the same rule when
    string/string[], other types fail closed;
  - pre-scan the resolved base with `lstat` without following symlinks,
    bounded by `GLOB_PRESCAN_MAX_ENTRIES = 4096` and
    `GLOB_PRESCAN_MAX_DEPTH = 8` (cap exceeded fails closed); if any
    symlink inside base resolves via saved `realpathSync` to/into a
    protected root, fail closed before invoking the original engine;
  - after original returns, canonicalize every match with saved
    `realpathSync` and fail closed if it equals/is inside a protected root
    or resolves outside the normalized base; `globSync` validates before
    returning, callback `glob` validates before calling the user callback
    (delivering Error `GATE_HOST_ACCESS_BLOCKED`, never matches), and
    `fs.promises.glob` wraps its async iterator so each path is validated
    before yield; every rejection logs `{ api, path, ts }` with redacted
    path/pattern and throws/delivers/rejects `GATE_HOST_ACCESS_BLOCKED`;
    static/type/cwd/pre-scan violations call the original zero times.
  Symlink targets are canonicalized with the saved original `realpathSync`;
  the guard denies access to protected roots, logs redacted lines to
  `GATE_HOST_ACCESS_LOG` via saved original `appendFileSync`, and throws
  `GATE_HOST_ACCESS_BLOCKED`; `codex` is a native Rust binary that
  does not load Node preload and is isolated by sandbox `CODEX_HOME`,
  snapshot, and C10. Required host-guard tests include the runtime parity
  reflection test, negative cases for the omitted mutator
  `fs.lutimesSync`/`fs.promises.lutimes`, `fs.openAsBlob`, `fs.statfsSync`,
  `fs.watch`/`fs.watchFile`/`fs.unwatchFile`, `fs.exists`/`fs.existsSync`,
  `fs.mkdtempDisposableSync` when present, `.native` aliases, and
  Buffer/URL path inputs; glob tests cover positive sandbox-only
  string/string[]/brace/`**` glob and negative string-array absolute
  pattern, brace alternatives containing one protected branch,
  `**/../protected/*`, relative `options.cwd` resolving
  into/equal/ancestor-or-descendant of a protected root, non-string/empty
  pattern, invalid exclude, sandbox symlink to protected root blocked by
  pre-scan before original invocation (zero original calls), and post-match
  canonical rejection for `globSync`, callback `glob`, and
  `fs.promises.glob` iterator.
  `sandboxEnv`/`assertIsolatedEnv` strip parent
  credentials, grant `GATE_CONTROL_ENV_KEYS` control exemption with
  separate validation, and reject any non-control child env value that
  leaks protected-root paths, secrets, or path-like host references when
  escaping the sandbox (throws `GATE_ENV_LEAK`, stage fails
  `C10_ENV_LEAK`). `all-offline` wraps C1–C8 with one before/after
  snapshot and requires a quiescent exclusive host prerequisite (operator
  attestation recorded as `quiescent_prerequisite_met:true`; release CI
  uses an ephemeral runner/OS user with no parallel HOME). Gate-owned
  `gate`-class root mutations are deterministic failures
  `C10_HOST_MUTATED` (any add/remove/type/size/mtime/mode/sha change),
  `C10_HOST_ACCESS_BLOCKED`, `C10_SNAPSHOT_INCOMPLETE`,
  `C10_WORKTREE_DIRTY` (gate changes repo worktree or starts dirty),
  `C10_SANDBOX_LEAK` (leftover sandbox without `--keep`), and zero digest
  change for LoopX registry paths. Broad `environment`-class root
  mutations cannot be asserted deterministic on a shared host: report
  records `host_pollution` fields `before_digest`, `after_digest`,
  `mutated_roots`, `blocked_accesses`, `invalidation:
  none|gate|environmental`, and `quiescent_prerequisite_met`; a mutation
  with `blocked_accesses:0` and `invalidation:'gate'` still fails
  `C10_HOST_MUTATED`, blocked attempts fail `C10_HOST_ACCESS_BLOCKED`, and
  broad-root environmental mutation yields status `ENV_INVALIDATED`
  (`C10_ENVIRONMENT_MUTATED`, `invalidation:'environmental'`, exit `1`,
  rerun required on a quiescent host). Full host-guard path-keyed API
  coverage, symlink canonicalization, env-leak positives/negatives, and
  `GATE_CONTROL_ENV_KEYS` exemption tests are required.
  `scripts/release-gate/checks/c10-host-pollution.mjs` provides the
  standalone `--stage c10` self-test and wrapper report fields.

### Release & npm publish gate

- **REQ-W4-024 — CHANGELOG strictly Why → What.** `CHANGELOG.md` adds
  `## [1.0.0] - YYYY-MM-DD` directly under `## Unreleased` with a Why
  paragraph and a What summary; detailed verification logs, commit
  breakdowns, and evidence tables live only in `docs/releases/v1.0.0.md`;
  historical sections are untouched. `release-docs` check fails
  `CHANGELOG_WHY_MISSING` / `CHANGELOG_WHAT_MISSING`.
- **REQ-W4-025 — Release notes required sections.**
  `docs/releases/v1.0.0.md` (versioned in repo, excluded from the npm
  tarball by `package.json#files` negation) contains: title with `v1.0.0`,
  release date, base commit provenance (`2453be2` / `v0.9.2`);
  `## Release summary`; `## C1–C10 evidence matrix` with rows C1–C10 and
  statuses; `## Dual-TZ test results` with exact `TZ=UTC` and
  `TZ=Asia/Shanghai` counts/durations; `## Tarball manifest` recorded from
  the immutable release tarball (filename, entry count, packed/unpacked
  sizes, SHA-256, integrity, plus grouped manifest summary), with no
  self-hash loop because the release notes file itself is not packed; the
  C9 sign-off block per REQ-W4-022; `## Upgrade notes from v0.9.2`
  numbered steps; verification list and no-secrets note. W4-T11 creates
  this file as a structurally complete shell whose measured sections use
  explicit `<!-- W4-T12:PENDING -->` markers (C9 evidence stays
  `PENDING` until owner sign-off); W4-T12 replaces every
  `<!-- W4-T12:PENDING -->` marker with measured automated evidence and
  records the tarball metadata, defining `H1`. `release-docs` fails
  `RELEASE_NOTES_SECTION_MISSING` when a required heading/section is
  missing or (with `--final`) when any `<!-- W4-T12:PENDING -->` marker
  remains, and fails `RELEASE_NOTES_SANITIZATION_FAILED` when
  `docs/releases/v1.0.0.md` or `docs/release-process.md` contains
  secret/token/live-id/internal-host-path patterns (negative sanitization
  tests required in `test/release-gate-lib.test.mjs`).
- **REQ-W4-026 — Release process doc: pre-flight and rollback.**
  `docs/release-process.md` contains `## Release gate stages`,
  `## Exact-HEAD release sequence`, `## npm publish pre-flight checklist`
  (file list audit, unpacked size, name availability `npm view
  agent-lark-ui version`, auth `npm whoami`, 2FA/OTP, explicit `--access
  public`, fresh `npm pack --dry-run --json` proving current HEAD produces
  the exact C9-signed and Gate 2-approved tarball SHA-256 and that the
  manifest contains no `docs/releases/v1.0.0.md`, `npm publish --dry-run
  --access public` manifest comparison showing no v1.0.0 release notes
  packed, post-publish `npm view agent-lark-ui@1.0.0 version dist.tarball
  dist.integrity dist.shasum` whose `dist.integrity` and `dist.shasum`
  equal the approved tarball's integrity and SHA-1/shasum, and fresh
  `/tmp` install smoke for all 7 bins), `## Post-publish verification`,
  `## Rollback and deprecation protocol` (never reuse version; `npm
  deprecate agent-lark-ui@1.0.0 "<sanitized reason>"` + publish fixed
  `1.0.1` preferred; unpublish only within registry policy window with
  explicit owner approval; GitHub Release update; live service rollback
  by reinstalling previous approved tarball), `## Human Gate 2 approval
  record`, and `## Scope boundary (Wave 3.6 deferred)`. `release-docs`
  fails `RELEASE_PROCESS_SECTION_MISSING` when the file, a required
  section, or its packed manifest entry is missing, and fails
  `RELEASE_NOTES_SANITIZATION_FAILED` on secret/token/live-id/internal-
  host-path patterns in the release-process doc. W4-T11 documents the
  pre-flight checklist and runs only a non-publishing structural
  `npm publish --dry-run --access public` manifest check (no approved SHA
  exists yet); the fresh-pack SHA-256 equality check against the
  C9-signed/Gate 2-approved tarball is executed post-`H1`/pre-publish by
  the operator and re-verified on `H2` by `c9-evidence --final`.
- **REQ-W4-027 — Human Gate 2 and `bot:发版运维官` execution boundary.**
  Workers never merge, tag, create a GitHub Release, change a live service,
  or publish. Gate 2 approval names exact HEAD `H2`, the `H2` tree SHA,
  C9 source commit `H1`, and the approved immutable tarball SHA-256. After
  Gate 2 approval, `bot:发版运维官` verifies PR base/HEAD/checks/clean
  tree, verifies a fresh pack from the approved HEAD produces tarball
  SHA-256 equal to the approved SHA before publishing, merges so
  `origin/main` tree equals `H2` tree, pushes annotated tag `v1.0.0` on
  the merge commit, creates the GitHub Release body from the repo file
  `docs/releases/v1.0.0.md`, upgrades the live service using the
  owner-approved procedure and existing owner env, runs the publish
  pre-flight (REQ-W4-026) and `npm publish --access public` (with `--otp`
  if prompted) of exactly that tarball, runs post-publish install smoke,
  and records `H1`, `H2`, approved tarball SHA-256, merge commit SHA, tag
  object SHA, release URL, package version, and smoke result without
  secrets. `release-docs` verifies the boundary sections exist.
- **REQ-W4-028 — Wave 3.6 scope boundary and Gate 1 Decision Checkpoint.**
  `INB-001`, `INB-002`, `INB-003` are deferred by default to after
  `v1.0.0` (target `v1.0.1` or `v1.1.0`, no schedule commitment beyond
  post-v1.0.0). No v1.0.0 requirement, AC, task, or artifact depends on
  them; C9 uses only existing inbox CLI/MCP tools; user docs do not claim
  them as shipped. **Gate 1 Decision Checkpoint:** the owner confirms
  deferral (Recommended) or directs pull-in before `v1.0.0`
  (which invalidates this capsule and requires a new/re-pinned approved
  contract). `release-docs` fails `WAVE36_CLAIMED_SHIPPED` if user docs
  claim those features; `docs/release-process.md` records the deferral.

### Harness & regression

- **REQ-W4-029 — Orchestrator contract.**
  `scripts/release-gate/run-gate.mjs` implements `--stage` (repeatable:
  `static`, `c1`–`c10`, `release-docs`, `all-offline`, `all`), `--json`,
  `--report <path>`, `--keep`, `--codex-mode`, `--final`,
  `--check-evidence`, `--expect-tarball-sha256`, `--expect-source-commit`,
  `--root`, `--help`; exit `0` all requested stages pass (or explicit C8
  skip in auto / `c9` `MANUAL_PENDING` without `--final`), `1` any
  failure including `ENV_INVALIDATED` (environmental invalidation requires
  rerun), `2` usage; versioned deterministic report (`report_version: 1`)
  per `02-design.md` §2.3, deterministic under the quiescent-host
  prerequisite, with `host_pollution` fields `before_digest`,
  `after_digest`, `mutated_roots`, `blocked_accesses`, `invalidation:
  none|gate|environmental`, and `quiescent_prerequisite_met`; stage
  statuses include `PASS`, `FAIL`, `SKIP`, `MANUAL_PENDING`, and
  `ENV_INVALIDATED`; zero external dependencies; no writes outside
  sandboxes and optional report path; `test/release-gate-lib.test.mjs`
  covers libraries and report sanitization.
- **REQ-W4-030 — Dependency and metadata freeze.** Runtime dependencies
  remain exactly `@larksuiteoapi/node-sdk ^1.46.0`; no devDependencies;
  Node.js `>=22.0.0`; ESM; no new runtime env vars or config keys; only
  `src/mcp-server.mjs` line 140 changes under `src/`.
- **REQ-W4-031 — Dual-TZ regression and existing guards.**
  `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` pass with all existing
  tests updated only for version literals/published-era docs fixtures and
  all new tests; `npm run check:leaks`, `npm run check:docs-onboarding`,
  `npm run check:tarball`, `npm run check:version`, `npm run check:links`
  pass; `test/skill-drift.test.mjs` remains green.
- **REQ-W4-032 — Evidence integrity and sanitization.** Guard/gate tests
  cover every fail-closed code they can trigger offline; the report is
  byte-deterministic under a quiescent host, with `gate`-class root
  changes classified as deterministic failures and `environment`-class
  broad-root changes classified as `invalidation:'environmental'` /
  `ENV_INVALIDATED`, and `all-offline` PASS requires `invalidation:
  'none'`, zero blocked accesses, quiescent prerequisite met, and equal
  before/after digests; reports and committed evidence redact sentinel
  secrets, tokens, host home prefixes, and live ids; `05-evidence.md`
  pins the SHA-256 of frozen `04-contract.md`; Phase 0 diff contains only
  the six capsule files.

## 5. Acceptance Criteria matrix

| ID | Slice | Verifiable criterion | Target artifacts / scripts | Exact verification command | Fail-closed condition |
| --- | --- | --- | --- | --- | --- |
| AC-01 | C1 | All metadata invariants hold: 7 bins/modes/shebang, 2 exports, exact 10 `files` entries (`["src","bin","docs","examples","skills","CHANGELOG.md","README.md","LICENSE",".env.example","!docs/releases/v1.0.0.md"]`), only `@larksuiteoapi/node-sdk`, no devDeps/private/publishConfig, exact 11 scripts with all four new script targets existing at the atomic W4-T2/W4-T3/W4-T4 boundary | `package.json`, `scripts/tarball-hygiene-guard.mjs`, `scripts/release-gate/run-gate.mjs` | `node scripts/tarball-hygiene-guard.mjs --json` (or `npm run check:tarball`) | Any finding exits 1 with a stable `MF_*` metadata code (e.g. missing bin/script or extra dependency) |
| AC-02 | C1 | `npm pack --dry-run --json` manifest has all baseline required entries (including `.env.example`, 10 skill files, historical release notes v0.6.0–v0.9.2, all examples), requires `docs/release-process.md` whenever it exists in the working tree (absent valid only before W4-T11; once present, omission fails `PACK_REQUIRED_MISSING`), excludes `docs/releases/v1.0.0.md` (`PACK_EVIDENCE_INCLUDED`), zero forbidden paths (`test/`, `specs/`, `scripts/`, `.env`, `.runtime/`, `.loopx/`, lockfile, logs, tgz), `entryCount === files.length && files.length > 0` (`PACK_ENTRY_COUNT_MISMATCH`; baseline 115, 116 after W4-T11), packed ≤ 786432 bytes, unpacked ≤ 3145728 bytes, no secret/chat-id leaks | `scripts/tarball-hygiene-guard.mjs` | `node scripts/tarball-hygiene-guard.mjs --json`; `npm pack --dry-run --json` | Exit 1 (`PACK_FORBIDDEN_ENTRY`, `PACK_REQUIRED_MISSING`, `PACK_EVIDENCE_INCLUDED`, `PACK_ENTRY_COUNT_MISMATCH`, `TARBALL_SIZE_EXCEEDED`, `CONTENT_SECRET_FOUND`) |
| AC-03 | C1 | Guard unit tests cover every rule positively/negatively using injected `packJson`, including valid absence of `docs/release-process.md` before W4-T11 and `PACK_REQUIRED_MISSING` when present in the working tree but omitted from the pack manifest, CLI `--json/--help`, exit 0/1/2; zero external imports | `test/tarball-hygiene-guard.test.mjs` | `TZ=UTC node --test test/tarball-hygiene-guard.test.mjs` | Non-zero test exit or missing rule coverage |
| AC-04 | C2 | `package.json#version` = `package-lock.json` root and `packages[""].version` = `MCP_SERVER_VERSION` = `1.0.0`; no `0.9.2` on these surfaces | `package.json`, `package-lock.json`, `src/mcp-server.mjs:140`, `scripts/version-consistency-guard.mjs` | `node scripts/version-consistency-guard.mjs --json` (or `npm run check:version`) | Exit 1 (`VERSION_PACKAGE_INVALID`, `VERSION_LOCKFILE_MISMATCH`, `VERSION_MCP_MISMATCH`) |
| AC-05 | C2 | All 7 bins print `1.0.0\n` for `--version`/`-v` (exit 0, empty stderr); MCP `initialize.serverInfo.version === '1.0.0'`; webhook User-Agent remains dynamic with no hard-coded version literal in `src/` | `bin/*.mjs`, `src/cli-meta.mjs`, `src/mcp-server.mjs`, `src/adapters/webhook.mjs`, `scripts/version-consistency-guard.mjs` | `node scripts/release-gate/run-gate.mjs --stage c2 --json` | Exit 1 (`VERSION_BIN_MISMATCH`, `VERSION_MCP_INIT_MISMATCH`, `VERSION_UA_NOT_DYNAMIC`) |
| AC-06 | C2 | `CHANGELOG.md` has topmost `## [1.0.0] - YYYY-MM-DD` Why→What after `## Unreleased`; `docs/releases/v1.0.0.md` exists with `v1.0.0` and is excluded from npm pack by `package.json#files` negation; historical sections/release files untouched; user docs contain no stale `v0.9.2`/unpublished phrase | `CHANGELOG.md`, `docs/releases/v1.0.0.md`, user docs, `package.json` | `node scripts/version-consistency-guard.mjs --json`; `git diff origin/main -- docs/releases/v0.9.2.md CHANGELOG.md` (historical sections unchanged) | Exit 1 (`VERSION_CHANGELOG_MISSING`, `VERSION_RELEASE_NOTES_MISSING`, `VERSION_DOC_STALE`) |
| AC-07 | C2 | Version guard generic over current version; `VERSION_TEST_LITERAL_STALE` scans all `test/*.mjs` for the frozen `0.9.2` literal (17 occurrences in 7 files) while allowing arbitrary other fixture versions; unit tests cover every static code + runtime mocks; temp dirs cleaned | `scripts/version-consistency-guard.mjs`, `test/version-consistency-guard.test.mjs` | `TZ=UTC node --test test/version-consistency-guard.test.mjs` | Non-zero test exit |
| AC-08 | C3 | README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING each contain a registry install line matching `npm install -g agent-lark-ui` or `npx --yes --package agent-lark-ui --`; AGENT-ONBOARDING contains literal `npm install -g agent-lark-ui`; all keep `v1.0.0` tarball fallback, `## Current limitations (v1.0.0)`, remove all four unpublished phrases (`not yet published on the npm registry`, `registry install is planned`, `registry installation is planned`, `not on npm yet`), no Wave 3.6 shipped claims, and retain exact `LIMITATION_TOKENS` (8) and `ONBOARDING_PHRASES` (5) | user docs, `scripts/user-docs-onboarding-guard.mjs` | `npm run check:docs-onboarding`; `grep -n "not yet published on the npm registry\|registry install is planned\|registry installation is planned\|not on npm yet\|v0.9.2" README.md docs/QUICKSTART.md docs/INTEGRATIONS.md docs/AGENT-ONBOARDING.md` (expected no matches) | Guard exit 1 (`R2_UNPUBLISHED_CLAIM`, `R2_LIMITATIONS_MISSING`, `R2_TOKEN_MISSING`, `R3_REGISTRY_INSTALL`, `R6_VERSION_DRIFT`) or grep match |
| AC-09 | C3 | Onboarding guard has exact 23 rules (22 baseline + `R2_UNPUBLISHED_CLAIM`), version-derived heading/allowlist (``new Set([`v${version}`])``), exact arrays (`LIMITATION_TOKENS` 8, `ONBOARDING_PHRASES` 5, `PUBLISHED_ERA_FORBIDDEN` 4), registry-presence rule across all four docs, actual failure IDs (`R2_LIMITATIONS_MISSING`, `R2_TOKEN_MISSING`), R1–R7 preserved, tests updated with new negatives and 23-rule lock, no tests removed | `scripts/user-docs-onboarding-guard.mjs`, `test/user-docs-onboarding-guard.test.mjs` | `npm run check:docs-onboarding`; `TZ=UTC node --test test/user-docs-onboarding-guard.test.mjs` | Guard/test exit non-zero |
| AC-10 | C3 | Docs link guard finds zero broken relative links across `README.md`, `docs/**/*.md`, `skills/**/SKILL.md`; README zero internal vocab tokens; other user docs zero `ADR-`/`REQ-W`/`specs/`; tests cover positive/negative links and vocab | `scripts/docs-link-guard.mjs`, `test/docs-link-guard.test.mjs` | `node scripts/docs-link-guard.mjs --json`; `TZ=UTC node --test test/docs-link-guard.test.mjs` | Exit 1 (`DOCS_LINK_BROKEN`, `DOCS_LINK_OUTSIDE_ROOT`, `README_INTERNAL_VOCAB`, `DOCS_INTERNAL_VOCAB`) |
| AC-11 | C4 | Pack + clean install in unique `/tmp` sandbox isolated from repo; installed version `1.0.0`; `@larksuiteoapi/node-sdk` present; installed tree has no `test/`/`specs/`/`scripts/`/repo lockfile and no `docs/releases/v1.0.0.md`; `npm ls --omit=dev` clean; sandbox removed | `scripts/release-gate/checks/c4-tarball-install.mjs` | `node scripts/release-gate/run-gate.mjs --stage c4 --json` | Exit 1 (`C4_PACK_FAILED`, `C4_INSTALL_FAILED`, `C4_INSTALLED_VERSION_MISMATCH`, `C4_DEPENDENCY_MISSING`, `C4_INSTALLED_TREE_LEAK`, `C4_NPM_LS_FAILED`, `C4_NETWORK_UNAVAILABLE`) |
| AC-12 | C4 | All 7 bin shims and targets exist; each `--version` prints `1.0.0\n` (shim + direct `node`) and `--help` exits 0 with usage | C4 check | `node scripts/release-gate/run-gate.mjs --stage c4 --json` | Exit 1 (`C4_BIN_SHIM_MISSING`, `C4_BIN_TARGET_MISSING`, `C4_BIN_VERSION_MISMATCH`, `C4_BIN_HELP_FAILED`) |
| AC-13 | C5 | Network-blocked installed smoke with exact observed shapes: `agent-lark-ui --help`/`help`, sentinel-env `doctor --json` (exit 0, keys `ok,version,env_file,store_path,checks`, 9 check order/status, no token_probe, no store create), `--list-templates --json` (`{ok:true,templates:[...8]}`), `--schema` bare keys `template,schema_version,json_schema,minimal_example`, `--blocks-schema` bare JSON Schema (`$schema` 2020-12, `$id`, `type:'array'`, no `ok` envelope), `--template pr-review --schema` bare, `--template pr-review\|release-approval --request ... --dry-run --json` (keys `ok,dry_run,request_id,card_schema,template,blocks,card`, `card_schema:'2.0'`, `card.schema:'2.0'`, no `message_id`), `agent-lark-reply ... --format card --dry-run --json` (keys `ok,dry_run,target,format,chunks,warnings,card_schema,payloads`), `agent-lark-table ... --dry-run --json` (keys `ok,dry_run,mode,requested_mode,table,target,card_schema,card,message`), template validation error via temp JSON `{"request_id":"req_gate_invalid"}` exit 2 with stdout `{ok:false,code:'MISSING_REQUIRED_EVIDENCE',template:'pr-review',missing:[{field,why,hint}...]}` and stderr `agent-lark-send: template "pr-review" validation failed (MISSING_REQUIRED_EVIDENCE).` | `scripts/release-gate/checks/c5-offline-smoke.mjs`, `scripts/release-gate/lib/network-block.cjs` | `node scripts/release-gate/run-gate.mjs --stage c5 --json` | Exit 1 (`C5_COMMAND_FAILED`, `C5_OUTPUT_ASSERTION_FAILED`, `C5_NETWORK_BLOCKER_UNAVAILABLE`, `C5_SECRET_ECHOED`) |
| AC-14 | C5 | Local store readback via installed `HitlRequestStore` seeded through public APIs (`normalizeDecisionRequest` → `store.register(req,{})` → `store.resolve('req_gate_resolved',{choice_id:'approve',choice_label:'Approve',input_text:'',operator_id:'ou_gate_sentinel',resolved_at:'2026-12-21T00:00:00.000Z',event_id:'evt_gate_sentinel'})`) + `--outbox-status`/`--metrics` against sandbox store; network log empty; blocker self-test blocks `fetch` | C5 check | `node scripts/release-gate/run-gate.mjs --stage c5 --json` | Exit 1 (`C5_STORE_READBACK_FAILED`, `C5_NETWORK_ATTEMPTED`, `C5_NETWORK_BLOCKER_UNAVAILABLE`) |
| AC-15 | C6 | Three doctor contracts: missing explicit env file exits 2, empty stdout, stderr `agent-lark-ui doctor: Env file not found: <path>`, no JSON/9 checks, code `C6_DOCTOR_CONFIG_ERROR`; existing empty env exits 1 with JSON keys `ok,version,env_file,store_path,checks`, `ok:false`, exact 9 statuses (`node_version:ok, package_version:ok, env_file:ok, app_id:fail, app_secret:fail, chat_id_default:warn, hitl_store:warn, store_writable:ok, webhook_url:warn`), no `token_probe`, zero writes, code `C6_DOCTOR_CONTRACT_MISMATCH`; post-init sentinel env exits 0, `ok:true`, exact 9 statuses (`app_id:ok, app_secret:ok, chat_id_default:ok, webhook_url:ok`, `hitl_store:warn`), no `token_probe`, store absent/zero writes `C6_DOCTOR_WROTE_STORE`, no sentinel echo; `--live` never invoked | `scripts/release-gate/checks/c6-cli-onboarding.mjs` | `node scripts/release-gate/run-gate.mjs --stage c6 --json` | Exit 1 (`C6_DOCTOR_CONFIG_ERROR`, `C6_DOCTOR_CONTRACT_MISMATCH`, `C6_DOCTOR_WROTE_STORE`, `C6_SECRET_ECHOED`) |
| AC-16 | C6 | `init` creates file mode `0600` in `0700` parent, never echoes secret; second run `ENV_FILE_EXISTS` exit 1 with bytes/mtime unchanged; dry-run writes nothing; `--force` updates atomically | C6 check | `node scripts/release-gate/run-gate.mjs --stage c6 --json` | Exit 1 (`C6_INIT_*`, `C6_SECRET_ECHOED`) |
| AC-17 | C6 | For codex/claude/cursor: dry-run writes nothing; first run writes canonical config `0600` at sandbox default (or `--out`) and 10 byte-equal skill files with dirs `0700`; second run `already_configured`, bytes/mtime unchanged; zero sentinel echo | C6 check | `node scripts/release-gate/run-gate.mjs --stage c6 --json` | Exit 1 (`C6_SETUP_*`, `C6_SKILL_*`, `C6_SECRET_ECHOED`) |
| AC-18 | C7 | Installed MCP stdio `initialize` returns `serverInfo.name='agent-lark-ui'`, `version='1.0.0'`, `capabilities.tools.listChanged=false`, instructions non-empty; `ping` ok; `tools/list` exactly 14 tools in order, all schemas closed (`additionalProperties:false`) with required properties/bounds | `scripts/release-gate/checks/c7-mcp-stdio.mjs`, `scripts/release-gate/lib/mcp-client.mjs` | `node scripts/release-gate/run-gate.mjs --stage c7 --json` | Exit 1 (`C7_INITIALIZE_MISMATCH`, `C7_TOOLS_LIST_MISMATCH`, `C7_SCHEMA_MISMATCH`, `C7_PROTOCOL_ERROR`) |
| AC-19 | C7 | Deterministic local tool calls: template list (8), template schema valid + `UNKNOWN_TEMPLATE`, blocks schema, `send_decision_card` dry-run with canonical `input` only (`isError:false`, `ok:true`, `dry_run:true`, `card_schema:'2.0'`, `card`, no `message_id`, no store write), invalid `{template:'pr-review', input:{}, dry_run:true}` returns `isError:true` with exact payload keys `ok,code,template,missing` (`ok:false`, `code:'MISSING_REQUIRED_EVIDENCE'`, non-empty `missing:[{field,why,hint}...]`), each `tools/call` text JSON deep-equals `structuredContent` | C7 check | `node scripts/release-gate/run-gate.mjs --stage c7 --json` | Exit 1 (`C7_TOOL_RESULT_MISMATCH`, `C7_SCHEMA_MISMATCH`) |
| AC-20 | C7 | `get_decision_metrics` returns documented keys over sandbox store and rejects bad `since` with `INVALID_TOOL_ARGUMENTS` zero writes; `wait_for_decision` returns `NOT_FOUND` missing, `TIMEOUT` (`found:true`, pending) seeded, required resolved terminal case seeded via public `normalizeDecisionRequest`/`register`/`resolve` returns `ok:true`, `found:true`, `timed_out:false`, `expired:false`, `status:'resolved'`, `decision_resolved:true`, `resolution.choice_id:'approve'`, and invalid negative timeout returns `INVALID_TOOL_ARGUMENTS` | C7 check | `node scripts/release-gate/run-gate.mjs --stage c7 --json` | Exit 1 (`C7_METRICS_CONTRACT_MISMATCH`, `C7_WAIT_CONTRACT_MISMATCH`) |
| AC-21 | C7 | Inbox MCP tools: unset dir → `INBOX_NOT_CONFIGURED` zero writes; enrichment-ready two-chat fixture (`oc_gate_sentinel_0001`/`om_gate_0001`, `oc_gate_sentinel_0002`/`om_gate_0002`) gives peek `total_batches:2` read-only, claim `claimed_count:1`, wrong lease while `in_flight` → `INBOX_LEASE_MISMATCH` with `in_flight:['om_gate_0001']` and unchanged bytes, correct lease ack, idempotent re-ack `already_acked`, second claim `om_gate_0002` + ack, final peek `total_batches:0`, invalid `arguments.limit` → `INVALID_TOOL_ARGUMENTS`; network log empty; no sentinel | C7 check | `node scripts/release-gate/run-gate.mjs --stage c7 --json` | Exit 1 (`C7_INBOX_CONTRACT_MISMATCH`, `C7_NETWORK_ATTEMPTED`, `C7_SECRET_ECHOED`) |
| AC-22 | C8 | Isolated `CODEX_HOME`: setup dry-run writes nothing; real run writes config/skills; `codex mcp list --json` and `codex mcp get agent-lark-ui --json` show the server with `command=<packageDir>/bin/agent-lark-mcp.mjs`, `args:[]`, `env.AGENT_ENV_FILE=<sandbox env>`; empty `CODEX_HOME` lists `[]`; host `~/.codex` untouched; absent binary skips `SKIPPED_CODEX_UNAVAILABLE` in `auto` and fails `C8_CODEX_MISSING` in `required` | `scripts/release-gate/checks/c8-codex-cli.mjs` | `node scripts/release-gate/run-gate.mjs --stage c8 --codex-mode required --json` (release); absent-binary fixture with `--codex-mode auto` → SKIP | Exit 1 (`C8_CODEX_MISSING`, `C8_SETUP_FAILED`, `C8_CODEX_*`, `C8_CODEX_ISOLATION_FAILED`) or missing SKIP code |
| AC-23 | C9 | Fixed-point-free immutable artifact: owner signs tarball freshly packed from `H1` (release notes excluded by `package.json#files` negation); four checkpoints PASS (Card 2.0 live delivery; interactive callback zero `200672`; Wave 3.5 pr-review fidelity + store readback; busy-period Pull drain zero-loss N with ownership-agnostic checkpoint 4 aggregate accounting over shared inbox: bridge-dispatched + manual-CLI-claimed + manual-MCP-claimed = acked = N, bridge never acks, manual sole acker via CAS lease/no-lease as applicable, final peek empty, re-ack idempotent); sanitized evidence block with tarball SHA/`H1`/date/N/accounting and zero secret/id patterns; `H2` commits only `docs/releases/v1.0.0.md`; fresh pack from `H2` equals signed tarball SHA | `docs/releases/v1.0.0.md`, `docs/release-process.md`, `scripts/release-gate/checks/c9-evidence.mjs` | Manual owner execution + `node scripts/release-gate/run-gate.mjs --stage c9 --check-evidence --final --expect-tarball-sha256 <64hex> --expect-source-commit <40hex> --json` | Exit 1 (`C9_EVIDENCE_PENDING`, `C9_PUBLISH_TARBALL_MISMATCH`, `C9_TARBALL_SHA_MISMATCH`, `C9_DELTA_SCOPE_INVALID`, `C9_COMMIT_MISMATCH`, `C9_EVIDENCE_SANITIZATION`) |
| AC-24 | C10 | Deterministic vs environmental classification: `all-offline` pre/post snapshots on a quiescent exclusive host; `gate`-class root changes fail `C10_HOST_MUTATED` with `invalidation:'gate'`, `gate` snapshots equal; zero blocked accesses; broad `environment`-class mutations classify `C10_ENVIRONMENT_MUTATED`, `invalidation:'environmental'`, status `ENV_INVALIDATED`, exit 1 rerun; `all-offline` PASS requires `invalidation:'none'`, zero blocked accesses, `quiescent_prerequisite_met:true`, equal digests; host-guard self-test includes runtime parity reflection of `Object.keys(fs)`/`Object.keys(fs.promises)` against the frozen path-keyed table and non-path allowlist (`C10_HOST_GUARD_SURFACE_DRIFT`), wraps all 69 path-keyed `fs` functions + `realpath.native`/`realpathSync.native` + 32 `fs.promises` functions conditionally when present, handles string/Buffer/URL paths, two-path checks, symlink canonicalization, redacted log, env leak cases with `GATE_CONTROL_ENV_KEYS` exemption and separate control validation, and negative tests for `lutimes`/`fs.promises.lutimes`, `openAsBlob`, `statfs`, watchers, `.native`, and Buffer/URL inputs; dedicated glob safety rule rejects string-array absolute patterns, brace alternatives with protected branches, `**/../protected/*`, relative protected `options.cwd`, pre-scan symlink-to-protected before original invocation, and post-match canonical violations across `globSync`/callback/`promises.glob` iterator while positive sandbox-only glob passes; npm Node preload covered, native `codex` exception documented | `scripts/release-gate/lib/host-snapshot.mjs`, `host-guard.cjs`, `checks/c10-host-pollution.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage all-offline --json`; `node scripts/release-gate/run-gate.mjs --stage c10 --json` | Exit 1 (`C10_HOST_MUTATED`, `C10_HOST_ACCESS_BLOCKED`, `C10_HOST_GUARD_SURFACE_DRIFT`, `C10_ENVIRONMENT_MUTATED`, `C10_ENV_LEAK`, `C10_SNAPSHOT_INCOMPLETE`, `C10_WORKTREE_DIRTY`, `C10_SANDBOX_LEAK`; `ENV_INVALIDATED` rerun required) |
| AC-25 | C10 | Gate leaves repo worktree clean, removes sandboxes (unless `--keep`), writes zero LoopX registry files (deterministic zero digest change), and reports only sanitized sandbox basenames | `run-gate.mjs`, C10 check | `git status --porcelain` before/after `node scripts/release-gate/run-gate.mjs --stage all-offline --json`; verify report has no host paths | Exit 1 (`C10_WORKTREE_DIRTY`, `C10_SANDBOX_LEAK`) or non-empty git status |
| AC-26 | Release | `CHANGELOG.md` `[1.0.0]` strictly Why→What with detailed logs only in release notes; `docs/releases/v1.0.0.md` (excluded from tarball) has title/date/provenance, Release summary, C1–C10 evidence matrix, Dual-TZ test results, Tarball manifest recorded from immutable tarball with no self-hash loop, C9 sign-off block, Upgrade notes from v0.9.2, Verification, no-secrets note; W4-T11 structural shell may carry explicit `<!-- W4-T12:PENDING -->` markers but W4-T12 replaces every marker and `release-docs --final` passes with none remaining | `CHANGELOG.md`, `docs/releases/v1.0.0.md`, `scripts/release-gate/checks/release-docs.mjs` | `node scripts/release-gate/run-gate.mjs --stage release-docs --json`; `node scripts/release-gate/run-gate.mjs --stage release-docs --final --json` | Exit 1 (`CHANGELOG_WHY_MISSING`, `CHANGELOG_WHAT_MISSING`, `RELEASE_NOTES_SECTION_MISSING` for missing sections or remaining `W4-T12:PENDING` markers under `--final`, `RELEASE_NOTES_SANITIZATION_FAILED` on secret/token/live-id/internal-host-path patterns; negative test required) |
| AC-27 | Release | `docs/release-process.md` has stage list, exact-HEAD sequence, npm publish pre-flight checklist (file audit/size/name availability/auth/2FA/OTP/`--access public`/fresh pack SHA equality with C9-signed and Gate 2-approved tarball executed post-H1/pre-publish/`npm publish --dry-run --access public` manifest with no `docs/releases/v1.0.0.md`/post-publish `dist.integrity` and `dist.shasum` equality/install smoke), post-publish verification, rollback/deprecation protocol, Gate 2 record, Wave 3.6 deferral note; file exists with required sections and appears in the fresh pack manifest | `docs/release-process.md`, `release-docs` check | `node scripts/release-gate/run-gate.mjs --stage release-docs --json`; `npm run check:links` | Exit 1 (`RELEASE_PROCESS_SECTION_MISSING` for missing file/section/packed entry, `RELEASE_NOTES_SANITIZATION_FAILED` on secret/internal-path patterns) or broken link |
| AC-28 | Release | W4-T11 runs only a non-publishing structural `npm publish --dry-run --access public` manifest check (no approved SHA exists yet); after `H1` and Gate 2 approval, pre-publish execution from a clean tag checkout packs the exact immutable tarball whose SHA-256 equals the C9-signed/Gate 2-approved tarball SHA, lists the same manifest as the approved fresh pack, and contains no `docs/releases/v1.0.0.md`; no publish occurs in Phase 1 | `docs/release-process.md`, Phase 1 evidence handoff | `npm publish --dry-run --access public` (W4-T11 structural manifest-only check; post-H1/pre-publish operator check compares fresh `npm pack --dry-run --json` and approved SHA) | Manifest/SHA mismatch or unexpected extra/missing files; abort before publish |
| AC-29 | Release | Human Gate 2 and `bot:发版运维官` boundary documented and honored: no worker merge/tag/release/live change/publish; Gate 2 names `H1`, `H2`, `H2` tree SHA, approved tarball SHA-256; execution verifies fresh pack equals approved SHA before publish, exact-HEAD tree equality, annotated tag `v1.0.0`, GitHub Release body from repo file `docs/releases/v1.0.0.md`, live upgrade, first publish of approved tarball, post-publish smoke; records approved artifact references | `docs/release-process.md`, `04-contract.md`, PR/ops records | Review of `docs/release-process.md` (`release-docs` check); `gh pr view` state/author checks | Any worker merge/publish attempt or missing boundary section |
| AC-30 | Release | Wave 3.6 `INB-001`/`INB-002`/`INB-003` deferred by default; Gate 1 Decision Checkpoint present in capsule; no v1.0.0 requirement/AC/task depends on them; user docs do not claim them shipped; deferral noted in release process | `01-decisions.md` `ADR-W4-014`, `04-contract.md` `REQ-W4-028`, `docs/release-process.md`, user docs | `node scripts/release-gate/run-gate.mjs --stage release-docs --json`; `grep -RniE "INB-00[123]|Message Recall|Message Append|Priority Interrupt" README.md docs/QUICKSTART.md docs/INTEGRATIONS.md docs/AGENT-ONBOARDING.md` (expected no matches) | `WAVE36_CLAIMED_SHIPPED` or grep matches or missing checkpoint |
| AC-31 | Harness | `run-gate.mjs` supports all documented flags/stages, exit 0/1/2 (1 includes `ENV_INVALIDATED`), versioned report byte-deterministic under quiescent host, statuses `PASS`/`FAIL`/`SKIP`/`MANUAL_PENDING`/`ENV_INVALIDATED`, `host_pollution` fields (`before_digest`, `after_digest`, `mutated_roots`, `blocked_accesses`, `invalidation`, `quiescent_prerequisite_met`), zero external deps; lib tests cover sandbox/exec/redact/network-block/host-guard full API surface/env leak/control exemption/snapshot root classes/classified diffs/mcp-client/report determinism/sanitization | `scripts/release-gate/run-gate.mjs`, libs, `test/release-gate-lib.test.mjs` | `node scripts/release-gate/run-gate.mjs --help`; `TZ=UTC node --test test/release-gate-lib.test.mjs`; `node scripts/release-gate/run-gate.mjs --stage all-offline --json` | Non-zero test exit, exit 2 on valid stage, malformed/nondeterministic report, external import |
| AC-32 | Harness | Dependency/metadata freeze: only `@larksuiteoapi/node-sdk ^1.46.0`, no devDeps, Node `>=22.0.0`, ESM; only `src/mcp-server.mjs` line 140 changes under `src/`; Phase 0 changes only six capsule files with version still `0.9.2`; Phase 1 atomic W4-T2/W4-T3/W4-T4 commit owns `package.json` metadata (`files` 10-entry negation + 4 new scripts whose targets all exist at that boundary), version bump, and `test/cli-unified.test.mjs` metadata/version/docs assertions; `docs/releases/v1.0.0.md` exists in repo but is not in tarball | `package.json`, `package-lock.json`, diff | `node scripts/tarball-hygiene-guard.mjs --json`; Phase 0: `git diff --name-only origin/main...HEAD` | Any scope leak or dependency finding |
| AC-33 | Regression | `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` pass with all existing + new tests; `check:leaks`, `check:docs-onboarding`, `check:tarball`, `check:version`, `check:links` pass; `test/skill-drift.test.mjs` green | tests, guards | `TZ=UTC npm test`; `TZ=Asia/Shanghai npm test`; `npm run check:leaks`; `npm run check:docs-onboarding`; `npm run check:tarball`; `npm run check:version`; `npm run check:links` | Any failure or non-zero exit |
| AC-34 | Phase 0 | Six capsule files only; zero production/test/package/version changes; tests/guards green; `npm pack --dry-run` unchanged baseline (115 entries, `v0.9.2`, no `specs/`); no forbidden literals in capsule | this directory, guards | `git diff --stat origin/main`; `git diff --name-only origin/main...HEAD`; `npm pack --dry-run --json`; `npm run check:leaks`; `npm run check:docs-onboarding`; `TZ=UTC npm test`; `TZ=Asia/Shanghai npm test` | Any path outside the six capsule files, version ≠ 0.9.2, pack includes specs/test, any guard/test failure |
| AC-35 | Release aggregate | `gate:release --stage all-offline --json` reports PASS for `static`, `c1`–`c8`, `c10` only with `host_pollution.before_digest === after_digest`, `mutated_roots: []`, `blocked_accesses: 0`, `invalidation:'none'`, `quiescent_prerequisite_met:true`, and C9 `MANUAL_PENDING` (or PASS with validated evidence under `--stage all --final`); any `ENV_INVALIDATED` exits 1 and requires rerun on quiescent host | `scripts/release-gate/run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage all-offline --json`; before Gate 2: `node scripts/release-gate/run-gate.mjs --stage all --final --expect-tarball-sha256 <64hex> --expect-source-commit <40hex> --json` | Any FAIL/SKIP/ENV_INVALIDATED when `--codex-mode required`, digest mismatch, missing quiescent attestation, blocked accesses > 0, pending C9 under `--final` |

## 6. Verification Plan

### 6.1 Phase 0 verification (this PR)

1. `git fetch origin main`; `git merge-base HEAD origin/main` equals
   `origin/main` (`2453be2e38435d1611daec7ff0c84590404a71ae`).
2. `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test`: baseline 1661/1661
   pass, 0 fail.
3. `npm run check:docs-onboarding`: `docs-onboarding-guard: OK`.
4. `npm run check:leaks`: 291 files scanned, 291 tracked, 0 findings
   (includes the six capsule files).
5. `npm pack --dry-run --json`: unchanged `agent-lark-ui@0.9.2`, 115 entries,
   zero `specs/` entries (capsule files under `specs/` are not packed).
6. Host-path/restricted-vocabulary scan over the six capsule files
   (case-insensitive grep for restricted terms, personal identifiers, host
   service names, home prefixes): 0 matches.
7. `git diff --stat origin/main`: only the six
   `specs/features/wave4-v1-release-gate-and-npm-publish/*.md` files.

### 6.2 Phase 1 verification tree

- **Static guards**: `npm run check:tarball`, `npm run check:version`,
  `npm run check:links`, `npm run check:docs-onboarding`,
  `npm run check:leaks`.
- **Unit tests**: `TZ=UTC npm test`, `TZ=Asia/Shanghai npm test` (existing
  suites + `test/tarball-hygiene-guard.test.mjs`,
  `test/version-consistency-guard.test.mjs`,
  `test/docs-link-guard.test.mjs`, `test/release-gate-lib.test.mjs`).
- **Stage gates** (each via
  `node scripts/release-gate/run-gate.mjs --stage <id> --json`):
  `static`, `c1`, `c2`, `c3`, `c4`, `c5`, `c6`, `c7`, `c8` (with
  `--codex-mode required` for release), `release-docs`.
- **Aggregate**: `node scripts/release-gate/run-gate.mjs --stage all-offline --json`
  (wraps C1–C8 + C10 with host snapshot) on a quiescent exclusive host;
  PASS requires `invalidation:'none'`, `blocked_accesses:0`,
  `quiescent_prerequisite_met:true`, and equal before/after digests;
  `ENV_INVALIDATED` exits 1 and requires rerun; before Gate 2:
  `node scripts/release-gate/run-gate.mjs --stage all --final --expect-tarball-sha256 <64hex> --expect-source-commit <40hex> --json`.
- **Owner C9 + immutable H1/H2**: manual live sign-off on immutable
  tarball freshly packed from `H1` (installed, not repo checkout); evidence
  block committed in `H2` docs-only commit touching only
  `docs/releases/v1.0.0.md` (excluded from tarball by `package.json#files`
  negation, so fresh pack from `H2` equals `H1` tarball SHA); automated
  re-run at `H2` with `C9_PUBLISH_TARBALL_MISMATCH` on any fresh-pack
  mismatch and `C9_DELTA_SCOPE_INVALID` on any `H1..HEAD` change outside
  release notes; Gate 2 approval names `H1`, `H2`, `H2` tree SHA, and
  approved tarball SHA.
- **Non-publishing publish pre-flight**: W4-T11 runs a structural
  `npm publish --dry-run --access public` manifest check only (no
  approved SHA exists yet); post-`H1`/pre-publish execution from a clean
  tag checkout compares fresh `npm pack --dry-run --json` SHA-256 and
  manifest equality with the C9-signed/Gate 2-approved tarball; no
  `docs/releases/v1.0.0.md` in manifest; no publish by worker.
  `c9-evidence --final` on `H2` re-verifies fresh-pack equality with the
  approved SHA.
- **Phase 1 scope audit**: `git diff --stat origin/main...HEAD` confined to
  §7; `git diff origin/main -- src/` shows only `src/mcp-server.mjs` line
  140; `git diff origin/main -- docs/releases/v0.6.0.md ... v0.9.2.md`
  empty.
- **Environment prerequisites**: Node.js `>=22.0.0` (machine baseline
  v26.3.0), npm (11.16.0), network or warm cache for the single runtime
  dependency during C4 install, `codex` binary required for release gate
  (`auto` CI skips explicitly; native Rust binary exempt from Node
  preload), and a quiescent exclusive host for `all-offline` release
  evidence (ephemeral CI runner/OS user with no parallel HOME, or local
  quiet window). C5/C7 must show zero network attempts.

## 7. Allowed Write Scope (Phase 1; closed list)

Phase 0 (this PR) writes only the six files in §1.1 of `02-design.md`.
Phase 1 may write only:

- **Package/version**: `package.json` (in the atomic W4-T2/W4-T3/W4-T4
  commit: `files` 10th entry `"!docs/releases/v1.0.0.md"` and the 4 new
  gate scripts whose targets all exist at that boundary, plus `version`
  in W4-T3), `package-lock.json`, `src/mcp-server.mjs` (line 140
  `MCP_SERVER_VERSION` value only).
- **Release artifacts**: `CHANGELOG.md`, `docs/releases/v1.0.0.md` (new;
  versioned in repo, excluded from npm tarball by `package.json#files`
  negation), `docs/release-process.md` (new).
- **User docs**: `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`.
- **Existing guards**: `scripts/user-docs-onboarding-guard.mjs`.
- **New guards**: `scripts/tarball-hygiene-guard.mjs`,
  `scripts/version-consistency-guard.mjs`, `scripts/docs-link-guard.mjs`.
- **New release-gate library**: `scripts/release-gate/run-gate.mjs`,
  `scripts/release-gate/lib/sandbox.mjs`,
  `scripts/release-gate/lib/exec.mjs`,
  `scripts/release-gate/lib/report.mjs`,
  `scripts/release-gate/lib/network-block.cjs`,
  `scripts/release-gate/lib/host-snapshot.mjs`,
  `scripts/release-gate/lib/host-guard.cjs`,
  `scripts/release-gate/lib/mcp-client.mjs`,
  `scripts/release-gate/lib/tarball.mjs`.
- **New release-gate checks**: `scripts/release-gate/checks/c4-tarball-install.mjs`,
  `scripts/release-gate/checks/c5-offline-smoke.mjs`,
  `scripts/release-gate/checks/c6-cli-onboarding.mjs`,
  `scripts/release-gate/checks/c7-mcp-stdio.mjs`,
  `scripts/release-gate/checks/c8-codex-cli.mjs`,
  `scripts/release-gate/checks/c9-evidence.mjs`,
  `scripts/release-gate/checks/c10-host-pollution.mjs`,
  `scripts/release-gate/checks/release-docs.mjs`.
- **New tests**: `test/tarball-hygiene-guard.test.mjs`,
  `test/version-consistency-guard.test.mjs`,
  `test/docs-link-guard.test.mjs`, `test/release-gate-lib.test.mjs`.
- **Updated tests (version literals/docs fixtures only)**:
  `test/cli-unified.test.mjs` (also package metadata assertions owned by
  W4-T2: 10-entry `files` negation and 11 scripts),
  `test/mcp-inbound-inbox.test.mjs`,
  `test/cli-config-precedence.test.mjs`,
  `test/user-docs-onboarding-guard.test.mjs`,
  `test/cli-setup.test.mjs`, `test/cli-onboarding.test.mjs`,
  `test/security-external-template.test.mjs`.

No other file may be created or modified. In particular: no other `src/`
file, no `bin/`, no `skills/`, no `examples/`, no `.env.example`, no
`.github/`, no `scripts/check-leaks.mjs`, no historical release notes or
archived specs, no dependency changes.

## 8. Dependency order

- `W4-T1` → atomic `W4-T2`+`W4-T3`+`W4-T4` (single commit) → `W4-T5` →
  `W4-T6`/`W4-T7`/`W4-T8` → `W4-T9` → `W4-T10` → `W4-T11` → `W4-T12`.
- The atomic `W4-T2`+`W4-T3`+`W4-T4` commit owns all `package.json`
  metadata changes (`files` 10-entry negation + 4 new scripts) and
  `test/cli-unified.test.mjs` metadata/version/docs assertions, plus
  `package.json#version` and code version literals from W4-T3; every new
  script has an executable target at that boundary (`run-gate.mjs` T1,
  `tarball-hygiene-guard.mjs` T2, `version-consistency-guard.mjs` T3,
  `docs-link-guard.mjs` T4). No commit applying only one of T2/T3/T4 is
  valid. `docs/release-process.md` does not exist at this boundary, so
  the C1 guard accepts its absence and fails `PACK_REQUIRED_MISSING` only
  if it exists in the working tree but is absent from the pack manifest;
  W4-T11 creates it and `release-docs` requires its presence, sections,
  and packed entry.
- `W4-T5` (C4) produces the installed package reused by C5–C8 in
  `all-offline`; C8 depends on installed setup from the same package.
- `W4-T11` depends on W4-T1–W4-T10 and performs a strictly one-way
  handoff to `W4-T12`: W4-T11 creates `docs/release-process.md`, the
  `release-docs` checker, and a structurally complete
  `docs/releases/v1.0.0.md` shell carrying explicit
  `<!-- W4-T12:PENDING -->` markers for measured evidence (C9 stays
  `PENDING`), with no measured counts or approved-SHA comparisons; W4-T12
  runs full verification, replaces every `<!-- W4-T12:PENDING -->` marker
  in `docs/releases/v1.0.0.md` with measured automated evidence, and
  defines `H1` (the resulting commit SHA is recorded in the handoff and
  in the `H2` C9 block, not embedded in `H1`'s own release notes). C9
  owner sign-off runs on the immutable tarball freshly packed from `H1`;
  `H2` is a docs-only commit touching only `docs/releases/v1.0.0.md`,
  which is excluded from the npm tarball by `package.json#files`
  negation, so the tarball bytes are unchanged between `H1` and `H2`;
  re-running `all-offline`/`release-docs --final` plus `c9-evidence --final`
  fresh-pack equality confirms the same approved tarball SHA before Gate
  2 and before publishing.
- Human Gate 1 approves this contract (with Wave 3.6 checkpoint) before
  `W4-T1`. Human Gate 2 approval names `H1`, `H2`, `H2` tree SHA, and
  the approved tarball SHA-256; `bot:发版运维官` then merges so
  `origin/main` tree equals `H2` tree, tags, publishes exactly that
  tarball, and records the artifact references.

## 9. Security, compatibility, and evidence guards

- **Secrets**: no real app ids/secrets/webhook URLs/chat ids/user ids/message
  ids in repository files, reports, docs, or evidence; sentinel values only;
  `check-leaks` must pass; C5/C6/C7 assert zero sentinel echo; C9 evidence
  block sanitizer rejects secret/id patterns.
- **Host safety**: C1–C8 run under sandbox env isolation + `host-guard.cjs`
  preload + C10 pre/post snapshots on a quiescent exclusive host; full
  `fs`/`fs.promises` API coverage with runtime parity reflection
  (`C10_HOST_GUARD_SURFACE_DRIFT`), string/Buffer/URL path normalization,
  two-path checks, symlink canonicalization with saved original
  `realpathSync`, redacted log via saved original `appendFileSync`; npm is
  Node.js and covered by preload; `codex` is a
  native Rust binary and explicitly exempt from Node preload, isolated by
  `CODEX_HOME` + snapshot; `GATE_CONTROL_ENV_KEYS` control exemption with
  separate validation and non-control leak scanning; no reads/writes to
  `~/.codex`, `~/.claude`, `~/.cursor`, live Feishu `.env`, live HITL
  store, host service-manager plists, or LoopX registry files; no host
  service edits.
- **Network safety**: C5/C7 children run with network blocker and fail on
  any attempt; C8 Codex binary runs only with isolated `CODEX_HOME`/`HOME`
  and local `mcp list/get`; C4 only resolves the single runtime dependency
  via npm.
- **Compatibility**: no runtime feature changes; store schema version 2
  unchanged; MCP 14 tools/schemas/protocol unchanged; config precedence and
  env keys unchanged; Node `>=22.0.0`; dependency freeze
  `@larksuiteoapi/node-sdk ^1.46.0`; no devDependencies.
- **Evidence integrity**: guard/gate unit tests cover offline-triggerable
  codes; reports versioned and byte-deterministic under quiescent host,
  with `gate`-class roots asserted deterministically and `environment`-
  class broad-root changes classified as `invalidation:'environmental'` /
  `ENV_INVALIDATED`; immutable artifact model with no self-hash loop
  (`docs/releases/v1.0.0.md` excluded from tarball; `H1` tarball signed,
  `H2` docs-only, fresh pack from `H2` equals signed SHA); `05-evidence.md`
  pins `04-contract.md` SHA-256; Phase 0 diff contains only six capsule
  files; PR URL/HEAD reported via coordinator handoff (not embedded
  self-referentially in `05-evidence.md`).
- **Worker boundaries**: no merge, tag, GitHub Release, live service
  change, `npm publish`, or registry file writes by workers; PR opened
  non-draft and left unmerged; Gate 1/2 remain with owner/reviewer.

## 10. Gate 1 Decision Checkpoint (Wave 3.6 scope boundary)

- **Question:** Confirm deferral of Wave 3.6 `INB-001` (Message Recall),
  `INB-002` (Message Append), and `INB-003` (Priority Interrupt / Steer)
  to after `v1.0.0` (target `v1.0.1` / `v1.1.0`; no schedule commitment
  beyond post-v1.0.0).
- **Recommended:** Confirm deferral. `v1.0.0` ships the `v0.9.2` runtime
  with release gate and documentation/version updates; Wave 3.6 remains a
  separate feature wave.
- **Alternative:** Pull Wave 3.6 into pre-`v1.0.0`. This invalidates this
  capsule; a new Wave 3.6 capsule (or an explicit revision with
  requirements/AC/tasks/ADRs for INB-001..003) must be approved and this
  contract re-pinned before implementation; `v1.0.0` release waits on Wave
  3.6.
- **Effect:** Gate 1 approval is recorded with this decision (deferral
  confirmed or pull-in directed). Silence is not approval.
