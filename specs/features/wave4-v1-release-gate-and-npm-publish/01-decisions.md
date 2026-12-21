# 01 — Architecture Decisions (ADR-W4-*)

All decisions are frozen for Wave 4 pending Gate 1 approval. Each ADR states
the grounded baseline, the decision, and the compatibility/evidence guard.
Requirement IDs refer to `04-contract.md`; designs refer to `02-design.md`.

## ADR-W4-001 — Phase 0 capsule only; release gate implemented later; no merge or publish

**Context.** The repository convention (`specs/features/wave3-5-card-fidelity-and-store-readback/`)
ships one documentation-only Phase 0 PR of exactly six files before any
implementation, with Gate 1 approval between Phase 0 and code. Wave 4 is a
release gate, not a feature slice, but it still changes `package.json`,
`package-lock.json`, `src/mcp-server.mjs`, docs, and adds scripts/tests, so it
needs an approved contract first.

**Decision.** This PR creates exactly six files under
`specs/features/wave4-v1-release-gate-and-npm-publish/`: `00-context.md`,
`01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`,
`05-evidence.md`. Zero source, test, script, user-doc, skill, example,
package, lockfile, or version files change. `package.json#version` and
`package-lock.json` remain `0.9.2`. Phase 0 does not merge, tag, publish, or
write any registry file. Implementation starts only after Gate 1 approval.

**Consequences.** Reviewers approve the full release gate contract before
executable code or release artifacts exist. The contract hash in
`05-evidence.md` anchors Gate 1; any post-approval behavior change requires a
new ADR and re-pinned contract hash.

## ADR-W4-002 — Release gate architecture: zero-dependency Node scripts, stage orchestrator, npm scripts

**Context.** The repo has no `.github/` workflows, no devDependencies, and
two existing zero-dependency guards under `scripts/` (`check-leaks.mjs`,
`user-docs-onboarding-guard.mjs`) with a consistent CLI contract
(`--root`, `--json`, `--help`; exit `0` pass, `1` findings, `2` usage). The
release gate must run on the same Node.js `>=22.0.0` runtime, locally and in
any CI, without installing tooling.

**Decision.**

- New static guards follow the existing guard conventions: zero external
  imports (Node builtins only), ESM `.mjs`, exported `RULES` and
  `runGuard({ root })` for unit tests, CLI `--root/--json/--help`, exit
  `0/1/2`, deterministic sorted findings:
  - `scripts/tarball-hygiene-guard.mjs` (`npm run check:tarball`)
  - `scripts/version-consistency-guard.mjs` (`npm run check:version`)
  - `scripts/docs-link-guard.mjs` (`npm run check:links`)
- One orchestrator `scripts/release-gate/run-gate.mjs` (`npm run gate:release`)
  sequences stages with a shared sandbox/exec/report library under
  `scripts/release-gate/lib/` and per-slice checks under
  `scripts/release-gate/checks/`.
- Stages: `static` (C1–C3 guards), `c1`, `c2`, `c3`, `c4`, `c5`, `c6`,
  `c7`, `c8`, `c9` (evidence check only; live execution is owner-manual),
  `c10`, `release-docs`, `all-offline` (C1–C8 + C10 with one pre/post host
  snapshot and one report), `all` (`all-offline` + `release-docs` + `c9`
  evidence check). `--stage` is repeatable; `--json` emits one JSON report
  to stdout; `--report <path>` writes the same report to a caller-chosen
  path (never inside host-protected roots); `--keep` retains sandboxes for
  debugging; `--codex-mode auto|required|skip` controls C8.
- Report schema is versioned (`report_version: 1`) with `ok`, `version`
  (the target package version), `head_sha`, `started_at`, `finished_at`,
  `stages[]` (`id`, `title`, `status: PASS|FAIL|SKIP|MANUAL_PENDING`,
  `code`, `checks[]` with `name`, `status`, `detail`, `failures[]`),
  `host_pollution` summary, and `failures[]`. Every failure carries a
  stable uppercase `code` (for example `C4_BIN_VERSION_MISMATCH`).
- Exit codes: `0` every requested automated stage PASS (a C8 `SKIP` in
  `auto` mode is exit `0` with explicit `SKIPPED_CODEX_UNAVAILABLE`;
  `c9` `--check-evidence` without `--final` may report `MANUAL_PENDING`
  while exit `0` only for `all-offline`); `1` at least one failure;
  `2` usage error.
- `package.json` gains scripts exactly: `check:version`,
  `check:tarball`, `check:links`, `gate:release`. Existing scripts stay
  byte-identical (`test`, `check:leaks`, `check:docs-onboarding`, `send`,
  `reply`, `table`, `start`).

**Consequences.** The gate is reproducible on any machine with Node and npm;
no workflow file or tooling dependency is introduced. The `PKG.scripts`
exact assertion in `test/cli-unified.test.mjs` updates to the 11-script set.

## ADR-W4-003 — C1 package metadata invariants and tarball allowlist

**Context.** `package.json` is the sole publish manifest; `files` already
lists `["src","bin","docs","examples","skills","CHANGELOG.md","README.md","LICENSE",".env.example"]`.
Baseline `npm pack --dry-run --json` produced 115 entries, packed 591451
bytes, unpacked 2442693 bytes, and excluded `specs/`, `test/`, `scripts/`.
Nothing prevents a future `files` edit from leaking tests, `specs/`,
`scripts/`, `.env`, `.runtime/`, `.loopx/`, or omitting `skills/` or
`.env.example`.

**Decision.**

- Metadata invariants locked by `scripts/tarball-hygiene-guard.mjs`:
  - `name === 'agent-lark-ui'`, `version` strict semver,
    `description` non-empty, `type === 'module'`, `license === 'MIT'`,
    `author` non-empty, `repository.url` resolves to
    `https://github.com/JustinIanAI/agent-lark-ui.git` (or `.git`-less
    https equivalent), `homepage === 'https://github.com/JustinIanAI/agent-lark-ui#readme'`,
    `bugs.url === 'https://github.com/JustinIanAI/agent-lark-ui/issues'`,
    `keywords` array with `>= 10` non-empty unique strings,
    `engines.node === '>=22.0.0'`.
  - `private` is absent or `false`; `publishConfig` is absent (so the
    public registry and public access are the defaults, and the publish
    command passes `--access public` explicitly per `REQ-W4-026`).
  - `bin` has exactly the 7 baseline names mapping to the 7 baseline files;
    every target exists, starts with `#!/usr/bin/env -S node --`, and is
    mode `0755`.
  - `exports` has exactly `.` → `./src/index.mjs` and
    `./adapters/orca-inbound` → `./src/adapters/orca-inbound.mjs`, and both
    targets exist.
  - `files` is the exact 9-entry baseline array in baseline order.
  - `dependencies` is exactly `{ "@larksuiteoapi/node-sdk": "^1.46.0" }`;
    `devDependencies`, `optionalDependencies`, `peerDependencies`,
    `bundledDependencies` are absent or empty; `scripts` is exactly the
    11-script set in `ADR-W4-002`.
