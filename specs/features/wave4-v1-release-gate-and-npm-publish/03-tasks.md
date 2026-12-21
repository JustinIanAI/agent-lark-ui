# 03 — Implementation Tasks (W4-T1 … W4-T12)

> **Status: planned (not executed in Phase 0).** This PR ships documentation
> only. Tasks below execute only after Gate 1 approval of `04-contract.md`
> (including the Wave 3.6 deferral Decision Checkpoint), in the order given,
> inside the closed Allowed Write Scope of `04-contract.md` §7. Each task
> keeps all existing gates green. Phase 1 never merges, tags, releases,
> publishes, or writes registry files; those are `bot:发版运维官` actions
> after Human Gate 2.

## Task summary and traceability

| Task | Requirement IDs | Primary files | Tests / checks (new or extended) | Depends on |
| --- | --- | --- | --- | --- |
| W4-T1 Gate foundation and shared libraries | `REQ-W4-029`, `REQ-W4-032` | `scripts/release-gate/lib/{sandbox,exec,report,host-snapshot,mcp-client,tarball}.mjs`, `scripts/release-gate/lib/{network-block,host-guard}.cjs`, `scripts/release-gate/run-gate.mjs` | new `test/release-gate-lib.test.mjs` | — |
| W4-T2 C1 tarball hygiene guard | `REQ-W4-001`–`003`, `REQ-W4-030` | `scripts/tarball-hygiene-guard.mjs`, `package.json` (`check:tarball`) | new `test/tarball-hygiene-guard.test.mjs`; `npm run check:tarball` | — |
| W4-T3 C2 version consistency + release-prep bump | `REQ-W4-004`–`007`, `REQ-W4-024`, `REQ-W4-025`, `REQ-W4-030`, `REQ-W4-031` | `scripts/version-consistency-guard.mjs`, `package.json`, `package-lock.json`, `src/mcp-server.mjs`, `CHANGELOG.md`, `docs/releases/v1.0.0.md` (skeleton), seven version-literal test files | new `test/version-consistency-guard.test.mjs`; updated existing tests; `npm run check:version` | W4-T2 (package scripts ordering) |
| W4-T4 C3 docs + onboarding guard + link guard | `REQ-W4-008`–`010` | `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `scripts/user-docs-onboarding-guard.mjs`, `scripts/docs-link-guard.mjs`, `package.json` (`check:links`), `test/user-docs-onboarding-guard.test.mjs` | new `test/docs-link-guard.test.mjs`; extended `test/user-docs-onboarding-guard.test.mjs`, `test/cli-unified.test.mjs`; `npm run check:docs-onboarding`, `npm run check:links` | W4-T3 |
| W4-T5 C4 clean `/tmp` tarball install E2E | `REQ-W4-011`, `REQ-W4-012`, `REQ-W4-029` | `scripts/release-gate/checks/c4-tarball-install.mjs`, `scripts/release-gate/run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c4 --json` | W4-T1, W4-T2, W4-T3 |
| W4-T6 C5 offline tarball smoke | `REQ-W4-013`, `REQ-W4-014`, `REQ-W4-029` | `scripts/release-gate/checks/c5-offline-smoke.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c5 --json` | W4-T1, W4-T5 |
| W4-T7 C6 CLI onboarding E2E | `REQ-W4-015`–`017`, `REQ-W4-029` | `scripts/release-gate/checks/c6-cli-onboarding.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c6 --json` | W4-T1, W4-T5 |
| W4-T8 C7 MCP stdio E2E | `REQ-W4-018`–`020`, `REQ-W4-029` | `scripts/release-gate/checks/c7-mcp-stdio.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c7 --json` | W4-T1, W4-T5 |
| W4-T9 C8 isolated Codex CLI smoke | `REQ-W4-021`, `REQ-W4-029` | `scripts/release-gate/checks/c8-codex-cli.mjs`, `run-gate.mjs` | `--codex-mode required node scripts/release-gate/run-gate.mjs --stage c8 --json`; `--codex-mode auto` absent-binary test | W4-T1, W4-T5, W4-T7 |
| W4-T10 C9 evidence check + C10 host pollution wrapper | `REQ-W4-022`, `REQ-W4-023`, `REQ-W4-032` | `scripts/release-gate/checks/{c9-evidence,c10-host-pollution}.mjs`, `run-gate.mjs` | `--stage c10`; `--stage all-offline`; `test/release-gate-lib.test.mjs` additions | W4-T1, W4-T5–T9 |
| W4-T11 Release docs, pre-flight, rollback, Gate 2 boundary | `REQ-W4-024`–`028` | `docs/release-process.md`, `docs/releases/v1.0.0.md`, `CHANGELOG.md`, `scripts/release-gate/checks/release-docs.mjs`, `run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage release-docs --json`; `npm publish --dry-run --access public` pre-flight (operator/non-publishing) | W4-T3, W4-T4, W4-T5–T10 |
| W4-T12 Full verification and evidence ledger | `REQ-W4-030`–`032` | — (verification; bug fixes only within closed scope) | dual-TZ `npm test`, all guards, `gate:release --stage all-offline`, scope/diff audit | W4-T1–T11 |

## W4-T1 — Gate foundation and shared libraries

**Requirements:** `REQ-W4-029`, `REQ-W4-032`.

**Steps:**
1. Implement `scripts/release-gate/lib/sandbox.mjs` per `02-design.md` §2.1:
   `createSandbox`, `sandboxEnv`, `assertIsolatedEnv`, cleanup.
2. Implement `exec.mjs` (`runCommand`, `which`, `redact`) per §2.2 with
   shell-free spawn, timeout kill sequence, structured results.
3. Implement `report.mjs` per §2.3 with `report_version: 1`, redaction,
   sanitized home paths, and deterministic stage/failure ordering.
4. Implement `network-block.cjs` per §2.4 and verify it can be loaded via
   `NODE_OPTIONS=--require`; include the `patch-failed` fail-closed marker.
5. Implement `host-snapshot.mjs` and `host-guard.cjs` per §2.5; ensure the
   guard source contains no forbidden leak-guard literals (it builds paths
   from `os.homedir()` and env values, never a literal home prefix).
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
- `sandboxEnv` strips parent credentials and host paths; `assertIsolatedEnv`
  rejects a leaked host path and accepts a clean sandbox env.
- `runCommand` captures exit/stdout/stderr, handles timeout kill, rejects
  shell metacharacters by never using a shell.
- `redact` replaces sentinels and home prefix.
- `network-block.cjs` self-test: in a child with `GATE_NETWORK_LOG`, `fetch`
  and `http.get` fail with `GATE_NETWORK_BLOCKED` and log entries; without
  the env var, loading the preload is inert.
- `host-guard.cjs`: in a child with a temp protected root, `fs.readFileSync`
  / `fs.promises.stat` / `fs.writeFileSync` on paths inside the root throw
  `GATE_HOST_ACCESS_BLOCKED` and log; paths outside succeed.
- `takeSnapshot`/`diffSnapshots`: missing root, file add/modify/delete,
  metadata change, symlink not followed, truncation behavior (fixture),
  digest determinism; all in temp dirs.
- `mcp-client` against a tiny mock stdio server fixture (Node script under
  temp dir) verifies id matching, notifications, timeout, clean close.
- `report.mjs` sanitizer.

**Definition of done:** libraries exported and unit-tested offline; no
network; no host access outside temp dirs; `run-gate --help` exits 0; all
existing tests still pass.

## W4-T2 — C1 package metadata and tarball hygiene guard

**Requirements:** `REQ-W4-001`–`003`, `REQ-W4-030`.

**Steps:**
1. Add `scripts/tarball-hygiene-guard.mjs` per `02-design.md` §3 with
   `RULES`, `runGuard`, CLI `--root/--json/--help/--no-pack`, exit 0/1/2.
2. Implement all manifest, pack-manifest, and content checks. Run
   `npm pack --dry-run --json` internally when `packJson` is not supplied.
   The guard's secret patterns must be assembled from fragments (no literal
   forbidden patterns in source).
3. Add `package.json` script `"check:tarball": "node scripts/tarball-hygiene-guard.mjs"`.
   Leave `files`, `bin`, `exports`, dependencies unchanged.
4. Ensure the guard handles the current `0.9.2` workspace cleanly (it reads
   the version from `package.json`; pack check requires
   `docs/releases/v${version}.md` only when `version >= 1.0.0`? No: gate
   contract requires `docs/releases/v1.0.0.md` when version is `1.0.0`;
   before W4-T3 the guard on `0.9.2` requires `docs/releases/v0.9.2.md`,
   which exists. Rule is generic: `docs/releases/v${version}.md` must be
   packed).

**Tests:** `test/tarball-hygiene-guard.test.mjs` per `02-design.md` §3.3,
including fixture injection (`packJson`) so unit tests never call npm;
positive and negative cases for every rule code; `--json` output shape;
exit code 2 for bad flags. Run `npm run check:tarball` in repo and record
output in Phase 1 evidence.

**Definition of done:** guard passes on the repo at both `0.9.2` (after T2)
and `1.0.0` (after T3); negative fixtures fail closed with the documented
codes; `check:leaks` passes.

## W4-T3 — C2 version consistency guard and release-prep bump to `1.0.0`

**Requirements:** `REQ-W4-004`–`007`, `REQ-W4-024`, `REQ-W4-025`,
`REQ-W4-030`, `REQ-W4-031`.

**Steps:**
1. Add `scripts/version-consistency-guard.mjs` per `02-design.md` §4.1 with
   `RULES`, `runGuard`, CLI `--root/--json/--help/--skip-runtime`,
   `--expected-version`; static checks and runtime spawns; temp dirs under
   `os.tmpdir()` cleaned in `finally`.
2. Add `package.json` script `"check:version": "node scripts/version-consistency-guard.mjs"`.
3. Apply the release-prep change matrix in `02-design.md` §4.2:
   - bump `package.json#version` to `1.0.0` and `package-lock.json` root
     `version` and `packages[""].version` to `1.0.0` (do not rewrite
     dependency entries);
   - set `MCP_SERVER_VERSION = '1.0.0'` in `src/mcp-server.mjs` line 140;
   - update the seven test files' version literals (`test/cli-unified.test.mjs`,
     `test/mcp-inbound-inbox.test.mjs`, `test/cli-config-precedence.test.mjs`,
     `test/cli-setup.test.mjs`, `test/cli-onboarding.test.mjs`,
     `test/security-external-template.test.mjs`,
     `test/user-docs-onboarding-guard.test.mjs` — fixture details in W4-T4);
   - update `test/cli-unified.test.mjs` `PKG.scripts` exact set to 11
     scripts and README/QUICKSTART/INTEGRATIONS/AGENT-ONBOARDING tarball
     URL assertions to `v1.0.0`/registry lines matching W4-T4's docs.
     (Coordinate W4-T3 and W4-T4 test/doc updates so the suite is green
     after both; a single implementation PR lands them in order.)
