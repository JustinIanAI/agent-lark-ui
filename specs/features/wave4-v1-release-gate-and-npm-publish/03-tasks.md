# 03 — Implementation Tasks (W4-T1 … W4-T12)

> **Status: planned (not executed in Phase 0).** This PR ships documentation
> only. Tasks below execute only after Gate 1 approval of `04-contract.md`
> (including the Wave 3.6 deferral Decision Checkpoint), in the order given,
> inside the closed Allowed Write Scope of `04-contract.md` §7. Each task or
> atomic boundary ends with all existing gates green; **W4-T3 and W4-T4 are
> one atomic commit boundary** — no commit applying only one of them is
> valid. Phase 1 never merges, tags, releases, publishes, or writes registry
> files; those are `bot:发版运维官` actions after Human Gate 2.

## Task summary and traceability

| Task | Requirement IDs | Primary files | Tests / checks (new or extended) | Depends on |
| --- | --- | --- | --- | --- |
| W4-T1 Gate foundation and shared libraries | `REQ-W4-029`, `REQ-W4-032` | `scripts/release-gate/lib/{sandbox,exec,report,host-snapshot,mcp-client,tarball}.mjs`, `scripts/release-gate/lib/{network-block,host-guard}.cjs`, `scripts/release-gate/run-gate.mjs` | new `test/release-gate-lib.test.mjs` | — |
| W4-T2 C1 tarball hygiene guard + package target metadata | `REQ-W4-001`–`003`, `REQ-W4-030` | `scripts/tarball-hygiene-guard.mjs`, `package.json` (`files` 10-entry negation `!docs/releases/v1.0.0.md`; add all four scripts `check:version`, `check:tarball`, `check:links`, `gate:release`), `test/cli-unified.test.mjs` metadata assertions | new `test/tarball-hygiene-guard.test.mjs`; updated `test/cli-unified.test.mjs` `PKG.files`/`PKG.scripts`; `npm run check:tarball` | — |
| W4-T3 C2 version consistency + release-prep bump (atomic with W4-T4) | `REQ-W4-004`–`007`, `REQ-W4-024`, `REQ-W4-025`, `REQ-W4-030`, `REQ-W4-031` | `scripts/version-consistency-guard.mjs`, `package.json` (`version` only), `package-lock.json`, `src/mcp-server.mjs`, `CHANGELOG.md`, `docs/releases/v1.0.0.md` (skeleton, excluded from tarball), seven version-literal test files | new `test/version-consistency-guard.test.mjs`; updated existing tests; `npm run check:version` | W4-T2 (atomic commit with W4-T4) |
| W4-T4 C3 docs + onboarding guard + link guard (atomic with W4-T3) | `REQ-W4-008`–`010` | `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, `scripts/user-docs-onboarding-guard.mjs`, `scripts/docs-link-guard.mjs`, `test/user-docs-onboarding-guard.test.mjs` | new `test/docs-link-guard.test.mjs`; extended `test/user-docs-onboarding-guard.test.mjs`, `test/cli-unified.test.mjs` docs assertions; `npm run check:docs-onboarding`, `npm run check:links` | W4-T2 (atomic commit with W4-T3) |
| W4-T5 C4 clean `/tmp` tarball install E2E | `REQ-W4-011`, `REQ-W4-012`, `REQ-W4-029` | `scripts/release-gate/checks/c4-tarball-install.mjs`, `scripts/release-gate/run-gate.mjs` | `node scripts/release-gate/run-gate.mjs --stage c4 --json` | W4-T1, W4-T2, W4-T3/T4 atomic pair |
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
   and `host-guard.cjs` per §2.5 with the full path-keyed `fs` and
   `fs/promises` API list (including `appendFile`, `chmod`, `truncate`,
   `rmdir`, `cp`, `symlink`, `realpath`, `readlink` and sync/promises
   variants), two-path argument checks, symlink-alias canonicalization via
   saved original `realpathSync`, and redacted log writes via saved original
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
  `fs.realpathSync`, `fs.readlinkSync`, and a symlink alias resolving into
  the root all throw `GATE_HOST_ACCESS_BLOCKED` and log `{api,path,ts}`;
  allowed sandbox paths succeed.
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

## W4-T2 — C1 package metadata and tarball hygiene guard

**Requirements:** `REQ-W4-001`–`003`, `REQ-W4-030`.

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
   `"gate:release": "node scripts/release-gate/run-gate.mjs"`. Leave
   `version` at `0.9.2`, `bin`, `exports`, dependencies unchanged. Script
   target files for version/link guards arrive in later atomic/guard tasks;
   `package.json` keys are present from T2.
4. Update `test/cli-unified.test.mjs` exact `PKG.files` (10 entries) and
   `PKG.scripts` (11 keys) metadata assertions in this same commit; leave
   version/docs URL assertions for the atomic W4-T3/W4-T4 commit.
5. Ensure the guard handles the current `0.9.2` workspace cleanly:
   required packed release notes are the 8 historical files
   `docs/releases/v0.6.0.md`–`v0.9.2.md`; exact `docs/releases/v1.0.0.md`
   is forbidden in the packed manifest (`PACK_EVIDENCE_INCLUDED`); the
   working-tree `docs/releases/v1.0.0.md` presence check belongs to C2;
   entry-count pin is `entryCount === files.length && files.length > 0`
   (`PACK_ENTRY_COUNT_MISMATCH`). At `0.9.2` the pack still contains
   `v0.9.2.md` and excludes `v1.0.0.md` (absent), so the guard passes both
   before and after release-prep.

**Tests:** `test/tarball-hygiene-guard.test.mjs` per `02-design.md` §3.3,
including fixture injection (`packJson`) so unit tests never call npm;
positive and negative cases for every rule code (`PACK_EVIDENCE_INCLUDED`
for packed v1.0.0 notes, missing historical release note,
`PACK_ENTRY_COUNT_MISMATCH`, wrong `files` missing negation, forbidden
prefixes/content); `--json` output shape; exit code 2 for bad flags.
`test/cli-unified.test.mjs` exact metadata tests green. Run
`npm run check:tarball` in repo and record output in Phase 1 evidence.

**Definition of done:** guard passes on the repo at both `0.9.2` (after T2)
and `1.0.0` (after atomic W4-T3/W4-T4); negative fixtures fail closed with
the documented codes; `check:leaks` passes; no commit in T2 changed docs
version assertions.

## W4-T3 — C2 version consistency guard and release-prep bump to `1.0.0` (atomic with W4-T4)

**Requirements:** `REQ-W4-004`–`007`, `REQ-W4-024`, `REQ-W4-025`,
`REQ-W4-030`, `REQ-W4-031`.

**Atomic boundary:** W4-T3 and W4-T4 land in ONE commit. Do not commit or
run gates claiming a green intermediate state that applies only W4-T3 or
only W4-T4; the version bump, all 17 test-literal updates, user docs, and
the published-era onboarding guard are verified together.

**Steps:**
1. Add `scripts/version-consistency-guard.mjs` per `02-design.md` §4.1 with
   `RULES`, `runGuard`, CLI `--root/--json/--help/--skip-runtime`,
   `--expected-version`; static checks including
   `VERSION_TEST_LITERAL_STALE` (any `0.9.2` literal in `test/*.mjs`),
   runtime spawns; temp dirs under `os.tmpdir()` cleaned in `finally`.
2. Verify `package.json` script `"check:version"` already exists from
   W4-T2 (do not add metadata here beyond `version`).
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
   negation, and placeholder rows for C1–C10 (filled in W4-T11; C9 remains
   pending until owner sign-off).

**Tests:** `test/version-consistency-guard.test.mjs` with temp roots for:
valid package/lock/MCP/CHANGELOG/release-notes/docs; mismatches for each
static code including `VERSION_TEST_LITERAL_STALE` (fixture `0.9.2`
literal fails; `0.1.0`/`2.3.4` fixture versions pass); runtime checks using
fake bin scripts and a fake MCP server fixture plus one repo smoke run.
Verify `npm run check:version` passes on the real repo and fails when a
temp copy has `package.json` `1.0.0` but MCP `0.9.2`.
Update `test/security-external-template.test.mjs` to assert consistent
`1.0.0` or derive from `pkg.version`.
Run `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` after both W4-T3 and
W4-T4 edits are present.

**Definition of done:** version consistency guard green only in the same
commit as W4-T4; all 7 bins and MCP initialize report `1.0.0`; CHANGELOG
and release notes exist; historical files unchanged (`git diff` shows zero
edits to `docs/releases/v0.6.0.md`–`v0.9.2.md`, CHANGELOG older sections);
zero `0.9.2` literals in `test/*.mjs`; full tests green in both TZs.

## W4-T4 — C3 user docs transition, onboarding guard update, docs link guard (atomic with W4-T3)

**Requirements:** `REQ-W4-008`–`010`.

**Atomic boundary:** same single commit as W4-T3; docs, guard, and tests
are updated together with the version bump.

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
   `check:links` is already present from W4-T2.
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
green in the same commit as W4-T3.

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
3. Add `c10_host_guard_selftest` covering full guarded fs API surface
   (`appendFileSync`/`appendFile`/`fs.promises.appendFile`, `chmod`,
   `truncate`, `rmdir`, `cp`, `symlink`, `realpath`, `readlink`,
   symlink-alias bypass) plus env-leak positives/negatives, and ensure
   `all-offline` wraps C1–C8 with one snapshot pair.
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
   `PENDING` evidence markers until owner sign-off. The file is excluded from the
   npm tarball by `files` negation and records the immutable tarball
   metadata (filename, entryCount, packed/unpacked sizes, SHA-256,
   integrity) directly with no self-hash loop.
3. Finalize `CHANGELOG.md` `[1.0.0]` Why → What per §13.1; detailed logs
   remain only in `docs/releases/v1.0.0.md`.
4. Implement `scripts/release-gate/checks/release-docs.mjs`: validates
   CHANGELOG Why→What tokens, release notes required headings + C1–C10
   matrix rows, dual-TZ section, tarball manifest section, upgrade notes,
   release-process required headings, no Wave 3.6 shipped claims in user
   docs, no secrets/internal paths in release artifacts. Wire
   `--stage release-docs`.
5. Run the non-publishing pre-flight `npm publish --dry-run --access public`
   and a fresh `npm pack` from a clean checkout of the release HEAD;
   compare output/manifest and tarball SHA-256 with the approved immutable
   tarball manifest/approved SHA (documented in evidence; no publish). The
   manifest must not contain `docs/releases/v1.0.0.md`; GitHub Release body
   comes from the repository file.
6. Ensure `docs/release-process.md` and `docs/releases/v1.0.0.md` have zero
   broken links and pass leak guard; update any internal links in user docs
   if added.

**Tests / verification:** `node scripts/release-gate/run-gate.mjs --stage release-docs --json`
PASS; `npm run check:docs-onboarding`, `check:links`, `check:leaks` PASS;
`npm publish --dry-run --access public` output matches approved manifest
and tarball SHA-256 matches the C9/Gate 2-approved artifact (captured in
Phase 1 evidence handoff, not committed as raw output if it contains
machine paths; sanitized summary in release notes).

**Definition of done:** release artifacts complete and gate-validated;
release notes excluded from tarball with manifest recorded without
self-reference; C9 remains the only manual pending item; Gate 2 boundary
documented with H1/H2/approved tarball SHA record.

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
   The tarball is immutable because `docs/releases/v1.0.0.md` is excluded
   from `package.json#files`; pack from the release-prep tree, record the
   metadata in release notes, and re-pack to confirm identical SHA-256
   (no self-reference). This defines `H1`, the C9 tarball source commit.
3. Fixed-point-free evidence protocol (no either/or alternative):
   - `H1` is the final source HEAD after W4-T12; its tarball SHA-256 is the
     immutable C9/Gate 2/published artifact.
   - Owner executes C9 checkpoints on the installed package from the `H1`
     tarball.
   - Implementer commits `H2` changing only `docs/releases/v1.0.0.md` (C9
     evidence block and finalized notes). Because that file is excluded
     from `files`, `H2` packs to the exact same SHA-256 as `H1`.
   - Re-run all gates on `H2`, including
     `node scripts/release-gate/run-gate.mjs --stage all --final
     --expect-tarball-sha256 <H1 sha>`; `c9-evidence` freshly packs current
     HEAD (`H2`) and asserts SHA equality (`C9_PUBLISH_TARBALL_MISMATCH`)
     and `git diff --name-only H1..H2 === docs/releases/v1.0.0.md`
     (`C9_DELTA_SCOPE_INVALID`).
   - Gate 2 approval names `H1`, `H2`, `H2` tree SHA, and the approved
     tarball SHA-256; operator/tag/publish uses those exact bytes.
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
C9 `MANUAL_PENDING` before owner sign-off; `all-offline` runs on a
quiescent exclusive host with `invalidation:'none'`, `before_digest ===
after_digest`, `blocked_accesses:0`; exact counts recorded in
`docs/releases/v1.0.0.md` and the handoff.

**Definition of done:** Phase 1 PR is green, scoped, and ready for owner
C9 sign-off and Gate 2; tarball bytes from `H1` and `H2` are byte-identical
and fixed-point-free.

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
- W4-T3 and W4-T4 were landed in one atomic commit; no intermediate
  task-only commit is claimed green.
- `docs/releases/v1.0.0.md` and `docs/release-process.md` contain all
  required sections; `CHANGELOG.md` is Why → What.
- Wave 3.6 remains deferred and is not claimed anywhere as shipped.
- No merge, tag, release, live service change, publish, or registry write
  occurred in the worker.