- Tarball manifest invariants (parsed from `npm pack --dry-run --json`,
  one pack per check; no network):
  - Required entries: `package.json`, `README.md`, `CHANGELOG.md`, `LICENSE`,
    `.env.example`, all 7 `bin/*.mjs`, `src/index.mjs`, `skills/agent-lark-ui/SKILL.md`
    plus all 9 `skills/agent-lark-ui/references/*.json` (10 skill files),
    `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`,
    `docs/protocol.md`, `docs/card-previews.md`, `docs/permissions/feishu-minimal-send.json`,
    `docs/permissions/feishu-full-bridge.json`, every
    `docs/releases/v*.md` present at pack time including
    `docs/releases/v1.0.0.md`, and every `examples/*` file present in the
    working tree.
  - Allowed prefix set for every packed path: `package.json`, `README.md`,
    `CHANGELOG.md`, `LICENSE`, `.env.example`, `bin/`, `src/`, `docs/`,
    `examples/`, `skills/`. Any entry outside this set fails
    `TARBALL_FORBIDDEN_ENTRY`.
  - Explicitly forbidden paths/patterns anywhere in the manifest:
    leading `test/`, `specs/`, `scripts/`, `.github/`, `.git/`, `.runtime/`,
    `.loopx/`, `node_modules/`, `package-lock.json`, any basename `.env` or
    `.env.*` other than `.env.example`, any `*.log`, any `*.tgz`.
  - Secret scan over packable files (excluding `.env.example` values that
    are placeholders) rejects known token prefixes/patterns; `.env.example`
    must contain zero assigned non-placeholder values for
    `LARK_APP_SECRET`, `FEISHU_APP_SECRET`, `LARK_APP_ID`, `FEISHU_APP_ID`,
    `AGENT_WEBHOOK_URL`, and any live chat id (`oc_` followed by 16+ hex
    chars is rejected; placeholders like `oc_xxx` / empty are allowed).
  - Size ceilings: packed `size <= 786432` bytes (768 KiB) and unpacked
    `unpackedSize <= 3145728` bytes (3 MiB); baseline headroom is packed
    ~591 KB and unpacked ~2.44 MB. Exceeding is a hard failure
    (`TARBALL_SIZE_EXCEEDED`), not a warning.
  - `test/cli-unified.test.mjs` remains the exact `PKG.scripts`/`PKG.files`
    assertion owner; the new guard does not duplicate test-only assertions
    and instead consumes `npm pack --dry-run --json` output through an
    injectable runner so unit tests never invoke npm.

**Consequences.** A publish-blocking failure occurs before any tag or
upload. Adding a documentation file under `docs/` automatically appears in
the tarball and is covered by the allowed prefix set; adding a new top-level
directory requires an explicit ADR and guard update.

## ADR-W4-004 — C2 single-source version consistency and the `0.9.2` → `1.0.0` bump

**Context.** `package.json#version` is the canonical version. Three places
must agree with it: `package-lock.json` (`version` and
`packages[""].version`), `src/mcp-server.mjs:140`
(`MCP_SERVER_VERSION`), and every user-facing/runtime surface. The HTTP
`User-Agent` at `src/adapters/webhook.mjs:415` is already dynamic. Seven test
files contain hard-coded `0.9.2` (listed in `00-context.md` §2).

**Decision.**

- Phase 1 (`W4-T3`) sets the version to `1.0.0` in exactly:
  `package.json`, `package-lock.json` (root `version` and
  `packages[""].version`; dependency tree untouched), and
  `src/mcp-server.mjs:140` (`MCP_SERVER_VERSION = '1.0.0'`). All 7 bins
  continue to read `package.json` dynamically; no other source literal is
  added.
- Hard-coded `0.9.2` test literals are updated so assertions either derive
  the expected version from `package.json` or expect `1.0.0`:
  `test/cli-unified.test.mjs`, `test/mcp-inbound-inbox.test.mjs`,
  `test/cli-config-precedence.test.mjs`, `test/user-docs-onboarding-guard.test.mjs`,
  `test/cli-setup.test.mjs`, `test/cli-onboarding.test.mjs`,
  `test/security-external-template.test.mjs`. No test behavior changes.
- Historical text stays untouched: `CHANGELOG.md` sections for `<= 0.9.2`,
  `docs/releases/v0.6.0.md`–`v0.9.2.md`, `specs/archive/**`,
  `specs/features/wave3-5-*`. The guard exempts those exact paths.
- `scripts/version-consistency-guard.mjs` checks and fails closed with
  stable codes:
  - `VERSION_PACKAGE_INVALID`: `package.json#version` is not strict
    semver (`^\d+\.\d+\.\d+$`).
  - `VERSION_LOCKFILE_MISMATCH`: `package-lock.json` root `version` or
    `packages[""].version` differs from `package.json#version`.
  - `VERSION_MCP_MISMATCH`: `src/mcp-server.mjs` does not export
    `MCP_SERVER_VERSION === package.json#version`.
  - `VERSION_BIN_MISMATCH`: any of the 7 bins, spawned with `--version`
    and `-v` (isolated env, no network, 10s timeout), does not exit `0`
    with stdout exactly `${version}\n` and empty stderr.
  - `VERSION_MCP_INIT_MISMATCH`: a spawned `bin/agent-lark-mcp.mjs`
    `initialize` response has `serverInfo.name !== 'agent-lark-ui'` or
    `serverInfo.version !== package.json#version`.
  - `VERSION_UA_NOT_DYNAMIC`: `src/adapters/webhook.mjs` no longer derives
    `agent-lark-ui/${readPackageVersion({ packageRoot })}` and no
    hard-coded `agent-lark-ui/<digit>` literal appears in `src/`.
  - `VERSION_CHANGELOG_MISSING`: `CHANGELOG.md` lacks a topmost released
    section `## [${version}] - YYYY-MM-DD` immediately after `## Unreleased`
    (before any older `## [..]` section).
  - `VERSION_RELEASE_NOTES_MISSING`: `docs/releases/v${version}.md` absent
    or missing a `1.0.0` title token.
  - `VERSION_DOC_STALE`: a user doc (`README.md`, `docs/QUICKSTART.md`,
    `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`) contains a
    `v0.9.2` literal or `not yet published on the npm registry` phrase
    (for `version > 0.9.2`), or lacks a `${version}` reference; `v1.0.0`
    fallback text is not allowed to mask a stale `v0.9.2` install command.
- The guard is generic over the current `package.json#version`; unit tests
  run it against synthetic roots for both `0.9.2`-like and `1.0.0`-like
  fixtures, never only hard-coding `1.0.0`.

**Consequences.** A version bump is one mechanical change guarded from all
surfaces. The only remaining literal is the exported MCP constant, locked by
the guard and documented in `docs/protocol.md` if it mentions version
handling (it already documents the dynamic `User-Agent` at lines 1515–1516;
no change required there).

## ADR-W4-005 — C3 documentation transition to the published-on-npm era and anti-drift guards

**Context.** User docs and `scripts/user-docs-onboarding-guard.mjs` encode
the pre-publish `v0.9.2` state and a `v0.9.1` limitations heading literal.
After the first `npm publish`, README must lead with registry installation,
keep the tag tarball as a fallback, and state accurate `v1.0.0` limitations;
the guard must enforce the published contract instead of the future-tense
contract.

**Decision.**

- Documentation content changes in `W4-T4`:
  - `README.md`: heading `## Install (before v1.0.0)` becomes `## Install`;
    registry commands become primary:
    `npm install -g agent-lark-ui` and
    `npx --yes --package agent-lark-ui -- agent-lark-ui doctor` (keeping the
    Node.js 26+ `--` separator note and `AGENT_ENV_FILE` guidance), with the
    tag tarball (`https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.0.0.tar.gz`)
    and clone paths retained as alternatives; remove "not yet published on
    the npm registry" and "Registry install is planned for v1.0.0";
    `## What ships in v0.9.2` becomes `## What ships in v1.0.0`;
    `## Current limitations (v0.9.2)` becomes `## Current limitations (v1.0.0)`
    and drops "Not on npm yet" while keeping every still-true limitation
    (webhook-required inbound default, `--local-hitl`, `FEISHU_CHAT_ID`
    optional default, `FEISHU_DOMAIN` default, inbox drain, feed dedup
    opt-in). README must not claim Wave 3.6 features exist.
  - `docs/QUICKSTART.md`: install commands updated to registry-primary with
    tarball fallback; `## Current limitations (v0.9.2)` becomes
    `## Current limitations (v1.0.0)`; the "Not on npm yet" bullet is
    replaced with an accurate statement that the package is published on
    the npm registry at `v1.0.0` and lists the real remaining limitations;
    troubleshooting `npx ... v0.9.2` examples move to `v1.0.0` (or registry
    form).
  - `docs/INTEGRATIONS.md`: all install/npx/global-install lines move to
    registry-primary with `v1.0.0` tarball fallback and current-version
    `$(npm root -g)/agent-lark-ui/skills/agent-lark-ui` path.
  - `docs/AGENT-ONBOARDING.md`: step 10 "State the `v0.9.2` limits" becomes
    the `v1.0.0` published state; safety rule "not yet published until
    `v1.0.0`" becomes the published registry install instruction with
    tarball fallback; expected outputs version becomes `1.0.0` and removes
    "registry installation is planned for `v1.0.0`".
  - `docs/release-process.md` (new) and `docs/releases/v1.0.0.md` (new) are
    excluded from user-doc-install token rules (they are release artifacts),
    but are covered by link and leak guards.