4. Add `CHANGELOG.md` `## [1.0.0] - <date>` Why → What section directly
   under `## Unreleased` per `02-design.md` §13.1; do not edit historical
   sections.
5. Create `docs/releases/v1.0.0.md` with the required headings skeleton
   (`02-design.md` §13.2) and placeholder rows for C1–C10 (filled in
   W4-T11; C9 remains pending until owner sign-off).

**Tests:** `test/version-consistency-guard.test.mjs` with temp roots for:
valid package/lock/MCP/CHANGELOG/release-notes/docs; mismatches for each
static code; runtime checks using fake bin scripts and a fake MCP server
fixture (or the real repo bins via `runRuntime: true` against a temp copy?
Unit tests should inject `spawn` to simulate outputs, plus one repo
smoke run). Verify `npm run check:version` passes on the real repo and
fails when a temp copy has `package.json` `1.0.0` but MCP `0.9.2`.
Update `test/security-external-template.test.mjs` to assert consistent
`1.0.0` or derive from `pkg.version`.
Run `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test`.

**Definition of done:** version consistency guard green; all 7 bins and
MCP initialize report `1.0.0`; CHANGELOG/release notes exist; historical
files unchanged (`git diff` shows zero edits to `docs/releases/v0.6.0.md`–
`v0.9.2.md`, CHANGELOG older sections); full tests green in both TZs.

