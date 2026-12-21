# 03 — Implementation Tasks (Slice A, TDD)

Feature: `onboarding-docs-and-packaging`. Phase 0 defines the tasks; Phase 1
(Slice A) executes them only after Gate 1 approval. Every task follows
test-first: write the failing check, implement the minimum to pass, re-run
the relevant gate.

Hard rules for every task:
- Only the ten paths in `04-contract.md` §5 may change. `04-contract.md`
  stays byte-identical; `05-evidence.md` may receive evidence updates.
- Never edit `src/`, `bin/`, `package-lock.json`, `SKILL.md`,
  `docs/protocol.md`, `docs/card-previews.md`, `CHANGELOG.md`, `.env.example`
  or `specs/archive/`.
- `package.json#version` stays `0.9.1`; `dependencies`, `bin`, `exports`
  unchanged.
- Never write a forbidden repository marker, a personal home-directory path,
  a real secret, or out-of-scope business-model vocabulary into any file.
- Commit after each logical task with a conventional commit message; do not
  amend the capsule commitments away.

---

## S1-T1 — Guard skeleton, CLI contract, and fixture harness

- **Covers**: REQ-ODP-008 (guard infrastructure) → AC-10, AC-16.
- **Files**: `scripts/user-docs-onboarding-guard.mjs`,
  `test/user-docs-onboarding-guard.test.mjs`.
- **Test-first**:
  1. In `test/user-docs-onboarding-guard.test.mjs`, write `makeValidRoot()`
     building a temporary fixture tree with a valid `package.json`, the four
     docs carrying the exact token sets from `02-design.md` §8.4, and the two
     permission JSONs.
  2. Add tests for: `--help` exit 0; unknown arg exit 2; `--root` honored;
     `--json` output matches `{ ok, root, findings, summary }` and is
     deterministic across two runs; valid fixture root exits 0 with
     `ok: true` and `findings: []`.
- **Implement**:
  - Parse `--root`, `--json`, `--help`; reject unknown flags with exit 2.
  - Resolve default root from `import.meta.url` (`..` from `scripts/`).
  - `runGuard({ root })` returns sorted/deduped findings from rule functions
    R1–R7; `RULES` exported; entrypoint only runs when invoked directly.
  - No dependencies beyond `node:fs`, `node:path`, `node:url`,
    `node:process`; never writes files; never reads outside `root`.
- **Verify**: `node --test test/user-docs-onboarding-guard.test.mjs`
  (skeleton tests pass; rule tests arrive in S1-T2..S1-T5).

---

## S1-T2 — Rule R1: required files and permission schema

- **Covers**: REQ-ODP-008 → AC-11.
- **Files**: guard + test.
- **Test-first**:
  - Valid root: `R1` clean.
  - Delete each of the six required artifacts in turn → `R1_FILE_MISSING`.
  - Corrupt each permission JSON → `R1_JSON_INVALID`.
  - Schema mutations: extra root key; missing `scopes`; missing `tenant` or
    `user`; non-array; non-string entry; duplicate entry; scope not matching
    `^im:[a-z0-9_.:]+$`; non-empty `user` → `R1_SCHEMA`.
  - Wrong scope sets: minimal with two scopes; full missing one; reversed
    order → `R1_SCOPE_SET`.
- **Implement**: `readRequiredFile`, JSON parse guard, exact schema check
  and deep-equal against the locked minimal/full arrays from `02-design.md`
  §4.1. Missing/empty files produce exactly one `R1_FILE_MISSING` per path
  and skip dependent checks for that file.
- **Verify**: rule tests green; valid root still exit 0.

---

## S1-T3 — Rule R2: terminology, required tokens/sections, honest limitations