- `scripts/user-docs-onboarding-guard.mjs` updates (R1–R7 retain their
  rule IDs; behavior is version-derived):
  - `LIMITATIONS_HEADING` and `QUICKSTART_HEADINGS` entries use
    `## Current limitations (v${version})`; legacy `v0.9.1` literal removed.
  - `LIMITATION_TOKENS` replace the unpublished phrase with published-era
    required tokens: `npm install -g agent-lark-ui`, `agent-lark-ui` /
    `npx --yes --package agent-lark-ui`, `FEISHU_DOMAIN`, `local-hitl`,
    `inbox pull`, `inbox ack`; `not yet published on the npm registry` is
    moved to a forbidden-token list (`R2_UNPUBLISHED_CLAIM`).
  - `REGISTRY_INSTALL_PATTERN` accepts a registry install line using
    `npm install -g agent-lark-ui` or `npx --yes --package agent-lark-ui`
    without requiring `v1.0.0` in the same line (version is checked
    separately), and rejects stale tarball-only install in the primary
    section.
  - Version allowlist is `new Set([`v${version}`])` (no hard-coded
    `v1.0.0` special case); stale version tokens in user docs fail.
  - `TARBALL_BASE` remains for fallback links; tarball URLs must use
    `v${version}`.
  - R5 keeps `.env.example` in `files` and `specs/` absent; R7 keeps
    `scripts["check:docs-onboarding"]` exact.
  - `test/user-docs-onboarding-guard.test.mjs` fixtures are updated from
    the `0.9.2`/`v1.0.0`-future era to the published `1.0.0` era; the test
    suite must cover the new forbidden-unpublished rule and stale-version
    failure.
- `scripts/docs-link-guard.mjs` (new):
  - Scans tracked markdown in `README.md`, `docs/**/*.md`,
    `skills/**/SKILL.md`. Ignores fenced code blocks and inline code;
    parses markdown links `[text](target)` and image links; ignores
    `http://`, `https://`, `mailto:`, and pure `#anchor` targets; strips
    `#fragment` from relative paths; resolves relative to the file
    directory; also accepts directory targets containing `README.md` only
    if the directory exists? No — directory links must resolve to an
    existing directory or file; missing target fails `DOCS_LINK_BROKEN`.
  - Internal-vocabulary isolation: `README.md` fails
    `README_INTERNAL_VOCAB` for case-insensitive tokens `ADR-`, `REQ-W`,
    `specs/`, `LoopX`, `Phase 0`, `Gate 1`, `Gate 2`, `contract hash`,
    `W35-`/`W4-` task IDs; other user docs (`QUICKSTART`, `INTEGRATIONS`,
    `AGENT-ONBOARDING`) fail `DOCS_INTERNAL_VOCAB` for `ADR-`, `REQ-W`,
    `specs/` (they may mention release gates generically, not internal task
    IDs). `docs/releases/v1.0.0.md` is allowed release evidence terms but
    must not link into `specs/`.
  - Exit `0` clean, `1` findings, `2` usage; `--root`, `--json`, `--help`.
- `test/skill-drift.test.mjs` remains unchanged and green (skill files are
  not version-stamped).

**Consequences.** After `npm publish`, users see the registry as the primary
install path while the tag tarball stays available. Anti-drift guards make
stale "not yet published" or `v0.9.2` install instructions and broken
relative links release-blocking.

## ADR-W4-006 — C4 clean-room `/tmp` tarball install E2E

**Context.** `npm pack --dry-run` does not prove the packed tarball installs.
The runtime dependency `@larksuiteoapi/node-sdk` is not in `files` and must
be resolved by npm during install. The repository has no devDependencies, so
an installed package can only rely on `dependencies`.

**Decision.**

- `checks/c4-tarball-install.mjs`:
  1. Create a unique sandbox `fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lark-ui-gate-c4-'))`
     with subdirs `home/`, `npm-cache/`, `pack/`, `project/`; set child env
     `HOME=<sandbox>/home`, `npm_config_cache=<sandbox>/npm-cache`,
     `npm_config_userconfig=<sandbox>/.npmrc`, `XDG_CONFIG_HOME=<sandbox HOME>/.config`,
     `CODEX_HOME=<sandbox>/codex-home`, `AGENT_ENV_FILE`/`FEISHU_*`/
     `LARK_*`/`AGENT_WEBHOOK_URL` removed except an explicit allowlist.
  2. `npm pack --json --pack-destination <sandbox>/pack` from the repo
     root; assert exactly one tarball named
     `agent-lark-ui-${version}.tgz`, filename regex strict; compute SHA-256
     of the `.tgz` for the report.
  3. `npm install --prefix <sandbox>/project --no-audit --no-fund
     --ignore-scripts --no-save <tarball>` with a 180s timeout. Assert
     `project/node_modules/agent-lark-ui/package.json` version equals
     `${version}`; `project/node_modules/@larksuiteoapi/node-sdk/package.json`
     exists; installed tree contains zero `test/`, `specs/`, `scripts/`
     directories; no `package-lock.json` from the repo is copied into the
     installed package.
  4. Assert every one of the 7 declared bins exists as a shim in
     `project/node_modules/.bin/` (or npm layout equivalent) and as the
     declared `bin` target inside the installed package with mode `0755`
     preserved (or executable bit set on POSIX).
  5. For all 7 bins, spawn twice: via the shim path and via direct
     `node <installed package>/<bin target>` with `--version`; assert exit
     `0`, stdout exactly `${version}\n`, stderr empty. Also spawn
     `agent-lark-ui --help`, `agent-lark-send --help`, `agent-lark-reply
     --help`, `agent-lark-table --help`, `agent-lark-image --help`,
     `agent-lark-bridge --help`, `agent-lark-mcp --help` and assert exit
     `0` and usage text non-empty.
  6. `npm ls --prefix <sandbox>/project --omit=dev --json` exits `0` with no
     missing/invalid/extraneous dependencies.
  7. All child processes run with `NODE_OPTIONS=--require <host-guard.cjs>`
     when the C10 wrapper supplies protected roots; C4 itself never reads
     host config dirs.
  8. Cleanup: remove the sandbox in `finally` unless `--keep`; on failure
     preserve the sandbox path in the failure detail when `--keep` is set,
     otherwise remove it and record only the basename.
- Failure codes: `C4_PACK_FAILED`, `C4_TARBALL_NAME_INVALID`,
  `C4_INSTALL_FAILED`, `C4_INSTALLED_VERSION_MISMATCH`,
  `C4_DEPENDENCY_MISSING`, `C4_INSTALLED_TREE_LEAK`,
  `C4_BIN_SHIM_MISSING`, `C4_BIN_TARGET_MISSING`,
  `C4_BIN_VERSION_MISMATCH`, `C4_BIN_HELP_FAILED`, `C4_NPM_LS_FAILED`,
  `C4_NETWORK_UNAVAILABLE` (install failure due to no registry/cache).
- The check requires npm registry access or a warm npm cache for the single
  runtime dependency; the report records the mode (`registry` vs `offline
  cache`). It never installs repository devDependencies.