## W4-T4 — C3 user docs transition, onboarding guard update, docs link guard

**Requirements:** `REQ-W4-008`–`010`.

**Steps:**
1. Update `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
   `docs/AGENT-ONBOARDING.md` per `02-design.md` §5.1: registry-first
   install commands, `v1.0.0` tarball fallback, limitations heading
   `## Current limitations (v1.0.0)`, remove unpublished wording, preserve
   all still-true limitations and required tokens, zero Wave 3.6 claims.
2. Update `scripts/user-docs-onboarding-guard.mjs` per §5.2: version-derived
   headings/tokens/allowlist, forbidden unpublished phrase
   (`R2_UNPUBLISHED_CLAIM`), registry install pattern, generic
   `v${version}` tarball base; keep zero external imports and CLI behavior;
   rule IDs stable (22 rules).
3. Add `scripts/docs-link-guard.mjs` per §5.4 and `package.json` script
   `"check:links": "node scripts/docs-link-guard.mjs"`.
4. Update `test/user-docs-onboarding-guard.test.mjs` fixtures and add the
   new negative cases (`R2_UNPUBLISHED_CLAIM`, stale version, missing
   registry line, old tarball URL, limitations heading mismatch).
5. Update `test/cli-unified.test.mjs` docs assertions to match final docs
   (registry install lines/tarball `v1.0.0`, limitations tokens as required).