- **Covers**: REQ-ODP-008 → AC-12.
- **Files**: guard + test.
- **Test-first**, each from a fresh valid root:
  - Remove each of the 10 terminology terms → `R2_TERM_MISSING`.
  - Remove one capability token (`Card 2.0`, `Compositional UI Runtime`,
    `Durable Inbound Delivery`, `MCP`, `CLI`), one template name, one bin
    name, one README doc link → `R2_TOKEN_MISSING`.
  - Remove each of the nine QUICKSTART headings → `R2_TOKEN_MISSING`; swap
    two locked headings → exact set `[R2_HEADING_ORDER]`.
  - Remove a QUICKSTART scope ID, permission filename, `chmod 600`,
    `ALLOWED_USER_IDS`, `AGENT_LARK_INBOUND_INBOX_DIR` → `R2_TOKEN_MISSING`.
  - Remove each INTEGRATIONS token from `02-design.md` §6.2 →
    `R2_TOKEN_MISSING`.
  - Remove each AGENT-ONBOARDING token/phrase from `02-design.md` §7.2
    (including the current tag tarball URL) → `R2_TOKEN_MISSING`.
  - README preservation invariants (§2.2.1 of `02-design.md`): remove
    `## Configuration`, remove the exact `AGENT_LARK_DEFAULT_TITLE` table
    row, or remove `通知` from that section → exact set
    `[R2_CONFIG_TABLE]`; insert `NUL/C0/C1` → exact set
    `[R2_FORBIDDEN_TOKEN]`; remove `NUL/C0/DEL` or each of the 20
    external-template tokens → `R2_TOKEN_MISSING`.
  - Remove the `## Current limitations (v0.9.1)` heading from README or
    QUICKSTART → `R2_LIMITATIONS_MISSING`; remove each of the 9 limitation
    tokens from that section → `R2_LIMITATIONS_MISSING`; moving a token
    outside the section (e.g. into an earlier section) also fails.
- **Implement**:
  - `extractSection(content, '## Current limitations (v0.9.1)')` returning
    the body up to the next `## ` heading or EOF; a similar helper for the
    `## Configuration` section (heading line through the next `## ` heading
    or EOF).
  - Per-file token tables as constants matching `02-design.md` §8.4.
  - Case-insensitive phrase checks for `never echo`, `explicit
    confirmation`, `not yet published on the npm registry`.
  - `R2_HEADING_ORDER`: first-occurrence indices of the nine QUICKSTART
    headings must be strictly increasing.
  - `R2_CONFIG_TABLE` / `R2_FORBIDDEN_TOKEN` for the README preservation
    invariants.
- **Verify**: rule tests green; valid root exit 0.

---

## S1-T4 — Rules R3 and R4: broken commands, paths, secrets

- **Covers**: REQ-ODP-008 → AC-13, AC-14.
- **Files**: guard + test.
- **Test-first**:
  - R3: inject `node bin/agent-lark-send.mjs` into each of the four docs →
    `R3_NODE_BIN`.
  - R3: inject bare `cp .env.example .env` → `R3_CP_ENV`; a long-form copy
    from the installed package path passes.
  - R3: inject `--request examples/single-choice-request.json` or
    `--table examples/table-native-metrics.json` into a user doc → exact set
    `[R3_SAMPLE_PATH]`; stdin form (`--request -`, `--table -`) and
    `$(npm root -g)/agent-lark-ui/examples/...` pass.
  - R3: inject `npm install -g agent-lark-ui` with no `v1.0.0` on that line
    → `R3_REGISTRY_INSTALL`; a line `npm install -g agent-lark-ui  # planned
    for v1.0.0` passes.
  - R3: remove the current tag tarball URL from README or QUICKSTART →
    `R3_TARBALL_URL`; a stale tarball URL is caught by R6.
  - R3: remove `AGENT_ENV_FILE` from README; remove `--env-file` from README;
    remove `AGENT_ENV_FILE` from QUICKSTART; remove `--env-file` from
    QUICKSTART → each yields `R3_ENV_FLAG`.
  - R4: inject each of the six non-path forbidden markers (assembled in the
    test from fragments) into a doc and into a permission JSON → exact set
    `[R4_FORBIDDEN]`; assert the finding message does not contain the
    matched text.
  - R4: inject the personal home-directory prefix (assembled) → exact set
    `[R4_HOME_PATH]`, and assert `R4_FORBIDDEN` is absent (disjoint rules,
    no double report).
  - R4: inject `Bearer ` + 24-char token, a 32-char `cli_`-like id, an
    `oc_`/`ou_`/`om_` hex id, and `FEISHU_APP_SECRET=<24-char>` →
    `R4_SECRET`. Placeholders (`cli_xxxxxxxxxxxxxxxx`,
    `your_app_secret_here`, `oc_example_chat_001`,
    `/absolute/path/to/agent-lark-ui.env`) pass.
  - Static hygiene: assert the guard source and the test source contain none
    of the forbidden markers or the personal home-directory prefix
    (assembled patterns).