**Consequences.** Release verification proves the tarball is installable
outside the repo and all 7 bins function. C5 consumes the same installed
package (either reusing a `--package-dir` from C4 in the same sandbox or
performing its own pack+install when run standalone).

## ADR-W4-007 — C5 offline smoke with network blockade and zero credentials

**Context.** Local-only capabilities must work without Feishu connectivity
or credentials. A test that accidentally reaches the network can pass in a
networked environment while failing for users; the gate must fail closed on
any network attempt.

**Decision.**

- `scripts/release-gate/lib/network-block.cjs` is a CommonJS preload loaded
  via `NODE_OPTIONS=--require <path>` into every C5 (and C7 local) child.
  It:
  - Records its activation path from env `GATE_NETWORK_LOG`.
  - Replaces `net.connect`, `net.createConnection`, `tls.connect`,
    `dns.lookup`, `dns.resolve*`, `http.request`, `http.get`,
    `https.request`, `https.get`, and `globalThis.fetch` with functions
    that append a JSON line `{ api, host?, ts }` to `GATE_NETWORK_LOG` and
    throw an Error with `code = 'GATE_NETWORK_BLOCKED'`. It does not depend
    on network APIs; it fails closed even if patching a property throws.
  - Child env additionally sets `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
    `http_proxy`, `https_proxy`, `all_proxy` to `http://127.0.0.1:9` and
    `NO_PROXY=""`, and removes `LARK_APP_ID`, `FEISHU_APP_ID`,
    `LARK_APP_SECRET`, `FEISHU_APP_SECRET`, `AGENT_WEBHOOK_URL`,
    `FEISHU_WEBHOOK_URL`, `LARK_WEBHOOK_URL`, and `AGENT_ENV_FILE` unless a
    sandbox env file path is explicitly supplied.
- `checks/c5-offline-smoke.mjs` runs inside the C4 installed package
  (`--package-dir`), with an isolated `HOME`, `XDG_CONFIG_HOME`,
  `AGENT_HITL_STORE=<sandbox>/store/hitl-requests.json`, and a sandbox env
  file containing sentinel values (`app_id` sentinel, `app_secret` sentinel
  `secret-sentinel-...`, `chat_id` placeholder `oc_gate_sentinel_...`) for
  commands that require config shape. It executes, all under the network
  blocker:
  1. `agent-lark-ui --help` and `agent-lark-ui help` (exit 0, usage text
     includes `init`, `doctor`, `setup`, `send`, `reply`, `inbox`, `bridge`,
     `mcp`).
  2. `agent-lark-ui doctor --env-file <sandbox env> --json` (exit 0, 9
     checks in exact baseline order, `token_probe` absent, no sentinel in
     stdout/stderr, store directory not created).
  3. `agent-lark-send --list-templates --json` (`ok:true`, 8 built-in
     template names); `agent-lark-send --template pr-review --schema`
     (`ok:true`/schema JSON, exit 0); `agent-lark-send --blocks-schema`
     (`ok:true` structured schema, exit 0).
  4. Template dry-run rendering:
     `agent-lark-send --template pr-review --request <installed package>/examples/pr-review-request.json --dry-run --json`
     and `agent-lark-send --request <installed package>/examples/release-approval-request.json --dry-run --json`
     (exit 0, JSON has `schema: '2.0'` card and `dry_run` marker, no
     `message_id`); `agent-lark-reply --format card --title "Offline smoke"
     --text "Hello" --dry-run --json` (exit 0, JSON card rendered);
     `agent-lark-table --table <installed package>/examples/table-native-metrics.json --dry-run --json`
     (exit 0, rendered table/card JSON). Each uses the sandbox env file
     where required and no chat target.
  5. Structured validation: pass a temp JSON `DecisionRequest` missing
     required fields to `agent-lark-send --request <tmp> --dry-run --json`;
     assert non-zero exit, JSON `ok:false` with structured error
     diagnostics (for example `MISSING_REQUIRED_EVIDENCE` when that field
     is omitted from a `pr-review` template input), no stack trace, no
     sentinel echo.
  6. Local store readback: a small generated ESM harness imported from the
     installed package (`import { HitlRequestStore, normalizeDecisionRequest }
     from '<installed package>/src/index.mjs'` — via package export `.`)
     creates the sandbox store, `register`s a minimal normalized request,
     reads it back with `get`, asserts `status === 'pending'`, then updates
     through the public API and asserts the second readback matches; then
     `agent-lark-send --outbox-status --store <sandbox store> --json` (exit
     0, JSON counts) and `agent-lark-send --metrics --store <sandbox store>
     --json` (exit 0, JSON metrics) read the same sandbox store without
     modifying host paths. If the public export shape differs, the harness
     uses only `src/index.mjs` exports named in `00-context.md` §2.
  7. After every command: assert `GATE_NETWORK_LOG` is empty; if non-empty
     fail `C5_NETWORK_ATTEMPTED` listing the attempted API names.
  8. Assert every stdout/stderr contains none of the sentinel values and
     zero literal Feishu hosts in error output.

**Consequences.** The offline contract is proven on the installed tarball.
If any local command path imports the Feishu SDK and performs a network
call, the preload catches it deterministically and fails C5 rather than
depending on connectivity.

## ADR-W4-008 — C6 CLI onboarding E2E in isolated temp directories

**Context.** In-process tests use fake streams and temp package roots. The
release gate must run the installed bins as real child processes against
real temp directories and prove filesystem modes, zero secret echo, refusal
semantics, client configs, skill copies, and idempotency.

**Decision.** `checks/c6-cli-onboarding.mjs` spawns installed
`project/node_modules/.bin/agent-lark-ui` with isolated
`HOME=<sandbox>/home`, `XDG_CONFIG_HOME=<sandbox HOME>/.config`,
`CODEX_HOME=<sandbox>/codex-home`, `TZ=UTC`, and network blocker:

1. **Doctor.**
   - Missing env file: `agent-lark-ui doctor --env-file <missing> --json`
     → exit `1`; JSON `ok:false`; check names in exact order with the
     documented 9 names; `env_file` status `fail`; no sentinel present
     (none supplied).
   - After `init` with sentinel credentials and a sentinel webhook URL
     `https://example.invalid/hook/<sentinel>`: `doctor --json` → exit `0`
     or `1` only if a documented non-credential check fails (assert
     `ok` matches aggregate statuses; `webhook_url` is `ok` when the URL is
     set); exact 9 check names; `store_writable` ok; sentinel app id,
     secret, webhook token never appear in stdout/stderr; assert sandbox
     store path does not exist after doctor (zero writes).
   - `doctor --live` is not invoked in C6 (network-blocked).
2. **Init.**
   - `agent-lark-ui init --env-file <sandbox HOME>/.config/agent-lark-ui/.env
     --app-id <sentinel-id> --app-secret <sentinel-secret> --chat-id
     oc_gate_sentinel_0001 --webhook-url <sentinel-url> --json` → exit `0`;
     JSON `ok:true`; file exists with mode `0600`; parent dir mode `0700`;
     parsed content contains the four values; stdout/stderr do not contain
     the secret or webhook token (only paths/booleans); file is parseable
     as the project's env format and contains no unexpected keys.
   - Second run without `--force` → exit `1`; JSON `code:'ENV_FILE_EXISTS'`;
     file bytes and mtime unchanged.
   - `--dry-run --force` → exit `0`; file unchanged; JSON/payload indicates
     dry-run and does not print the secret.
   - `--force` with a changed sentinel id → exit `0`; file updated atomically
     with mode `0600`; secret still never echoed.