**Tests:** new `test/docs-link-guard.test.mjs` per §5.4; extended
`test/user-docs-onboarding-guard.test.mjs`; `npm run check:docs-onboarding`
and `npm run check:links` green; `test/cli-unified.test.mjs` green;
`test/skill-drift.test.mjs` unchanged and green; `check:leaks` green.

**Definition of done:** all 4 user docs describe the published `v1.0.0`
state accurately; onboarding guard enforces it; zero broken links; zero
internal vocabulary leaks in README; all tests green.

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
- pack emits exactly one `agent-lark-ui-1.0.0.tgz`;
- install succeeds into sandbox (runtime dependency resolved);
- all 7 bins (7 shims + 7 targets) print `1.0.0`; `--help` exit 0;
- installed tree excludes `test/`, `specs/`, `scripts/`, repo lockfile;
- `npm ls --omit=dev --json` exit 0;
- sandbox removed (unless `--keep`); host snapshot unchanged.

**Definition of done:** C4 stage PASS in report; failures across each C4
code reproducible via fixture (uninstallable dep / wrong version / missing
shim) in unit or manual checks; no host writes.

## W4-T6 — C5 offline tarball smoke

**Requirements:** `REQ-W4-013`, `REQ-W4-014`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c5-offline-smoke.mjs` per
   `02-design.md` §7, including generated `store-harness.mjs`,
   sentinel env file, network-block self-test, and all table rows.
2. Wire `--stage c5` and `all-offline` (reuse C4 package dir).
3. Ensure assertions match the actual installed CLI output shapes; use
   baseline examples (`examples/pr-review-request.json`,
   `examples/release-approval-request.json`,
   `examples/table-native-metrics.json`); do not invent new flags.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c5 --json`
PASS; network log empty; sentinel absent; validation returns structured
`ok:false`; store readback works; blocking a command's local path fails
with structured C5 code.

**Definition of done:** C5 PASS; zero network attempts; zero credentials
in output.

## W4-T7 — C6 CLI onboarding E2E