- **Implement**:
  - Fragment-assembled regex table in the guard (mirrors
    `scripts/check-leaks.mjs:6-16`: six non-path markers → `R4_FORBIDDEN`,
    home-directory prefix → `R4_HOME_PATH` only), secret-like regexes,
    line-based R3 checks, and the tarball URL derived from
    `package.json#version`.
  - All messages are static strings that never interpolate the matched
    value.
- **Verify**: rule tests green; `npm run check:leaks` still 0 findings.

---

## S1-T5 — Rules R5, R6, R7: packaging, version drift, npm script

- **Covers**: REQ-ODP-008 → AC-15.
- **Files**: guard + test.
- **Test-first**:
  - R5: remove `.env.example` from `files` → `R5_PACKAGING`; add `specs` or
    `specs/features/x` → `R5_PACKAGING`; set `version` to `"next"` →
    `R5_PACKAGING`; unreadable/invalid `package.json` → exact set
    `[R5_PACKAGING]` with dependent `R3_TARBALL_URL`, `R6_VERSION_DRIFT`,
    `R7_NPM_SCRIPT` checks skipped.
  - R6: inject `v0.8.0` into each doc → `R6_VERSION_DRIFT`; `v0.9.1` and
    `v1.0.0` pass; changing fixture `package.json#version` to `0.9.2`
    without updating the tarball URL yields `R3_TARBALL_URL` and a `v0.8.0`
    token yields `R6_VERSION_DRIFT`, while updating docs to `v0.9.2` passes
    (version-agnostic behavior).
  - R7: remove `check:docs-onboarding` or set a wrong value →
    `R7_NPM_SCRIPT`.
- **Implement**: semver regex `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`;
  `files` array checks; `v\d+\.\d+\.\d+` token scan with allowed set
  `{v<version>, v1.0.0}`; exact script equality.
- **Verify**: all rule tests green; full guard unit suite green.

---

## S1-T6 — `package.json`: package `.env.example` and wire the guard

- **Covers**: REQ-ODP-004, REQ-ODP-008, REQ-ODP-010 → AC-06, AC-17, AC-20.
- **Files**: `package.json` only (two additions).
- **Test-first**: add a test asserting `package.json#files` includes
  `.env.example`, contains no `specs` entry, and
  `scripts["check:docs-onboarding"] === "node scripts/user-docs-onboarding-guard.mjs"`
  and `version === "0.9.1"`.
- **Implement**: apply the exact two-line diff in `02-design.md` §5.
- **Verify**:
  - `node -e "const p=require('./package.json'); console.log(p.files.includes('.env.example'), p.scripts['check:docs-onboarding'], p.version)"`
    → `true node scripts/user-docs-onboarding-guard.mjs 0.9.1`.
  - `npm pack --dry-run --json` lists `.env.example` and zero `specs/`
    entries.
  - `git diff -- package.json` shows only those two hunks.

---

## S1-T7 — Permission JSON templates

- **Covers**: REQ-ODP-003 → AC-04.
- **Files**: `docs/permissions/feishu-minimal-send.json`,
  `docs/permissions/feishu-full-bridge.json`.
- **Test-first**: R1 tests in S1-T2 already assert both files' exact parsed
  content; create the files and run those tests.
- **Implement**: write the exact JSON from `02-design.md` §4.1 (2-space
  indent, LF, trailing newline).
- **Verify**:
  - `node -e "for (const f of ['docs/permissions/feishu-minimal-send.json','docs/permissions/feishu-full-bridge.json']) { const j=JSON.parse(require('fs').readFileSync(f,'utf8')); console.log(f, JSON.stringify(j)); }"`
  - R1 scopes tests green.
  - `npm run check:leaks` clean.