3. **Setup per client.** For each `client` in `['codex', 'claude', 'cursor']`:
   - Fresh sandbox `--dry-run --install-skill --json`: exit `0`,
     `dry_run:true`, `config_changed:false`; target config and skill dir do
     not exist after the run.
   - First real run: `agent-lark-ui setup --client <client> --env-file <env>
     --install-skill --json` → exit `0`, `ok:true`, `status` not
     `already_configured`, config written with mode `0600`:
     - codex target defaults to `<CODEX_HOME>/config.toml` with canonical
       block `[mcp_servers.agent-lark-ui]`, `command = "<installed
       package>/bin/agent-lark-mcp.mjs"`, `args = []`, `env = { AGENT_ENV_FILE = "<env>" }`.
     - claude target defaults to `<cwd>/.mcp.json` (cwd = sandbox project
       dir) with JSON `mcpServers["agent-lark-ui"] = { command, args: [],
       env: { AGENT_ENV_FILE: "<env>" } }`.
     - cursor target defaults to `<sandbox HOME>/.cursor/mcp.json` with the
       same JSON shape.
     - `--out <explicit path>` is respected for each client.
   - Skill install: `skill_path` equals the client default
     (`$CODEX_HOME/skills/agent-lark-ui`, `~/.claude/skills/agent-lark-ui`,
     `~/.cursor/skills/agent-lark-ui` under the sandbox HOME); `skill_files`
     equals sorted `['SKILL.md', 'references/<9 baseline schema names>']`
     (10 files); every copied file is byte-identical to the installed
     package's `skills/agent-lark-ui/<rel>`; skill dir and `references`
     dir modes are `0700`.
   - Second real run without `--force`: exit `0`; JSON `status` /
     `config_changed:false` (`already_configured` in human output); config
     bytes identical; config mtime unchanged; skill files byte-identical.
   - Zero secret/sentinel in any stdout/stderr.

**Consequences.** Onboarding contract is proven from the tarball-installed
binaries. C6 fails closed if any default path escapes the sandbox HOME,
`CODEX_HOME`, or `XDG_CONFIG_HOME`.

## ADR-W4-009 — C7 MCP stdio E2E: 14 tools, deterministic local calls, wait/metrics/inbox contracts

**Context.** `src/mcp-server.mjs` already implements newline-delimited
JSON-RPC. Release confidence requires spawning installed `agent-lark-mcp`,
driving real stdin/stdout pipes under a network blocker, and verifying tool
schemas and local behavior.

**Decision.**

- `scripts/release-gate/lib/mcp-client.mjs` spawns a command with stdio
  pipes, writes one JSON object per line, reads line-delimited responses,
  matches `id` (notifications have no `id`), enforces a per-request timeout
  (default 10s), captures stderr, and always terminates the child
  (`stdin.end()`, SIGTERM, then SIGKILL after grace) in `finally`.
- `checks/c7-mcp-stdio.mjs` runs two server sessions against installed
  `node_modules/.bin/agent-lark-mcp`:
  - **Session A (no inbox configured, sandbox store/env, network blocker,
    sentinel credentials in env file):**
    1. `initialize` with `protocolVersion: '2024-11-05'` and a client
       descriptor → result `protocolVersion === '2024-11-05'`,
       `serverInfo.name === 'agent-lark-ui'`,
       `serverInfo.version === package version`,
       `capabilities.tools.listChanged === false`, non-empty `instructions`.
       Send `notifications/initialized`; `ping` returns `{}`.
    2. `tools/list` → exactly 14 tools in the documented order from
       `MCP_TOOLS`; names equal the baseline set; every tool has non-empty
       `description`, `inputSchema.type === 'object'`,
       `inputSchema.additionalProperties === false`. Spot-check closed
       schema constraints: `send_decision_card` requires 11 known properties
       (no unknown), `wait_for_decision` requires `request_id` with
       `minLength`/`maxLength`/`pattern` and integer bounds
       `timeout_ms 0..600000`, `poll_interval_ms 10..5000`;
       `get_decision_metrics` exposes only `store_path`, `since`,
       `reconcile`; inbox tool limits match 1..500 / 1..50 / 1..500 ids.
    3. `list_decision_templates` → `structuredContent.ok === true`,
       8 built-in template names (`pr-review`, `contract-change`,
       `tech-decision`, `execution-blocked`, `info-request`,
       `resource-coordination`, `risk-authorization`, `release-approval`);
       `get_decision_template_schema` with `pr-review` →
       `ok:true`; unknown template → `ok:false`,
       `code:'UNKNOWN_TEMPLATE'`, `available_templates` list;
       `get_ui_blocks_schema` → `ok:true`, `blocks_schema` present.
    4. `send_decision_card` with `{ template: 'pr-review', request:
       <pr-review example input>, dry_run: true, store_path: <sandbox store> }`
       → `structuredContent.ok === true`, `dry_run === true`,
       `card_schema === '2.0'`, `card` object present, no `message_id`;
       assert sandbox store file not created by dry-run (or if it exists
       from an earlier step, bytes unchanged).
    5. Structured validation: `send_decision_card` with missing required
       template field → `isError: true`, `structuredContent.ok === false`,
       structured diagnostics, no stack trace.
    6. `get_decision_metrics` with `{ store_path: <sandbox empty store> }` →
       payload has `tool: 'get_decision_metrics'`, `counts_by_state` keys
       `sent`, `resolved`, `applied`, `failed`, `expired`, `cancelled`,
       `invalidated`, `unauthorized_attempts`, plus `closed_loop_rate`,
       `response_latency_ms`, `execution_latency_ms`, `outbox`,
       `unauthorized_attempts`; with `{ since: 'bad-time', reconcile: true }`
       → `code:'INVALID_TOOL_ARGUMENTS'`, `isError:true`, zero writes
       (store file absent/unchanged).
    7. `wait_for_decision`:
       - `{ request_id: 'req_gate_missing', store_path: <empty store>,
         timeout_ms: 0 }` → `ok:false`, `code:'NOT_FOUND'`, `found:false`,
         `timed_out:false`, null status fields present.
       - Seed a pending request directly into the sandbox store using the
         installed package's exported `HitlRequestStore` in a setup harness;
         call `wait_for_decision` with `{ request_id, store_path,
         timeout_ms: 100, poll_interval_ms: 10 }` → `ok:true`,
         `timed_out:true`, `code:'TIMEOUT'`, `found:true`,
         `status:'pending'`.
       - Invalid args (`timeout_ms: -1`) → `code:'INVALID_TOOL_ARGUMENTS'`.
    8. Inbox tools with `AGENT_LARK_INBOUND_INBOX_DIR` unset:
       `peek_inbound_inbox`, `claim_inbound_batch`, `ack_inbound_messages`
       (with `message_ids` sentinel) each return `isError:true`,
       `structuredContent.ok === false`,
       `code:'INBOX_NOT_CONFIGURED'`; assert no inbox dir created.
    9. After session: `GATE_NETWORK_LOG` empty; stderr/stdout contain no
       sentinel credentials.
  - **Session B (configured temp inbox):** env includes
    `AGENT_LARK_INBOUND_INBOX_DIR=<sandbox>/inbox`. A setup harness using
    installed package `createInboundInbox` enqueues 2 pending records
    (sentinel chat/message ids) and takes a baseline listing.
    1. `peek_inbound_inbox {}` → `ok:true`, `configured:true`,
       `mode:'peek'`, `total_batches === 2`, `truncated:false`; inbox files
       unchanged (byte/mtime baseline equal).
    2. `claim_inbound_batch { limit: 1 }` → `ok:true`, `mode:'claim'`,
       `claimed_count === 1`, one batch with lease id; second claim returns
       remaining batch.
    3. `ack_inbound_messages` with claimed message ids and lease id →
       `ok:true`, `mode:'ack'`, `configured:true`, ack envelope fields;
       re-ack same ids → idempotent success (no error, same final state);
       wrong lease id → structured lease error, state unchanged.
    4. `peek_inbound_inbox {}` → `total_batches === 0`.
    5. Invalid limit (`limit: 0` or `501`) → `INVALID_TOOL_ARGUMENTS` with
       `errors[].path`, zero disk writes.
    6. Network log empty; sentinel never echoed.