**Requirements:** `REQ-W4-015`–`017`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c6-cli-onboarding.mjs` per
   `02-design.md` §8 with the checks table, sentinel values, and exact
   mode/idempotency assertions.
2. Wire `--stage c6` and `all-offline`.
3. Verify default client targets under isolated `HOME`/`CODEX_HOME`/
   `XDG_CONFIG_HOME` and skill copies byte-equal to installed package
   `skills/agent-lark-ui/**`.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c6 --json`
PASS; doctor output contains exact 9 checks and no sentinel; init files
mode `0600`/parent `0700`; `ENV_FILE_EXISTS`; setup second run
`already_configured` with unchanged bytes/mtime; dry-run writes nothing.

**Definition of done:** C6 PASS; no host path touched; sandbox cleanup.

## W4-T8 — C7 MCP stdio E2E

**Requirements:** `REQ-W4-018`–`020`, `REQ-W4-029`.

**Steps:**
1. Implement `scripts/release-gate/checks/c7-mcp-stdio.mjs` per
   `02-design.md` §9 using `mcp-client.mjs`; implement Session A and
   Session B and all schema assertions.
2. Implementation must inspect the actual `examples/pr-review-request.json`
   and MCP `send_decision_card` input/request schema at implementation time
   and call with the correct `input`/`request` key; never alter the example
   or schema.
3. Seed stores/inboxes via a generated harness importing installed package
   `src/index.mjs` exports (`HitlRequestStore`, `normalizeDecisionRequest`,
   `createInboundInbox`, etc. — only exports verified in `00-context.md` §2).
4. Wire `--stage c7` and `all-offline`.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c7 --json`
PASS: `initialize` version `1.0.0`; 14 tools exact; dry-run card preview;
validation error; metrics keys; wait NOT_FOUND/TIMEOUT; inbox
`INBOX_NOT_CONFIGURED`, peek/claim/ack zero-loss; network log empty;
sentinel absent.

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
   `required` fail `C8_CODEX_MISSING`.

**Tests / verification:** on a machine with `codex`:
`--codex-mode required node scripts/release-gate/run-gate.mjs --stage c8 --json`
PASS; on absent-binary path fixture (e.g. `PATH` without codex) with
`--codex-mode auto` → SKIP; with `--codex-mode required` → FAIL. Host
`~/.codex` snapshot unchanged.

**Definition of done:** C8 PASS (or documented deterministic skip in auto);
isolated config readback confirmed; host untouched.

## W4-T10 — C9 evidence check and C10 host pollution wrapper

**Requirements:** `REQ-W4-022`, `REQ-W4-023`, `REQ-W4-032`.

**Steps:**
1. Implement `scripts/release-gate/checks/c9-evidence.mjs` per
   `02-design.md` §11, including block markers, validation, sanitization,
   `--final`, `--expect-tarball-sha256`, `--expect-source-commit`.
2. Implement `scripts/release-gate/checks/c10-host-pollution.mjs` and wire
   the pre/post snapshot, host-guard log checks, worktree cleanliness, and
   sandbox cleanup in `run-gate.mjs` per `02-design.md` §12.
3. Add the `c10_host_guard_selftest` and ensure `all-offline` wraps
   C1–C8 with one snapshot pair.
4. Ensure `--stage c10` standalone passes and `--stage all-offline` reports
   host pollution summary + C10 stage.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage c10 --json`
PASS; `--stage all-offline` PASS with `host_pollution.before_digest ===
after_digest`, `blocked_accesses: 0`, `mutated_roots: []`; fixture tests
for `diffSnapshots` mutation detection and `c9` PENDING/invalid/PASS
evidence.

**Definition of done:** C10 wrapper works across C1–C8; zero host
mutations/blocked accesses; C9 evidence checker enforces sanitization and
exact tarball SHA.

## W4-T11 — Release artifacts, publish pre-flight, rollback, Gate 2 boundary

**Requirements:** `REQ-W4-024`–`028`.

**Steps:**
1. Create `docs/release-process.md` per `02-design.md` §13.3 and
   `ADR-W4-013`: stage documentation, exact-HEAD sequence, npm publish
   pre-flight checklist, post-publish verification, rollback/deprecation
   protocol, Human Gate 2 approval record template, Wave 3.6 deferral scope
   note.
2. Complete `docs/releases/v1.0.0.md` per §13.2 with real automated
   evidence from W4-T12 (C1–C8, C10, dual-TZ results, tarball manifest,
   upgrade notes from `v0.9.2`, release summary); C9 block present with
   `PENDING` markers until owner sign-off.
3. Finalize `CHANGELOG.md` `[1.0.0]` Why → What per §13.1; detailed logs
   remain only in `docs/releases/v1.0.0.md`.
4. Implement `scripts/release-gate/checks/release-docs.mjs`: validates
   CHANGELOG Why→What tokens, release notes required headings + C1–C10
   matrix rows, dual-TZ section, tarball manifest section, upgrade notes,
   release-process required headings, no Wave 3.6 shipped claims in user
   docs, no secrets/internal paths in release artifacts. Wire
   `--stage release-docs`.
5. Run the non-publishing pre-flight `npm publish --dry-run --access public`
   from a clean checkout of the release HEAD and compare output/manifest
   with the approved tarball manifest (documented in evidence; no publish).
6. Ensure `docs/release-process.md` and `docs/releases/v1.0.0.md` have zero
   broken links and pass leak guard; update any internal links in user docs
   if added.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage release-docs --json`
PASS; `npm run check:docs-onboarding`, `check:links`, `check:leaks` PASS;
`npm publish --dry-run --access public` output matches approved manifest
(captured in Phase 1 evidence handoff, not committed as raw output if it
contains machine paths; sanitized summary in release notes).

**Definition of done:** release artifacts complete and gate-validated;
C9 remains the only manual pending item; Gate 2 boundary documented.

## W4-T12 — Full verification, evidence ledger, and scope audit

**Requirements:** `REQ-W4-030`–`032`.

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
   - `node scripts/release-gate/run-gate.mjs --stage all --json` (C9
     `MANUAL_PENDING` expected until owner sign-off; capture the exact
     status)
2. Capture actual counts/durations, tarball metadata (filename, entries,
   packed/unpacked sizes, sha256/shasum/integrity), and gate report summary
   into `docs/releases/v1.0.0.md` sections (sanitized; no machine paths).
3. Re-run the gates after the release notes update so the final Phase 1
   HEAD has green evidence (docs-only delta changed the tarball; tarball
   manifest values in release notes must match the final HEAD tarball).
   Note: the docs/releases/v1.0.0.md file is inside the tarball, so after
   editing release notes with tarball size/sha, the tarball hash changes
   again. Resolve this self-reference deterministically: the Tarball
   manifest section records the tarball metadata produced from the final
   evidence HEAD; if recording its hash inside the packed release notes
   changes the tarball, the release notes record the tarball metadata
   without claiming the tarball contains its own final hash, or record the
   hash in the Gate 2 handoff/PR comment. **Contract rule:** the tarball
   manifest section in `docs/releases/v1.0.0.md` records filename,
   entry count, packed/unpacked sizes, and the tarball SHA-256 computed at
   the final gate run reported in the Gate 2 record; because the release
   notes are packed, the gate's `all-offline` report (`report.tarball`
   field) is the authoritative hash and is attached to the PR/Gate 2
   record, while the release notes list filename/sizes/entry count and
   integrity from the gate report of the same HEAD. The C9 sign-off block
   pins the exact C9 tarball SHA-256; the Gate 2 record pins the publish
   tarball SHA-256. Re-running `all-offline` after any final docs edit is
   mandatory.
4. Verify scope:
   - `git diff --stat origin/main...HEAD` shows only files in the closed
     allowed write scope (`04-contract.md` §7).
   - Zero changes to `src/` other than `src/mcp-server.mjs` line 140; zero
     changes to `bin/`, `skills/`, `examples/`, `.env.example`.
   - Zero forbidden vocabulary from `check:leaks`; zero host paths in
     committed evidence.
5. Do not merge; report HEAD SHA, PR URL/number, verification outputs, and
   gate report link to the coordinator for review and Gate 2.

**Tests / verification:** all commands above pass or report the expected
C9 `MANUAL_PENDING` before owner sign-off; exact counts recorded in
`docs/releases/v1.0.0.md` and the handoff.

**Definition of done:** Phase 1 PR is green, scoped, and ready for owner
C9 sign-off and Gate 2.

## Definition of done (Phase 1 overall)

- C1–C10 acceptance criteria `AC-01`–`AC-35` in `04-contract.md` §5 are
  satisfied or explicitly `MANUAL_PENDING` only for C9 until owner sign-off.
- All new guards and gate libraries have unit tests; `npm test` passes in
  both `TZ=UTC` and `TZ=Asia/Shanghai`.
- `check:leaks`, `check:docs-onboarding`, `check:tarball`, `check:version`,
  `check:links` pass.
- `gate:release --stage all-offline` passes with zero host pollution and
  zero network attempts in C5/C7.
- `docs/releases/v1.0.0.md` and `docs/release-process.md` contain all
  required sections; `CHANGELOG.md` is Why → What.
- Wave 3.6 remains deferred and is not claimed anywhere as shipped.
- No merge, tag, release, live service change, publish, or registry write
  occurred in the worker.