---

## S1-T8 — `README.md` rewrite

- **Covers**: REQ-ODP-001, REQ-ODP-007 → AC-01, AC-02, AC-09, AC-23.
- **Files**: `README.md`.
- **Test-first**: R2/R3/R4/R6 tests from S1-T3..T5 are already in place;
  run `node scripts/user-docs-onboarding-guard.mjs --json` before editing to
  confirm the expected README findings (missing terminology, broken
  commands), and after editing to confirm zero README findings.
- **Implement**: rewrite per `02-design.md` §2:
  - Lead with the five-layer terminology table (EN + ZH, grounded).
  - Capability list with all eight templates and six bins.
  - Honest install section (tag tarball `v0.9.1`, `npx --package`, global
    tarball install, clone, `v1.0.0` registry note).
  - `AGENT_ENV_FILE` / `--env-file` contract; cwd `.env` not read; copy from
    shipped `.env.example` + `chmod 600`.
  - Documentation map linking all four targets.
  - CLI reference, MCP tool list, repository layout, development
    (`npm test`, `npm run check:leaks`, `npm run check:docs-onboarding`,
    `npm run send`, `npm run start`), license.
  - External templates (declarative JSON v1) security section and
    `## Configuration` section preserving the existing out-of-scope test
    invariants (§2.2.1): exact `AGENT_LARK_DEFAULT_TITLE` table row with
    `通知` in the configuration section, `NUL/C0/DEL` present, `NUL/C0/C1`
    absent, and all 20 external-template tokens present.
  - `## Current limitations (v0.9.1)` with all nine tokens.
  - Zero `node bin/`; zero bare `cp .env.example .env`; zero clone-relative
    `--request examples/` / `--table examples/` commands.
- **Verify**: guard README findings = 0; `npm run check:leaks` clean; manual
  read of rendered Markdown; `node --test test/reply-card-consistency.test.mjs test/security-external-template.test.mjs`
  passes unchanged (V12).

---

## S1-T9 — `docs/QUICKSTART.md`

- **Covers**: REQ-ODP-002, REQ-ODP-003, REQ-ODP-007 → AC-03, AC-05, AC-09.
- **Files**: `docs/QUICKSTART.md` (new).
- **Test-first**: guard R2/R3/R4/R6 tests for QUICKSTART are in place; run
  the guard to see missing-file finding before writing.
- **Implement**: per `02-design.md` §3 and §4.2:
  - Exact nine locked headings in the locked order.
  - Prerequisites; install/upgrade/uninstall with tarball URL and `v1.0.0`
    registry note; Feishu app + permissions walkthrough with both JSON
    references and the template selection note (minimal covers message APIs
    only; image upload with `agent-lark-image` / `agent-lark-table --image`
    needs `im:resource`); full scope table with official requirement
    wording, `src/` call-site citations, and discrepancy footnote; `.env`
    creation with `chmod 600` and `AGENT_ENV_FILE`; offline `--dry-run`
    verification with self-contained stdin-heredoc commands
    (`--request -`, `--table -`) or global-install
    `$(npm root -g)/agent-lark-ui/examples/...` paths (never clone-relative
    `examples/...`); first live Card 2.0 send with `--chat-id` using the same
    self-contained request; bridge quickstart (incl.
    `AGENT_LARK_INBOUND_INBOX_DIR` and `AGENT_WEBHOOK_URL`); identical
    limitations section; troubleshooting.
- **Verify**: guard QUICKSTART findings = 0 (incl. `R2_HEADING_ORDER`,
  `R3_SAMPLE_PATH`); `npm run check:leaks` clean; every runnable command
  checked from a non-repo cwd.

---

## S1-T10 — `docs/INTEGRATIONS.md`

- **Covers**: REQ-ODP-005 → AC-07.
- **Files**: `docs/INTEGRATIONS.md` (new).
- **Implement**: per `02-design.md` §6 — Codex CLI (`codex mcp add` + TOML),
  Claude Code (`claude mcp add` + `.mcp.json`), Cursor/generic
  (`mcpServers`, `~/.cursor/mcp.json`), skill install (`SKILL.md`),
  persistent bridge (`agent-lark-bridge`, `systemd --user` example, neutral
  wording), troubleshooting. All paths placeholders; `AGENT_ENV_FILE` in
  every client config.