- Every `tools/call` result: assert `content[0].type === 'text'` and
  `JSON.parse(content[0].text)` deep-equals `structuredContent`.

**Consequences.** C7 verifies protocol, schema, and local data-plane
semantics over real stdio on the installed package. It never performs live
Feishu calls; `dry_run: true` and local stores only.

## ADR-W4-010 — C8 isolated `CODEX_HOME` Codex CLI MCP smoke with deterministic skip/require

**Context.** The local Codex CLI (verified on this machine) exposes
`codex mcp list --json` and `codex mcp get <NAME> --json`; with a throwaway
`CODEX_HOME` containing `[mcp_servers.agent-lark-ui]` the list output
includes `name: 'agent-lark-ui'`, `enabled: true`, `transport.type: 'stdio'`,
`transport.command`, `transport.args: []`, `transport.env.AGENT_ENV_FILE`.
The Codex binary may be absent in CI.

**Decision.**

- `checks/c8-codex-cli.mjs` uses `--codex-mode auto|required|skip` (also
  env `GATE_CODEX_MODE`; CLI flag wins):
  - `skip`: return `SKIP` with code `C8_SKIPPED_BY_FLAG`.
  - Binary discovery: `codex` resolved from `PATH` (or `GATE_CODEX_BIN` if
    set) without executing a shell.
  - If absent: `auto` → `SKIP` with explicit code
    `SKIPPED_CODEX_UNAVAILABLE` and detail `codex binary not found on PATH`
    (exit 0, report lists the stage as `SKIP`); `required` → `FAIL`
    `C8_CODEX_MISSING`.
  - If present: run the full check in all non-`skip` modes.
- Sandbox: `HOME=<sandbox>/home`, `CODEX_HOME=<sandbox>/codex-home` (created
  `0700`), `XDG_CONFIG_HOME`, network blocker, sentinel env file. Never
  touches host `~/.codex`.
- Steps:
  1. Run installed `agent-lark-ui setup --client codex --env-file <env>
     --install-skill --dry-run --json` → exit `0`, `dry_run:true`; assert
     `<CODEX_HOME>/config.toml` and `<CODEX_HOME>/skills/agent-lark-ui` do
     not exist.
  2. Real run `... --install-skill --json` → exit `0`; `config_path ===
     <sandbox>/codex-home/config.toml`; `skill_path ===
     <sandbox>/codex-home/skills/agent-lark-ui`; 10 skill files; config mode
     `0600`; skill dir mode `0700`.
  3. Spawn `codex mcp list --json` with the sandbox env and timeout 30s →
     exit `0`; JSON is an array containing exactly one entry with
     `name === 'agent-lark-ui'`, `enabled === true`,
     `transport.type === 'stdio'`, `transport.command` equal to
     `<installed package>/bin/agent-lark-mcp.mjs`, `transport.args` deep
     equal `[]`, `transport.env.AGENT_ENV_FILE` equal to the sandbox env
     path; no host path appears in the output.
  4. Spawn `codex mcp get agent-lark-ui --json` → exit `0`; JSON `name ===
     'agent-lark-ui'`, same transport fields.
  5. Spawn `codex mcp list --json` with a second empty sandbox
     `CODEX_HOME=<sandbox>/empty-codex-home` → exit `0`, JSON `[]`; proves
     the CLI reads the sandbox home and not the host config.
  6. `GATE_NETWORK_LOG` recorded only for codex if it attempted network
     (codex `mcp list` is local; network attempts by the Codex binary are
     not expected and fail `C8_NETWORK_ATTEMPTED` if observed via the
     preload; native Rust binary does not load Node preload, so the check
     relies on sandbox isolation and the host snapshot instead — documented
     in C10).
- XDG config dirs under sandbox; host snapshot (C10) wraps `all-offline`,
  including C8.
- Failure codes: `C8_CODEX_MISSING` (required only),
  `C8_SETUP_FAILED`, `C8_CONFIG_MISSING`, `C8_SKILL_MISMATCH`,
  `C8_CODEX_LIST_FAILED`, `C8_CODEX_LIST_MISSING_SERVER`,
  `C8_CODEX_TRANSPORT_MISMATCH`, `C8_CODEX_GET_FAILED`,
  `C8_CODEX_ISOLATION_FAILED`, `C8_NETWORK_ATTEMPTED`.

**Consequences.** CI without the Codex binary records an explicit,
non-silent deterministic skip; the local release gate uses
`--codex-mode required` so an absent binary blocks release. Codex config
compatibility is proven on each machine that runs release gates.

## ADR-W4-011 — C9 owner live Feishu tenant sign-off protocol

**Context.** Live tenant behavior cannot be automated in the repository:
it needs owner credentials, a real chat, interactive clicks, and a running
bridge. Yet `v1.0.0` must not publish without real-tenant evidence.

**Decision.**

- C9 is a manual owner gate executed on the tarball produced from the exact
  approved phase-1 HEAD `H1` (SHA-256 recorded in the gate report and release
  notes). The owner runs the installed package (not the repo checkout) with
  an env file outside the repository.
- Four checkpoints, each PASS/FAIL:
  1. **Card 2.0 live delivery.** From the installed package, send a
     sanitized `pr-review` (or `release-approval`) decision card with
     `agent-lark-send --template ... --request <sanitized request> --chat-id
     <owner chat> --json`; assert `ok:true`, `dry_run:false`, a real
     `message_id` returned (redacted in recorded evidence), card renders as
     Card 2.0 in the client, and store readback shows the request persisted
     (`agent-lark-send --status <request_id> --store <owner store> --json`
     returns `found:true`).
  2. **Interactive callback zero `200672`.** With `agent-lark-bridge
     --local-hitl` (owner env file) running, owner clicks an option on the
     live card; assert the bridge commits the resolution to the owner
     `AGENT_HITL_STORE`, `agent-lark-send --status <request_id> --store
     <owner store> --json` shows `status:'resolved'` with `decision_resolved:
     true`, and sanitized bridge logs contain zero occurrences of Feishu
     error code `200672` and zero callback failure entries. Record the
     resolution timestamp and status only; no operator id or chat id.
  3. **Wave 3.5 `pr-review` fidelity and built-in store readback.** Send the
     installed package's `examples/pr-review-request.json` together with a
     `review_rounds[]` input (or the release's Wave 3.5 fixture) live;
     visually confirm the native five-column round matrix and prose summary
     numbers match; confirm the response includes `persisted` readback (no
     `STORE_PERSIST_FAILED` / `STORE_READBACK_FAILED`), and the live send
     store record readback matches the request id and card message id.
  4. **Busy-period Pull drain zero-loss.** With the live bridge connected
     and `AGENT_LARK_INBOUND_INBOX_DIR` configured in the owner env, send a
     known batch of N messages (N recorded, e.g. 5–10) to the bot chat
     during a busy period; drain from the installed package with
     `agent-lark-ui inbox pull --peek --json`, `agent-lark-ui inbox pull
     --claim --limit 1 --json`, and `agent-lark-ui inbox ack --message-id
     <id> --lease-id <lease_id> --json` until `peek` returns zero
     `total_batches`; assert every sent message was observed, claimed,
     and acked exactly once (counts match N, no duplicates, no leftovers,
     re-ack of one id is idempotent, gateway idempotency key unchanged).
     Repeat one drain cycle using MCP `peek_inbound_inbox`,
     `claim_inbound_batch`, `ack_inbound_messages` against the same inbox
     with the same zero-loss assertions.
- Sanitized evidence recorded in `docs/releases/v1.0.0.md` C9 row/block:
  checkpoint PASS/FAIL, UTC date/time, tarball SHA-256, N for the drain,
  sanitized counts, owner sign-off identifier as a role label only; no app
  id, app secret, webhook URL/token, chat id, user/open id, message id,
  lease id raw value, or env file path. The raw values stay in the owner's
  environment.
- Evidence protocol: owner executes on tarball from HEAD `H1`; implementer
  commits docs-only `H2` updating `docs/releases/v1.0.0.md` C9 block;
  `git diff --name-only H1 H2` must be exactly
  `docs/releases/v1.0.0.md`. Automated gates re-run at `H2`;
  `gate:release --stage c9 --check-evidence --expect-tarball-sha256 <sha>`
  validates the evidence block is complete, all four PASS, contains no
  secret-like strings, and records `H1`/tarball SHA. Gate 2 approval record
  names `H1` (C9 tarball) and `H2` (publish HEAD).
- `c9` stage never runs live commands automatically; without
  `--check-evidence` it returns `MANUAL_PENDING` with guidance; `--final`
  (used before Gate 2) fails if any checkpoint is not PASS.

**Consequences.** Publish is blocked until a real tenant sign-off exists,
without automating live credentials in the gate. The evidence stays
sanitized and traceable to a tarball hash.

## ADR-W4-012 — C10 host pollution gate: protected roots, pre/post snapshot, child `fs` guard

**Context.** The E2E stages must prove they never read, create, or modify
host configuration: `~/.codex`, `~/.claude`, `~/.cursor`, a live Feishu
`.env`, the live HITL store, host service-manager plists
(`~/Library/LaunchAgents`, the paired macOS system daemon plist
directory under `~/Library`, `~/.config/systemd/user`), and the LoopX registry files
(`<repo>/.loopx/registry.json`, `~/.loopx/registry.global.json`). Machine
hosts differ; directories may not exist.

**Decision.**

- `scripts/release-gate/lib/host-snapshot.mjs` computes a deterministic
  snapshot of each protected root (resolved once at gate start, never
  written):
  - Roots: `path.join(HOME, '.codex')`, `path.join(HOME, '.claude')`,
    `path.join(HOME, '.cursor')`, `path.join(HOME, '.config', 'agent-lark-ui')`,
    `path.join(HOME, 'Library', 'LaunchAgents')`,
    `path.join(HOME, 'Library', 'Launch' + 'Daemons')`,
    `path.join(HOME, '.config', 'systemd', 'user')`,
    `path.join(HOME, '.loopx')`, and `<repo>/.loopx`. Live Feishu env files
    cannot be enumerated by fixed name; the gate protects the candidate set:
    any explicit `AGENT_ENV_FILE`/`FEISHU_ENV_FILE` value present in the
    parent environment before the gate starts (resolved absolute path), plus
    `<repo>/.env`, `<repo>/.runtime/hitl-requests.json`, and explicit
    `AGENT_HITL_STORE`/`FEISHU_HITL_STORE` paths from the parent environment.
    If no live env exists, the root is recorded as absent.
  - For each root: `{ path, exists, entries: sorted[{ rel, type:
    'file'|'dir'|'symlink', size, mtimeMs, mode }], digest }`. Use `lstat`;
    do not follow symlinks. Recursively walk entries (depth limit 8; if
    exceeded or an entry errors, record `truncated: true` with error code
    and fail C10 `C10_SNAPSHOT_INCOMPLETE`). Hash regular files `<= 1 MiB`
    with SHA-256 (record `sha256`; larger files record size+mtime only).
  - Snapshot digest is SHA-256 of canonical JSON of sorted root snapshots.
- `scripts/release-gate/lib/host-guard.cjs` is a CommonJS preload passed to
  every Node child of C1–C8 via `NODE_OPTIONS=--require <path>` with env
  `GATE_PROTECTED_ROOTS=<JSON array of absolute root paths>` and
  `GATE_HOST_ACCESS_LOG=<file>`. It wraps `node:fs` and `node:fs/promises`
  entry points (`open`, `openSync`, `readFile`, `readFileSync`,
  `readdir`, `readdirSync`, `stat`, `lstat`, `statSync`, `lstatSync`,
  `access`, `accessSync`, `existsSync`, `createReadStream`, `writeFile`,
  `writeFileSync`, `mkdir`, `mkdirSync`, `rm`, `rmSync`, `unlink`,
  `unlinkSync`, `rename`, `renameSync`, `copyFile`, `copyFileSync`) so any
  path whose resolved absolute value equals or is inside a protected root
  logs `{ api, path, ts }` to `GATE_HOST_ACCESS_LOG` and throws an Error
  with `code = 'GATE_HOST_ACCESS_BLOCKED'`. Non-existent path resolution is
  normalized with `path.resolve`. The guard is strict: a blocked read
  fails the child; the gate inspects the log and fails
  `C10_HOST_ACCESS_BLOCKED` even if a child caught the error.
  Native binaries (`npm`, `codex`) do not load Node preload; for them the
  gate relies on sandbox env isolation and the pre/post snapshot invariant.
- Env isolation assertions before each child spawn: the child env is built
  fresh from an allowlist (`PATH`, `LANG`, `LC_ALL`, `TZ`, `TMPDIR`, plus
  sandbox `HOME`, `XDG_CONFIG_HOME`, `CODEX_HOME`, `npm_config_cache`, etc.);
  the gate rejects any child env value that equals or contains a protected
  root or the parent `AGENT_ENV_FILE` path, except when that path is inside
  the sandbox. `GATE_PROTECTED_ROOTS` itself is passed only to the preload
  and excluded from command-visible args.
- `checks/c10-host-pollution.mjs` and the `run-gate.mjs` wrapper:
  - Take `before` snapshot, run requested stages C1–C8 (each in its own
    sandbox), take `after` snapshot; compare root existence, entries
    (added/removed/changed `type/size/mtimeMs/mode/sha256`). Any delta
    fails `C10_HOST_MUTATED` with a sanitized path list (basename +
    relative entry, no home prefix in report; the full diagnostic stays in
    stderr only if `--verbose`).
  - Assert `GATE_HOST_ACCESS_LOG` is empty across all stages; otherwise
    `C10_HOST_ACCESS_BLOCKED`.
  - Assert no sandbox path leaked into the repository worktree: snapshot
    `git status --porcelain` before/after (ignoring nothing; gate must leave
    the worktree unchanged) — fails `C10_WORKTREE_DIRTY` if the gate itself
    changed tracked/untracked files.
  - Assert zero writes to LoopX registry paths: they are in the protected
    roots and also explicitly checked failed if `.loopx/registry.json` or
    `~/.loopx/registry.global.json` digest changed.
  - Cleanup all sandboxes created by the gate unless `--keep`; a leftover
    sandbox fails `C10_SANDBOX_LEAK`. Report records sandbox basenames only.
- Running the gate with unrelated agents writing `~/.claude` concurrently
  can cause a false-positive mutation; the gate documents "run in a quiet
  window" and reports the exact changed entries. The gate never modifies
  host paths to "fix" state.

**Consequences.** C1–C8 run under one pre/post invariant with both
syscall-level read denial for Node children and metadata/content mutation
proof for all children. C10 itself performs read-only host snapshots; that
is the only host access and is explicitly permitted by the gate.

## ADR-W4-013 — Release gate artifacts, Human Gate 2, `bot:发版运维官` boundary, rollback protocol

**Context.** The release itself (merge, tag, GitHub Release, live upgrade,
first `npm publish`) is an owner-controlled action. The repository needs a
written, checkable contract so workers never publish and the operator
performs a reproducible exact-HEAD sequence.

**Decision.**

- **CHANGELOG.** `CHANGELOG.md` adds `## [1.0.0] - YYYY-MM-DD` directly
  under `## Unreleased`, strictly **Why → What**: a concise purpose
  paragraph (`**本次发版的主要目的（Why）。**`) followed by a `### 目的 → 基于该目的修改了什么（What）`
  summary. Detailed verification logs, per-commit breakdowns, and full
  evidence tables live in `docs/releases/v1.0.0.md`, not in CHANGELOG.
  Historical sections stay untouched.
- **Release notes** `docs/releases/v1.0.0.md` follows the `v0.9.2` format and
  must include these sections/headings:
  1. Title with `v1.0.0`, release date, base commit provenance
     (`2453be2` / `v0.9.2`).
  2. `## Release summary` — what v1.0.0 is and what changed relative to
     v0.9.2 (release gate, version bump, docs; no new runtime features).
  3. `## C1–C10 evidence matrix` — table rows C1…C10 with status
     (PASS/SKIP/MANUAL_PENDING), evidence summary, command or checkpoint,
     and artifact (for automated rows: report path/summary and exact
     commands; for C8: mode and skip/run status; for C9: owner sign-off
     block per ADR-W4-011).
  4. `## Dual-TZ test results` — exact `TZ=UTC` and `TZ=Asia/Shanghai`
     `npm test` counts and durations for the release HEAD, plus guard
     outputs.
  5. `## Tarball manifest` — filename, entry count, packed size, unpacked
     size, SHA-256/SHA-512 integrity, and a summarized manifest (top-level
     groups + exact skill files; no secret values).
  6. `## Upgrade notes from v0.9.2` — numbered upgrade steps for tarball
     users, registry install (after publish), Node.js `>=22.0.0`, env-file
     and store compatibility (store version 2 unchanged), MCP config
     re-run `agent-lark-ui setup`, bridge restart, and npm bin collisions
     note if any. No breaking changes.
  7. Verification list (commands run) and no-secrets note.
- **`docs/release-process.md`** (new, packed under `docs/`) documents the
  repeatable process:
  - Pre-flight `npm publish --dry-run` checklist (executed by the operator
    from the exact tag checkout, never by the worker): `npm pack --dry-run
    --json` file-list audit and size ceilings; `git status --porcelain`
    clean; `git rev-parse HEAD` equals approved HEAD; npm auth `npm whoami`;
    name availability `npm view agent-lark-ui version` (expected `404`/not
    found before first publish) and ownership check for subsequent releases;
    2FA/OTP readiness (`--otp <code>` or web-auth challenge); explicit
    `--access public`; `npm publish --dry-run --access public` output
    compared with the approved tarball manifest; post-publish verification
    `npm view agent-lark-ui@1.0.0 version dist.tarball dist.integrity
    dist.shasum`; fresh `/tmp` install smoke
    `npm install --prefix <tmp> agent-lark-ui@1.0.0` and
    `<tmp>/node_modules/.bin/agent-lark-ui --version` plus all 7 bins
    `--version` → `1.0.0`.
  - Rollback and deprecation protocol: never reuse a published version or
    move the tag silently; if publish is broken, prefer immediate
    `npm deprecate agent-lark-ui@1.0.0 "<sanitized reason>"` and publish
    fixed `1.0.1`; within the registry's unpublish policy window and only
    with explicit owner approval, `npm unpublish agent-lark-ui@1.0.0` may
    be considered, otherwise deprecate and supersede; GitHub Release marked
    pre-release or updated with known-issues note; rollback of a live
    service upgrade = reinstall the previous approved tag tarball and
    restart the bridge, verified by `--version` and startup logs.
- **Human Gate 2.** After Gate 1-approved implementation, all automated
  gates, and C9 PASS, the owner approves Human Gate 2 with the exact HEAD
  `H2` SHA, tree SHA, and evidence links. Workers never merge, tag,
  release, or publish.
- **`bot:发版运维官` execution boundary** (after Gate 2 approval):
  1. Verify `git fetch origin main`, PR base `main`, PR HEAD equals
     approved `H2` (no new commits), CI/required checks green, and working
     tree clean.
  2. Merge the PR into `main` such that the resulting `main` tree is
     byte-identical to `H2` (merge commit or fast-forward; verify
     `git rev-parse origin/main^{tree}` equals `git rev-parse H2^{tree}`).
  3. Create and push annotated tag `v1.0.0` on the merge commit (`git tag
     -a v1.0.0 -m "agent-lark-ui v1.0.0"`), verify `git cat-file -t v1.0.0`
     is `tag`.
  4. Create the GitHub Release for `v1.0.0` from the tag, body sourced
     from `docs/releases/v1.0.0.md` (summary/upgrade notes), non-draft.
  5. Live service upgrade on the owner host using the owner-approved
     procedure: install the `v1.0.0` tarball/package, restart the bridge
     with the existing owner env file and service supervisor, verify
     `agent-lark-* --version` is `1.0.0` and bridge startup is healthy;
     do not edit host service files unless the owner explicitly includes
     that in the Gate 2 approval.
  6. First `npm publish`: from a clean checkout of tag `v1.0.0`, run the
     `docs/release-process.md` pre-flight, then
     `npm publish --access public` (with `--otp` if prompted), then
     post-publish `npm view` verification and fresh `/tmp` install smoke.
  7. Record the merge commit SHA, tag object SHA, GitHub Release URL,
     npm package page/version, and post-publish smoke result in the PR
     handoff; never paste tokens/OTPs.
- Gate codes used by `release-docs` check: `CHANGELOG_WHY_MISSING`,
  `CHANGELOG_WHAT_MISSING`, `RELEASE_NOTES_SECTION_MISSING`,
  `RELEASE_NOTES_SANITIZATION_FAILED`, `RELEASE_PROCESS_SECTION_MISSING`,
  `C9_EVIDENCE_PENDING` (`--final` only).

**Consequences.** The release sequence is reproducible and auditable. Only
the owner and `bot:发版运维官` execute outward-facing steps; the worker's
responsibility ends at a green gate and handoff.

## ADR-W4-014 — Wave 3.6 scope boundary: `INB-001`, `INB-002`, `INB-003` deferred by default

**Context.** Wave 3.6 lists three inbound-delivery medium-risk capabilities:
`INB-001` Message Recall, `INB-002` Message Append, and `INB-003` Priority
Interrupt / Steer. None exists in the `v0.9.2` baseline; adding them would
change inbox semantics and is a feature wave, not release engineering.
Wave 4's goal is to publish the existing `v0.9.2` runtime as `v1.0.0` with
a release gate.

**Decision.**

- Default disposition: defer `INB-001`, `INB-002`, `INB-003` to after
  `v1.0.0`. Target `v1.0.1` for low-risk small additions if the owner
  prioritizes them, otherwise `v1.1.0` as the next minor; this capsule does
  not commit a schedule beyond "post-v1.0.0".
- No v1.0.0 requirement, acceptance criterion, task, or artifact may depend
  on Wave 3.6. v1.0.0 behavior equals v0.9.2 behavior except version strings
  and documentation. C9 checkpoint 4 uses only existing `agent-lark-ui inbox
  pull|ack` and existing MCP inbox tools.
- **Gate 1 Decision Checkpoint (owner):** confirm deferral (Recommended) or
  direct pull-in before `v1.0.0`. If the owner chooses pull-in, this capsule
  is invalidated: a new Wave 3.6 capsule (or a revision adding explicit
  requirements/AC/tasks/ADR for INB-001..003) must be Gate-1-approved and
  `04-contract.md` re-pinned before implementation; Wave 4's version bump
  would then wait on Wave 3.6.
- Documentation must not claim Wave 3.6 capabilities exist. `README.md`,
  `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, and
  `docs/AGENT-ONBOARDING.md` must not mention `INB-001`, `INB-002`,
  `INB-003`, Message Recall, Message Append, or Priority Interrupt as
  shipped features. `docs/release-process.md` records the deferral in a
  scope-boundary note (without task IDs in README).

**Consequences.** Gate 1 approval is unambiguous only with this checkpoint
answered. Deferral keeps `v1.0.0` release risk focused on packaging,
version, docs, and verification; pulling Wave 3.6 in requires a separate
contract and delays v1.0.0.