- **Verify**: guard INTEGRATIONS findings = 0; `npm run check:leaks` clean
  (no forbidden daemon literal).

---

## S1-T11 — `docs/AGENT-ONBOARDING.md`

- **Covers**: REQ-ODP-006 → AC-08.
- **Files**: `docs/AGENT-ONBOARDING.md` (new).
- **Implement**: per `02-design.md` §7 — `## For Human` and `## For Agent`
  copy-pasteable prompts, safety rules, expected outputs. Only three
  requested values; never echo; `--dry-run` / `dry_run` first; explicit
  confirmation before live send; `--chat-id`; `chmod 600`; `v1.0.0` /
  registry note; `FEISHU_DOMAIN` limitation.
- **Verify**: guard AGENT-ONBOARDING findings = 0; `npm run check:leaks`
  clean.

---

## S1-T12 — Real-tree guard integration tests, release gate, evidence

- **Covers**: REQ-ODP-008, REQ-ODP-009, REQ-ODP-010, REQ-ODP-011 → AC-16,
  AC-17, AC-18, AC-19, AC-20, AC-21, AC-22.
- **Files**: `test/user-docs-onboarding-guard.test.mjs`,
  `specs/features/onboarding-docs-and-packaging/05-evidence.md`.
- **Test-first**:
  - Real-repo test spawning the guard with no `--root` → exit 0, `ok: true`.
  - Assert the guard source/test source static-hygiene test is present.
- **Verify all gates on the committed slice tree** (record outputs in
  `05-evidence.md` §8):
  1. `npm run check:docs-onboarding` → exit 0, `docs-onboarding-guard: OK`.
  2. `TZ=UTC npm test` → `1294 + N` tests, `1294 + N` pass, 0 fail, where
     `N` is the actual number of new guard tests reported by `node --test`
     (`N >= 16`; the final numbers are recorded from the actual run).
  3. `TZ=Asia/Shanghai npm test` → same pass count, 0 fail.
  4. `npm run check:leaks` → 0 findings.
  5. `npm pack --dry-run --json` → `.env.example` present, 0 `specs/`
     entries.
  6. `git diff --name-only origin/main...HEAD` → exactly the ten allowed
     files (capsule 6 + 4 new/edited docs/script/test/package.json in the
     slice; capsule files are already on the branch from Phase 0).
  7. `shasum -a 256 specs/features/onboarding-docs-and-packaging/04-contract.md`
     equals the hash recorded in `05-evidence.md` §6.
  8. `package.json#version === "0.9.1"`;
     `node -e` check of frozen keys (`dependencies`, `bin`, `exports`).
  9. Registry hash unchanged vs the Phase 0 baseline (recorded in
     `05-evidence.md`, exact value from the task brief).
  10. No writes outside the worktree; no merge.
- **Update** `05-evidence.md` §8 with real outputs and hashes (never touch
  `04-contract.md`).

---

## Traceability matrix (task → REQ → AC)

| Task | REQ-ODP | AC |
| --- | --- | --- |
| S1-T1 | 008 | AC-10, AC-16 |
| S1-T2 | 008 | AC-11 |
| S1-T3 | 008 | AC-12 |
| S1-T4 | 008 | AC-13, AC-14 |
| S1-T5 | 008 | AC-15 |
| S1-T6 | 004, 008, 010 | AC-06, AC-17, AC-20 |
| S1-T7 | 003 | AC-04 |
| S1-T8 | 001, 007 | AC-01, AC-02, AC-09, AC-23 |
| S1-T9 | 002, 003, 007 | AC-03, AC-05, AC-09 |
| S1-T10 | 005 | AC-07 |
| S1-T11 | 006 | AC-08 |
| S1-T12 | 008, 009, 010, 011 | AC-16, AC-17, AC-18, AC-19, AC-20, AC-21, AC-22 |
