# 05 — Quality & Verification Evidence

- **Feature**: `scene-templates-and-external-loader`
- **Status**: Phase 0 spec-anchor evidence captured (Round 3 exact-head review
  revision committed); **Slice 1 built-in scene templates implemented and
  verified (PR #8)**; PR #8 Round 1 findings F1–F4 **fixed and verified** and
  Round 2 residual edges R2-1/R2-2/R2-3 **fixed and verified on
  `feat/scene-templates-slice1-builtins`**; **Slice 2 external declarative
  JSON loader implemented and verified on
  `feat/scene-templates-slice2-external-loader`**; frozen
  00-context..04-contract capsule remains byte-identical to `origin/main`
- **Branch (Phase 0 historical)**: `feat/scene-templates-external-loader-spec`
- **Branch (Slice 1)**: `feat/scene-templates-slice1-builtins` (base
  `a1c861efe172e7031ca8b464461e8cd9aa377268` = `origin/main` after PR #7)
- **Base**: `89f670bf621644acbc282c9d232226fd5a532462` (`origin/main`, `v0.6.1`)
- **Reviewed HEAD (Round 3 exact-head review)**: `0cacfb94c39b574783f7ed1060b567a30e69bdbe`
- **Prior reviewed HEAD (Round 2, historical)**: `347dd968f8e207020582e53aaad57b2ddd04eef1`
- **Prior reviewed HEAD (Round 1, historical)**: `ebb99feaea0e60c4260263e7e27e73606887f0f1`
- **Date**: 2026-12-17
- **04-contract.md raw SHA-256 (final Round 3 revision)**:
  `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4`
- **Prior Round 2 hash (historical, superseded)**:
  `884ca1b851bc01314635c3a58f5ce5838f4e6a1c989c26761f11775c7516711f`
- **Prior Round 1 hash (historical, superseded)**:
  `bdde98547d1085ba932ea1529ab75696c9c6ba54ce728a77dea972215bba3d7c`

This file records only commands actually executed in this worktree and their
observed output. Phase 0 made no production code, dependency/version change,
registry write, Gate 1 approval, merge, or release. Slice 1 (PR #8) implements
only built-in templates under the frozen contract; no dependency/version
change, registry write, Gate 1 self-approval, merge, release, or Slice 2
external loader is claimed or performed.

## 1. Phase 0 scope boundary

- **Allowed files (this PR)**: exactly the six Feature Capsule files under
  `specs/features/scene-templates-and-external-loader/`:
  `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md`, `05-evidence.md`.
- **Zero production changes**: no edits to `src/`, `bin/`, `test/`, `skills/`,
  `examples/`, `docs/`, `README.md`, `CHANGELOG.md`, `package.json`,
  `package-lock.json`, or `~/.loopx/registry.global.json`.
- **Gate discipline**: contract status remains `DRAFT`; LoopX goal remains
  `PENDING-GATE1-REGISTRATION`; `03-tasks.md` checkboxes remain unchecked;
  Gate 1/Gate 2 are not self-approved; PR is opened Ready for human review
  (`isDraft: false`) without merge or registry mutation.
- **Direction**: Direction A — Slice 1 built-in PRD v2 scene templates
  (`contract-change`, `tech-decision`) and Slice 2 safe external declarative
  template loader (zero-code JSON extension).

## 2. Baseline evidence (pre-Phase 0, committed base `89f670b`)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`; LoopX
flow v1.2.4 executed from the read-only exported copy at
`/private/tmp/loopx-flow-v124/bin/loopx-flow` (the global symlink in this
environment is not usable; the exported copy is the working v1.2.4 binary).

| Check | Command | Observed result | Status |
|---|---|---|---|
| Base commit | `git rev-parse origin/main` | `89f670bf621644acbc282c9d232226fd5a532462` | PASS |
| Feature branch | `git branch --show-current` | `feat/scene-templates-external-loader-spec` | PASS |
| Baseline tests | `npm test` | `tests 549`, `pass 549`, `fail 0`, exit `0` | PASS (baseline) |
| Baseline leak scan | `npm run check:leaks` | `check:leaks passed: 104 files scanned, 104 tracked, 0 findings` | PASS (baseline) |
| Baseline pack contents | `npm pack --dry-run --json` | `53` files, `0` entries starting with `specs/` | PASS (baseline) |
| Registry before | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | RECORDED |
| Baseline LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`, `reasons:["protection_missing"]`); no blocking error | PASS (exit 0, warning noted) |
| Baseline LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `violations: []` | PASS |

## 3. Phase 0 capsule verification (historical initial draft observation, superseded by §4)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/scene-templates-and-external-loader/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, 39 allowed write scope tokens | PASS |
| Contract raw hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `d0a4b34cf009fe4c6d7e9928cfc375fb5067b71483e5b7e2d2e528d8c9cfc6dc` | RECORDED |
| Tests (no production changes) | `npm test` | `tests 549`, `suites 0`, `pass 549`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` (exit `0`) | PASS |
| Leak scan (capsule added, pre-commit) | `npm run check:leaks` | `check:leaks passed: 110 files scanned, 104 tracked, 0 findings` with all six capsule files present before commit (`109 files scanned, 104 tracked, 0 findings` before `05-evidence.md` existed) | PASS |
| Pack contents | `npm pack --dry-run --json` | `53` files, `specs/` entries `[]`, filename `agent-lark-ui-0.6.1.tgz` | PASS |
| Registry after | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; `[i] Doctor 完成（1 项环境告警）`; warning: branch protection missing for `single_owner` (`branch_protection_check_v0.ok=false`, `reasons:["protection_missing"]`); non-blocking | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `{"ok": true, "status": "passed", "violations": []}`; keys `affected, l0, lines, ok, skipped_l0, status, violations` | PASS |
| Working tree scope | `git status --porcelain` | only untracked `specs/features/scene-templates-and-external-loader/` capsule files; no production/config/deps changes | PASS |

### 3.1 Registry integrity

- Before Phase 0:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- After Phase 0 capsule verification:
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
- `loopx-flow doctor` and `pre-review` are read-only for this workflow and run
  from the exported v1.2.4 copy; the registry file is byte-identical.

### 3.2 Capsule contents captured

- `00-context.md` — context, verified baseline facts, source anchors, goals/
  non-goals, actors, glossary, Direction A description, Phase 0 boundary.
- `01-decisions.md` — ADR-STL-001..015 (two slices, template field/blocks/card
  designs, registry/catalog/collision isolation, external declarative JSON v1
  format, strict JSON parser, filesystem safety/limits, compile pipeline,
  secret scrubbing/C0/C1, structured error model, CLI/MCP integration,
  compatibility/docs/Phase 0 boundary).
- `02-design.md` — architecture overview, module responsibilities, exact
  built-in field/block/card tables, external v1 format tables, parser/loader/
  compiler/catalog algorithms, error/CLI/MCP contracts, threat model table,
  compatibility matrix, slice dependencies/rollout.
- `03-tasks.md` — Gate rules, baseline, Slice 1 tasks `S1-T0` (shared
  sanitizer + `pr-review` compatibility) and `S1-T1..S1-T5`, Slice 2 tasks
  `S2-T1..S2-T8`, TDD RED→GREEN→REFACTOR checklists (all unchecked/not
  started), write scopes, dependencies, AC mappings, traceability summary.
- `04-contract.md` — DRAFT contract with 22 structured requirements
  `REQ-STL-001..022`, Feature-level AC matrix `AC-01..AC-28`, scope/non-goals,
  allowed write scope, interface contracts (built-in/API/CLI/MCP), verification
  plan, dependency order, risks/review points.
- `05-evidence.md` — this evidence file.

## 4. Round 1 exact-head review and revision closure

> Historical/superseded: Round 1 and Round 2 designs (including the
> Linux-only `/proc/self/fd` loader and old sanitizer URL domain) were
> superseded by Round 3 closure (§4.3).

Codex Round 1 adversarial review at exact HEAD
`ebb99feaea0e60c4260263e7e27e73606887f0f1` (`04-contract.md` raw SHA-256 at
that HEAD:
`d0a4b34cf009fe4c6d7e9928cfc375fb5067b71483e5b7e2d2e528d8c9cfc6dc`)
returned `REQUEST_CHANGES` with 3 P1 and 4 P2 findings. All seven findings
were closed by revising only the six capsule files; no production code,
dependency/version, or registry change was made. The final contract hash is
`bdde98547d1085ba932ea1529ab75696c9c6ba54ce728a77dea972215bba3d7c`.

| Finding | Closure (capsule changes) |
|---|---|
| P1-1 pre-join interpolation / `string_list` amplification | ADR-STL-007/008/010, design §7/§9.2/§9.3, tasks S2-T2/T3, REQ-STL-008/011/021/022: lock `MAX_EXTERNAL_LIST_ITEMS=20` fixed, raw template strings ≤20000 code units and ≤64 placeholders, raw input total `MAX_EXTERNAL_INPUT_CHARS=262144` checked before scrubbing/copy, single-pass non-recursive saturation budget computed on lengths before allocating pieces/joined output, per-leaf and cumulative `MAX_EXTERNAL_RENDERED_CHARS=262144` pre-join rejection, post-scrub recheck fail-closed; tests cover amplification/repeated placeholders/list boundary 20 vs 21. |
| P1-2 pathname TOCTOU | ADR-STL-010, design §9.3, tasks S2-T3, REQ-STL-010/021: require `O_NOFOLLOW`/`O_NONBLOCK`/`O_DIRECTORY` (fail closed `TEMPLATE_PATH_UNSAFE`, no `O_RDONLY` fallback); open file exactly once, `fstat` `isFile()`/size/dev/ino on the descriptor, read only from that fd in bounded chunks (64KiB, ≤cap+1), re-fstat same fd after read, never `readFileSync(path)`/reopen-by-path; pinned parent/root dirfd with Linux fd-relative open when available and explicit macOS/fallback before/after dev/ino identity checks; residual parent-directory rename window documented honestly and race-tested (not overclaimed atomic). |
| P1-3 secret-scrubbing coverage | ADR-STL-012 (and ADR-STL-001/002/006/008), design §2/§3/§6/§9, tasks S1-T0/S1-T1..T3/S2-T2..T7, REQ-STL-001..003/011/012/015/016/019/020/022: new shared `src/templates/sanitize.mjs` with `sanitizeTemplateText(value, secrets) = scrubConfiguredSecrets(redactSensitiveText(value), secrets)`, `sanitizeTemplateDiagnostic` (all C0/C1→single space, ≤300, re-scrub), `sanitizeTemplatePayload` (bounded deep scrub, CRLF/CR→LF, preserve tab/LF); scrub-before-validate for all built-in/external inputs and frozen static declaration view; all rendered leaves/options/default approval options/card/header/schema/example/descriptors/loader results/dry-run/live-send/CLI/MCP payloads/errors/diagnostics sanitized with active secrets for all templates including `pr-review` (exports/ordinary output/schema/reference unchanged; optional `{secrets}` context). |
| P2-1 `kind`/`options`/`allow_input` protocol alignment | ADR-STL-007/008/013, design §7/§9.1/§9.2, tasks S2-T2, REQ-STL-008/011/012: `kind` exact `DECISION_KINDS` default `approval`; `approval` options omitted (compiler omits so `validateDecisionRequest` injects two `DEFAULT_APPROVAL_OPTIONS`) or dense 2–4; `single_choice`/`action_trigger` require dense 1–10 (omission/failure `INVALID_OPTION`); allowed option keys exactly `id,label,style,description,button_label` (`payload`/placeholders/unknown keys fail); `allow_input` runtime input boolean default false emitted explicitly; card remark form only `approval && allow_input !== false`. |
| P2-2 forbidden/reserved/unknown keys | ADR-STL-007/008/009, design §7/§8/§9.1/§9.2, tasks S1-T1/T2, S2-T1/T2, REQ-STL-008/009/012/021: exact `FORBIDDEN_KEYS=["__proto__","constructor","prototype"]` own-key scan at every object depth in strict parser/direct validators/input/example/payloads before unknown checks (`FORBIDDEN_KEY`); unknown keys at any level fail `UNKNOWN_FIELD` at containing object path with no raw key echo; exact `RESERVED_FIELD_NAMES` set for field declarations (`RESERVED_FIELD_NAME`); parser path segments only `^[A-Za-z0-9_.:-]{1,64}$` else `[?]`. |
| P2-3 unresolved task choices | ADR-STL-004/007/008/010/012/013, design §6/§9/§10/§12/§13, tasks execution rules/S1/S2, REQ-STL-002/008/010/011/012/014/015/016/020/021/022: locked every prior A/B ambiguity — multiline CRLF/CR→LF then reject disallowed C0/C1; single-line/list reject all C0/C1; diagnostics single-line C0/C1→space; CLI repeated value flags last-wins, missing/empty value `UsageError` exit 2; duplicate tech-decision alternative exact `INVALID_TEMPLATE_INPUT` `{field:'alternatives[i].name', code:'DUPLICATE_ALTERNATIVE_NAME', why:'alternative names must be unique', hint:'Give each alternative a unique name.'}`; block `table`/unrecognized `UNKNOWN_BLOCK_TYPE`, `actions` `FORBIDDEN_BLOCK_TYPE`, nested collapsible `blocks` `UNKNOWN_FIELD`; exact `minimal_example` loader wrapper `INVALID_EXTERNAL_TEMPLATE`/`detail_code:'INVALID_EXAMPLE'`/`field:'minimal_example'`; Slice 2 starts only after Slice 1 S1-T1..S1-T5 complete and verified; `bin/agent-lark-mcp.mjs` verify-only unchanged; CHANGELOG `[Unreleased]`. |
| P2-4 exact-HEAD evidence sync | Replaced prior final-evidence deferral: this §4 records the actual reviewed HEAD and old hash, final `04-contract.md` raw hash and observed verification results on the revised six-file tree. The revision commit (six capsule files only) is pushed to `feat/scene-templates-external-loader-spec`; PR #7 body is updated via `gh pr edit` with the new exact `headRefOid`, new 04 hash, and closure summary so evidence, contract hash and pushed HEAD agree. |

### 4.1 Final revised-tree verification (observed)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` / working tree diff | exactly 6 files under `specs/features/scene-templates-and-external-loader/` (`00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md`); zero production/config/dep changes | PASS |
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/scene-templates-and-external-loader/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, `42` allowed write scope tokens | PASS |
| Contract raw hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `bdde98547d1085ba932ea1529ab75696c9c6ba54ce728a77dea972215bba3d7c` | RECORDED |
| Tests (zero production changes) | `npm test` | `tests 549`, `suites 0`, `pass 549`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` (exit `0`) | PASS |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 110 files scanned, 110 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | `53` files, `specs/` entries `0` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`, `reasons:["protection_missing"]`); `[i] Doctor 完成（1 项环境告警）` | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `violations: []` | PASS |
| Working tree / exact HEAD | `git status --porcelain`, `git rev-parse HEAD`, `gh pr view 7` | clean after revision commit; pushed `feat/scene-templates-external-loader-spec`; exact pushed `headRefOid` recorded in PR #7 body and `worker_done` | PASS |

These results were re-run on the clean committed tree after the revision
commit; counts and hashes are identical to the six-file working tree above.
This evidence file records the observed final contract hash and verification
outputs; the pushed commit's exact `headRefOid` is recorded in PR #7 body and
the `worker_done` report (a file cannot contain its own commit object hash).
Round 1 closure above is historical and superseded by Round 2 (§4.2), which
also supersedes the Round 1 sanitizer ordering (`redactSensitiveText` before
configured secrets) and macOS pathname-fallback design noted in §4.

## 4.2 Round 2 exact-head review and revision closure

> Historical/superseded by Round 3 closure (§4.3): the Round 2 Linux-only
> `/proc/self/fd` fd-walk loader and URL-domain-for-any-`url`-key sanitizer
> were replaced by the cross-platform macOS+Linux loader and fragment/
> non-URL-fallback sanitizer below.

Codex Round 2 exact-head review of PR #7 at HEAD
`347dd968f8e207020582e53aaad57b2ddd04eef1` (`04-contract.md` raw SHA-256 at
that HEAD:
`bdde98547d1085ba932ea1529ab75696c9c6ba54ce728a77dea972215bba3d7c`)
confirmed P1-1 and all four prior P2s closed, leaving three P1 design issues
in issue comment `#issuecomment-7808645138`. All three were closed by revising
only the six capsule files; no production code, dependency/version, or
registry change was made. The final contract hash is
`884ca1b851bc01314635c3a58f5ce5838f4e6a1c989c26761f11775c7516711f`.

| Finding | Closure (capsule changes) |
|---|---|
| P1-A pathname fallback swap-and-restore TOCTOU | ADR-STL-010, design §9.3/§11/§12/§13, tasks S2-T3/T5/T6/T7/T8, REQ-STL-010/021/022, AC-11/AC-17/AC-23/AC-24/AC-25/AC-27, context §3/glossary: eliminated the macOS/Node pathname fallback and dev-ino/lstat/realpath path checks. Loader now requires `process.platform === "linux"`, `O_NOFOLLOW`/`O_NONBLOCK`/`O_DIRECTORY`/`O_CLOEXEC`, and a startup `/proc/self/fd` self-probe; any configured source on non-Linux/missing capability fails closed `TEMPLATE_PATH_UNSAFE` with the locked exact envelope (`why:"fd-relative directory opening is unavailable on this platform"`, `hint:"Run external template loading on Linux with /proc/self/fd support or remove external template sources."`, `source` first configured kind, `basename:null`) before any user-path access. Zero configured sources returns empty success without platform probe. User paths use zero pathname `openSync`/`readdirSync`/`opendirSync`/`statSync`/`lstatSync`/`realpathSync`/`readFileSync`; all binding is component-wise fd-walk from `/` via `/proc/self/fd/<parentFd>/<component>` with `O_DIRECTORY|O_NOFOLLOW` rejecting every symlink component, explicit file opened once via `/proc/self/fd/<parentFd>/<basename>`, directory enumerated only via `/proc/self/fd/<dirFd>`, candidates opened via `/proc/self/fd/<dirFd>/<basename>`, fd-only 64 KiB bounded read/re-fstat same fd, close in `finally`. No fallback and no residual race claim; parent rename/swap-and-restore cannot redirect. Positive loader/fd-walk/race/FIFO tests require a Linux run; non-Linux tests assert the exact fail-closed envelope without touching paths. |
| P1-B sanitizer domain separation | ADR-STL-012 (and ADR-STL-001/002/006/008), design §2/§3/§6/§9/§11/§12, tasks execution rule 8/S1-T0/S1-T1/T2/S2-T2/T5/T6/T7, REQ-STL-001/002/003/008/011/012/015/016/019/020/021/022, AC-05/AC-08/AC-10/AC-11/AC-12/AC-13/AC-14/AC-15/AC-16/AC-18/AC-19/AC-22/AC-23, context active-secrets glossary: replaced blanket `redactSensitiveText` URL redaction with four explicit domains — `sanitizeTemplateText` free-text (configured-first, built-in Bearer/assignment only, scan embedded `https?://\\S+` tokens preserving valid clean URLs and redacting userinfo/sensitive-query/unparseable tokens), `sanitizeTemplateUrl` structured URL fields (`url`/`*_url`: configured-first with URL-safe `REDACTED`, parse, clear username/password, remove sensitive query params, preserve clean `pr.url`/`review.url`/`contract.url`/`decision.url` byte-identical), `sanitizeTemplateSchemaLiteral` (`$schema`/`$id` configured-only so `https://json-schema.org/draft/2020-12/schema` stays exact), and `sanitizeTemplatePayload` domain-aware outward payload (`$schema`/`$id` literal, `url`/`*_url` URL, other strings free-text) plus `sanitizeTemplateDiagnostic` configured-first then existing redaction for diagnostics only. `pr-review` clean outputs/URL fixtures/schema/reference JSON stay byte-identical; `secrets:[]`/unrelated secrets preserve outputs; schema minimal example still compiles. |
| P1-C configured secrets must be scrubbed BEFORE built-in patterns | ADR-STL-008/012, design §2/§3/§9/§11/§12, tasks execution rule 8/S1-T0/S1-T1/T2/S2-T2/T5/T6/T7, REQ-STL-011/012/015/016/019/020/021/022, context active-secrets glossary: every domain runs `scrubConfiguredSecrets` (existing exact + mixed-case/percent/`+` variants) FIRST so built-in Bearer/assignment regexes cannot fragment a configured secret; free-text then built-in in ≤3 bounded passes then final configured re-scrub; URL domain configured-first then URL-safe marker; schema literal configured-only; diagnostics configured-first then existing redaction then configured re-scrub. Removed the old "configured secrets win via later matching" framing; regression test locks configured secrets with spaces overlapping built-in assignment/bearer text (e.g. `prefixSecret token=abc suffixSecret` → `[REDACTED]`, no `prefixSecret`/`suffixSecret` fragment including encoded variants). |

### 4.2.1 Round 2 revised-tree verification (observed)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` / working tree diff | exactly 6 files under `specs/features/scene-templates-and-external-loader/` (`00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md`); zero production/config/dep changes | PASS |
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/scene-templates-and-external-loader/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, `42` allowed write scope tokens | PASS |
| Contract raw hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `884ca1b851bc01314635c3a58f5ce5838f4e6a1c989c26761f11775c7516711f` | RECORDED |
| Tests (zero production changes) | `npm test` | `tests 549`, `suites 0`, `pass 549`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` (exit `0`) | PASS |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 110 files scanned, 110 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | `53` files (`agent-lark-ui-0.6.1.tgz`), `specs/` entries `0` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`, `reasons:["protection_missing"]`); `[i] Doctor 完成（1 项环境告警）` | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `violations: []` | PASS |
| Working tree / exact HEAD | `git status --porcelain`, `git rev-parse HEAD`, `gh pr view 7` | clean after Round 2 revision commit; pushed `feat/scene-templates-external-loader-spec`; exact pushed `headRefOid` recorded in PR #7 body and `worker_done` | PASS |

These results were re-run on the clean committed tree after the Round 2
revision commit; counts and hashes match the six-file working tree above.
This evidence file records the observed final contract hash and verification
outputs; the pushed commit's exact `headRefOid` is recorded in PR #7 body and
the `worker_done` report (a file cannot contain its own commit object hash).

## 4.3 Round 3 exact-head review and revision closure

Codex Round 3 exact-head review of PR #7 at HEAD
`0cacfb94c39b574783f7ed1060b567a30e69bdbe` (`04-contract.md` raw SHA-256 at
that HEAD:
`884ca1b851bc01314635c3a58f5ce5838f4e6a1c989c26761f11775c7516711f`)
confirmed all prior fixes passed and isolated the final two P1 issues in
issue comment `#issuecomment-7809386773`. Both were closed by revising only
the six capsule files; no production code, dependency/version, or registry
change was made. The final contract hash is
`d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4`.

| Finding | Closure (capsule changes) |
|---|---|
| Final P1-1 cross-platform macOS + Linux external template loading with honest threat model | ADR-STL-010, ADR-STL-008, context §3/glossary, design §§2/3/9.3/11/12/13, tasks execution rule 8/S2-T3/T5/T6/T7/T8, REQ-STL-010/021/022, AC-11/AC-12/AC-18/AC-23, contract assumptions/§6.2/§7.2/§9: reversed Round 2 Linux-only `/proc/self/fd` fd-walk and non-Linux fail-closed envelope. External declarative JSON templates now load **natively on macOS (primary local host) and Linux** with one cross-platform contract: reject `..`/path escape/NUL/C0; canonicalize configured root via `realpathSync`; reject final root/leaf symlink and symlinks along relative segments via `lstatSync`; symlink loops `TEMPLATE_PATH_UNSAFE`; open leaf/candidate exactly once with `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`; verify `fstatSync(fd).isFile()` and size ≤ `MAX_TEMPLATE_FILE_BYTES`; read strictly from that opened fd in 64 KiB chunks bounded cap+1 with re-`fstatSync` same fd and close in `finally` (never `readFileSync(path)`/reopen by path); list directories via `readdirSync(canonicalRoot, {withFileTypes:true})` direct entries with entry/file caps and deterministic sorted basenames; no `O_CLOEXEC`/`O_DIRECTORY` requirement; required `O_NOFOLLOW`/`O_NONBLOCK` fail closed only if unavailable on an unsupported platform. Honest local single-user threat model locked in ADR-STL-010/design §9.3/§11/contract: `agent-lark-ui` is a local single-user CLI/stdio MCP tool defending path traversal, symlinks outside configured root, symlink loops, non-regular files (FIFO/device/socket), oversized files, prototype pollution, arbitrary code execution, and secret leakage; same-UID concurrent attacker parent-directory swap-and-restore races on macOS (Node.js lacks `openat(2)` bindings) are explicitly documented as out-of-scope residual risk rather than claiming impossible or disabling macOS. Zero configured sources returns empty success without path access; positive loader tests run natively on macOS and Linux and assert observable fail-closed conditions (no impossible atomic race guarantee test). |
| Final P1-2 URL sanitizer fragment & non-URL field bypasses | ADR-STL-012 (and ADR-STL-001/002/006/008), context §3/glossary, design §§2/3/6/9/11/12, tasks execution rule 8/S1-T0/S1-T1/T2/S2-T2/T5/T6/T7, REQ-STL-001/002/003/008/011/012/016/019/020/021/022, AC-05/AC-10/AC-15/AC-23, contract §6.3/§6.4/§9: `sanitizeTemplateText` embedded-URL token scan now redacts userinfo, sensitive query params, sensitive `#fragment` params (e.g. `#access_token=`, `#id_token=`, `#signature=`), nested unsafe http(s) redirect URL param values, and unparseable http(s) tokens wholly `[REDACTED]` while preserving clean harmless URLs (including harmless `#section`). `sanitizeTemplateUrl` applies URL-domain preservation ONLY to explicit schema-confirmed URL fields (`pr.url`, `review.url`, `contract.url`, `decision.url`) or string values parsing as valid `http://`/`https://` URLs; for valid http(s) it clears userinfo, removes query params with sensitive decoded name, parses `#fragment` `&`-separated pairs and removes sensitive-name entries (clears empty hash), and recursively sanitizes remaining query/fragment param values that parse as valid http(s) redirect URLs (depth ≤3); ANY value that is not a valid `http(s)://` URL — including arbitrary external fields named `url`/`*_url` — delegates to full free-text `sanitizeTemplateText` pipeline (configured-first `scrubConfiguredSecrets` then full built-in Bearer/assignment patterns), so e.g. minimal_example arbitrary `url` field value `token=literal-secret` becomes `[REDACTED]` and never leaks in stored example/schema/declaration view. `sanitizeTemplatePayload` uses URL domain for generic `url`/`*_url` keys ONLY when value is a valid http(s) URL, otherwise full free-text fallback; clean URLs/schema literals preserved; `$schema`/`$id` remain configured-only structural literals. |

### 4.3.1 Round 3 revised-tree verification (observed)

| Check | Command | Observed result | Status |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` / working tree diff | exactly 6 files under `specs/features/scene-templates-and-external-loader/` (`00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`, `04-contract.md`, `05-evidence.md`); zero production/config/dep changes | PASS |
| Contract structure | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/scene-templates-and-external-loader/04-contract.md --json` | `ok: true`, `goal_id: "PENDING-GATE1-REGISTRATION"`, `story_ids: []`, `zero_story: true`, `allowed_write_scopes_declared: true`, `errors: []`, `42` allowed write scope tokens | PASS |
| Contract raw hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4` | RECORDED |
| Tests (zero production changes) | `npm test` | `tests 549`, `suites 0`, `pass 549`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` (exit `0`) | PASS |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 110 files scanned, 110 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | `53` files (`agent-lark-ui-0.6.1.tgz`), `specs/` entries `0` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (byte-identical to baseline) | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`, `reasons:["protection_missing"]`); `[i] Doctor 完成（1 项环境告警）` | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `violations: []` | PASS |
| Working tree / exact HEAD | `git status --porcelain`, `git rev-parse HEAD`, `gh pr view 7` | clean after Round 3 revision commit; pushed `feat/scene-templates-external-loader-spec`; exact pushed `headRefOid` recorded in PR #7 body and `worker_done` | PASS |

These results were re-run on the clean committed tree after the Round 3
revision commit; counts and hashes match the six-file working tree above.
This evidence file records the observed final contract hash and verification
outputs; the pushed commit's exact `headRefOid` is recorded in PR #7 body and
the `worker_done` report (a file cannot contain its own commit object hash).

## 5. Slice 1 / Slice 2 implementation evidence

### 5.1 Slice 1 — built-in `contract-change` and `tech-decision` templates (PR #8)

- **Implemented scope**: built-in `contract-change` and `tech-decision`
  single-source modules, shared domain-separated `src/templates/sanitize.mjs`,
  `pr-review` sanitizer/context wiring, frozen built-in registry and
  per-invocation catalog (`BUILTIN_TEMPLATE_NAMES`, `createTemplateCatalog`),
  CLI `--list-templates`/`--schema`/template compile+dry-run/live-send
  integration, MCP discovery/schema/template compile integration with
  fail-closed post-sanitize checks, root API exports, generated drift-locked
  Skill references, examples, README/protocol/CHANGELOG updates, and TDD tests.
- **Out of scope (not implemented)**: Slice 2 external declarative JSON loader
  (`--template-file`, `--templates-dir`, `AGENT_LARK_TEMPLATES_DIR`, strict-json
  and external template/loader modules) was not started.
- **Frozen capsule**: `git diff --exit-code origin/main --` for
  `00-context.md`, `01-decisions.md`, `02-design.md`, `03-tasks.md`,
  `04-contract.md` exited `0` (zero diff); only this `05-evidence.md` was
  updated in the capsule.
- **Contract hash unchanged**:
  `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md`
  → `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4`.
- **Version/registry invariants**: `package.json`, `package-lock.json`
  (root package) and `src/mcp-server.mjs` `MCP_SERVER_VERSION` remain `0.6.1`;
  `shasum -a 256 ~/.loopx/registry.global.json` →
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
  (byte-identical to baseline; untouched).

| Check | Command | Observed result | Status |
|---|---|---|---|
| Full test suite (TDD) | `npm test` | exit `0`; `tests 591`, `suites 0`, `pass 591`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Leak scan (staged Slice 1 tree) | `npm run check:leaks` | exit `0`; `check:leaks passed: 121 files scanned, 121 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | exit `0`; `agent-lark-ui-0.6.1.tgz`, `60` files, `specs/` entries `0`; includes `src/templates/sanitize.mjs`, `src/templates/contract-change.mjs`, `src/templates/tech-decision.mjs`, `skills/agent-lark-ui/references/contract-change.json`, `skills/agent-lark-ui/references/tech-decision.json` | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`); `[i] Doctor 完成（1 项环境告警）` | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `affected: []`, `violations: []`; non-applicable L0 checks skipped for external target repo | PASS |
| Frozen 00-04 zero diff | `git diff --exit-code origin/main -- specs/features/scene-templates-and-external-loader/{00-context,01-decisions,02-design,03-tasks,04-contract}.md` | exit `0`, empty diff | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Version invariants | `node -e "..."` + `grep MCP_SERVER_VERSION` | `package.json` `0.6.1`; `package-lock.json` root `0.6.1`; `MCP_SERVER_VERSION = '0.6.1'` | PASS |

**Slice 1 tests added/updated**:
`test/template-sanitization.test.mjs`, `test/contract-change-template.test.mjs`,
`test/tech-decision-template.test.mjs`, `test/template-registry.test.mjs`,
extended `test/cli-template.test.mjs`, `test/mcp-server.test.mjs`,
`test/skill-drift.test.mjs`, `test/examples.test.mjs`, plus intentional
`available_templates`/`listTemplates()` expectation updates in
`test/review-round1.test.mjs`, `test/review-round2.test.mjs`, and
`test/templates-pr-review.test.mjs`.

These results were observed on the staged Slice 1 working tree before the PR #8
commit; the exact pushed `headRefOid` is recorded in the PR #8 body and the
`worker_done` report (a file cannot contain its own commit object hash). Slice 2
verification remains pending; no Slice 2 commands or claims are made here.

### 5.2 PR #8 Round 1 exact-head review fixes (F1–F4)

Codex Round 1 review of `df0b67a71bf041e0941aa76c50bee5010740c537`
(`#issuecomment-7812583798`) returned `REQUEST_CHANGES` with four findings.
All four were closed via strict TDD: `test/template-round1-review.test.mjs`
was added first and failed red before the implementation changes, then passed
green after them (4/4 tests).

- **F1 (P1) — structured URL secret re-emission**: `sanitizeTemplateUrl`
  now runs a bounded configured-secret reconciliation after every URL
  serialization and after converting `[REDACTED]` to URL-safe `REDACTED`
  (`reconcileUrlSecrets`). If no secret-free legal URL representation is
  stable, it fails closed to a secret-free non-URL marker instead of emitting
  a value containing an active secret. Control-character early returns also
  re-check marker overlap and fail closed.
- **F2 (P2) — C0/C1 bypass through URL canonicalization**: controls are
  checked after configured-secret scrubbing and before any URL parsing
  (`sanitizeTemplateUrl` and `parseHttpUrlStrict`), so CR/LF/TAB are not
  stripped, NUL/C1 are not percent-encoded into clean URLs, and the value
  remains rejectable by downstream single-line validation. Covered for
  `contract.url`, `decision.url`, `pr.url`, and `review.url`.
- **F3 (P2) — protocol diagnostic echo**: `sanitizeProtocolDiagnostic`
  normalizes protocol paths against the declared schema grammar, folds
  unknown/raw nested key suffixes and dynamic row cell names to the
  containing declared object path (`images[0]`, `options[0]`, `tables[0]`,
  `tables[0].columns[0]`, `tables[0].rows[0]`, `tables[0].wide_image`), and
  replaces value-derived messages (`DUPLICATE_OPTION_ID`,
  `DUPLICATE_COLUMN_NAME`, `INVALID_TABLE`/TableSpec, `MISSING_OPTIONS`)
  with fixed value-free diagnostics. Wired into `contract-change`,
  `tech-decision`, and `pr-review`; `pr-review` nested template unknown-key
  diagnostics now also report only the containing object path.
- **F4 (P2) — secret-sanitized `getSchema()` examples failed compile**:
  built-in `getSchema()` sanitizes wrapper fields/JSON Schema/example
  component-wise (so active secrets matching wrapper key names such as
  `example` cannot remove `minimal_example`) and repairs constrained
  `minimal_example` fields with schema/validator-legal secret-free
  placeholders (`src/templates/example-safe.mjs` plus per-template repair
  and fallback builders), verifying the sanitized example compiles. Tests
  cover `contract-change`, `tech-decision`, and `pr-review` across 11
  realistic secret cases plus compile with and without the active-secret
  context; clean `getSchema()` outputs remain byte-identical (Skill drift
  tests pass).

Round 1 final verification results observed on the staged fixed tree:

| Check | Command | Observed result | Status |
|---|---|---|---|
| Full test suite | `npm test` | exit `0`; `tests 595`, `suites 0`, `pass 595`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Leak scan | `npm run check:leaks` | exit `0`; `123 files scanned, 123 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | exit `0`; `agent-lark-ui-0.6.1.tgz`, `61` files, `specs/` entries `0`; includes `src/templates/example-safe.mjs`; tests excluded | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking `branch_protection_check_v0` warning; `[i] Doctor 完成（1 项环境告警）` | PASS |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `affected: ["packaging-and-onboarding"]`, `violations: []` | PASS |
| Frozen 00-04 zero diff | `git diff --exit-code origin/main -- specs/features/scene-templates-and-external-loader/{00-context,01-decisions,02-design,03-tasks,04-contract}.md` | exit `0`, empty diff | PASS |
| Contract hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Version invariants | `package.json`, `package-lock.json`, `MCP_SERVER_VERSION` | all `0.6.1` | PASS |
| Slice 2 boundary | source/CLI/MCP diff review | no external loader, `--template-file`, `--templates-dir`, or `AGENT_LARK_TEMPLATES_DIR` implementation added | PASS |

The pushed exact `headRefOid` for these Round 1 fixes is recorded in the
PR #8 body and the `worker_done` report (a file cannot contain its own commit
object hash). Slice 2 remains unimplemented and unverified.

### 5.3 PR #8 Round 2 residual review fixes (R2-1, R2-2, R2-3)

Codex Round 2 review of `ce172d2320f17f8761652c06e4e73aab3d11ce94`
(`#issuecomment-7813427108`) confirmed F2 and the primary F1/F3/F4 fixes and
isolated three residual edges. All three were closed via strict TDD:
`test/template-round2-review.test.mjs` was added first and failed red on all
three tests before the implementation changes, then passed green.

- **R2-1 (F4 residual) — `getSchema()` with scheme-overlapping secrets**:
  `pickSafeUrl` now searches `https`/`http` and case variants plus multiple
  secret-free hosts/paths and generated hosts, and never falls back to a
  hard-coded constant URL. `pr-review` fallback/repair no longer retains an
  invalid/leaking URL, and all three built-in `sanitize*Example` paths
  validate with the active secret context (`validateInternal(..., secretList)`)
  before returning. `getPrReviewSchema({secrets:['https']})`,
  `getContractChangeSchema`, and `getTechDecisionSchema` emit no active
  secret and produce minimal examples that validate and compile with and
  without the secret context (also checked for `http`).
- **R2-2 (F1 residual) — free-text/diagnostic marker re-entry**:
  `hitl-store.mjs` exposes marker-parameter `replaceConfiguredSecrets` and
  `redactSensitiveText(value, marker)` while keeping default behavior
  unchanged. `sanitize.mjs` selects a non-colliding secret-free marker
  (`[REDACTED]`, `[REMOVED]`, ... or generated fallback), applies it across
  free text, built-in redaction, embedded URLs, diagnostics, payload strings,
  schema literals, and URL fail-closed fallbacks, and verifies the result is
  stable and secret-free (no raw literal or percent-encoded match). Secrets
  overlapping `[REDACTED]` (for example `RED`, `REDACTED`, `[REDACTED]`,
  `ACTED]`), built-in `Bearer`/URL markers, boundary-adjacent text, and
  compiled contract-change output now contain no configured secret.
- **R2-3 (F3 residual) — `pr-review` top-level unknown key echo**:
  top-level `UNKNOWN_FIELD` diagnostics in `pr-review` now report
  `field:"$"` with a fixed `is not part of pr-review` reason and hint, matching
  `contract-change` and `tech-decision`; the prior compatibility assertion
  was updated and a no-echo regression added. CLI/MCP inherit the same
  `$` result.

Round 2 final verification results observed on the staged fixed tree:

| Check | Command | Observed result | Status |
|---|---|---|---|
| Full test suite | `npm test` | exit `0`; `tests 598`, `suites 0`, `pass 598`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Leak scan | `npm run check:leaks` | exit `0`; `124 files scanned, 124 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | exit `0`; `agent-lark-ui-0.6.1.tgz`, `61` files, `specs/` entries `0`; includes `src/templates/example-safe.mjs`; tests excluded | PASS |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit `0`; 1 non-blocking `branch_protection_check_v0` warning; `[i] Doctor 完成（1 项环境告警）` | PASS |
| LoopX L0 pre-review | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `affected: ["packaging-and-onboarding"]`, `violations: []` | PASS |
| Frozen 00-04 zero diff | `git diff --exit-code origin/main -- specs/features/scene-templates-and-external-loader/{00-context,01-decisions,02-design,03-tasks,04-contract}.md` | exit `0`, empty diff | PASS |
| Contract hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Version invariants | `package.json`, `package-lock.json`, `MCP_SERVER_VERSION` | all `0.6.1` | PASS |
| Skill references | drift tests + no-secret `--schema` comparison | all three `skills/agent-lark-ui/references/*.json` remain byte-identical to live no-secret schema output | PASS |
| Slice 2 boundary | source/CLI/MCP diff review | no external loader, `--template-file`, `--templates-dir`, or `AGENT_LARK_TEMPLATES_DIR` implementation added | PASS |

The pushed exact `headRefOid` for these Round 2 fixes is recorded in the
PR #8 body and the `worker_done` report (a file cannot contain its own commit
object hash). Slice 2 remains unimplemented and unverified.

### 5.4 Slice 2 — safe cross-platform external declarative JSON template loader, CLI/MCP wiring & docs/SKILL sync

- **Branch**: `feat/scene-templates-slice2-external-loader`, created from
  `origin/main` at `9e09f3a5fdcba76f89142d2bd2ea6a7ec52febaa` (post PR #9).
- **Implemented scope (S2-T1..S2-T7)**:
  - `src/templates/strict-json.mjs` — dependency-free strict JSON parser
    (null-prototype containers, BOM/UTF-8/invalid-surrogate rejection,
    duplicate keys, recursive `FORBIDDEN_KEYS`, depth 32, never throws).
  - `src/templates/external-template.mjs` — frozen declarative JSON v1
    definition validator/compiler: `EXTERNAL_TEMPLATE_SCHEMA_VERSION`,
    `FORBIDDEN_KEYS`, `RESERVED_FIELD_NAMES`, no-echo `UNKNOWN_FIELD`,
    collision fail-closed `TEMPLATE_NAME_CONFLICT`, pre-join saturated budgets
    (`string_list` max 20, raw template string ≤20000 / ≤64 placeholders,
    input/render 262144 caps, post-scrub fail-closed recheck), single-pass
    interpolation, allowlisted `blocks.mjs` IR, `validateDecisionRequest()`
    with default `allow_input:false` and per-kind options, schema/metadata.
  - `src/templates/external-loader.mjs` — cross-platform macOS + Linux
    canonical-root loader (`path.resolve`, NUL/C0 and traversal rejection,
    `path.relative` containment, `lstatSync` symlink/loop rejection,
    `realpathSync` canonical root, single `openSync(resolvedPath,
    O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`, `fstatSync` `isFile()` + size cap,
    64 KiB fd-only bounded read, re-`fstatSync`, close in `finally`, never
    reopen/re-`readFileSync`; direct directory entries ≤1024 / matching files
    ≤64, sorted basename code-unit order, fatal UTF-8 decode + BOM reject,
    sanitized basenames via `sanitizeTemplateText` ≤80, diagnostics never echo
    paths/content/env, same-UID macOS parent-swap residual risk documented;
    no Linux-only gate, `/proc/self/fd`, `O_CLOEXEC`, or `O_DIRECTORY`).
  - `src/templates/index.mjs` — `createTemplateCatalog({external})` overlay,
    source attribution, frozen snapshot, scope delegation, atomic collision
    handling; global registry untouched.
  - `src/decision-send.mjs` — CLI `--template-file`, `--templates-dir`,
    `AGENT_LARK_TEMPLATES_DIR` fallback/environment precedence, mode guards,
    atomic loader failures (compact JSON stdout + scrubbed stderr, exit 2),
    per-invocation catalog and sanitized template/schema/compile/dry-run/live
    outputs.
  - `src/mcp-server.mjs` — startup-only `templateFile`/`templatesDir`/env
    loading, `ExternalTemplateLoadError` (`code`, `cause_code`, sanitized
    `errors`), fixed per-server isolated catalog when external templates are
    configured (unconfigured servers retain Slice 1 dynamic base-registry
    compatibility), no runtime reload or path controls, tool surface
    unchanged (9 tools), `runMcpStdio` stderr-only scrubbed startup error and
    exit 1; `bin/agent-lark-mcp.mjs` verify-only unchanged.
  - `src/index.mjs` — public exports for loader/parser/validator/compiler
    constants and `ExternalTemplateLoadError`; existing exports preserved.
  - Docs/Skill sync — `skills/agent-lark-ui/SKILL.md` (39 lines, external
    route, flags/env, `TEMPLATE_NAME_CONFLICT`, `allow_input:false`,
    `MISSING_REQUIRED_EVIDENCE`), `test/skill-drift.test.mjs`, `README.md`,
    `docs/protocol.md`, `CHANGELOG.md` (`[Unreleased]` Slice 2 entry).
- **Out of scope (not performed)**: no dependency, version, registry, host
  service manager, `.env`, original-repo, tag, release, merge, or Gate approval
  changes; no 00-context..04-contract edits.
- **Frozen capsule**: `git diff --name-status origin/main -- specs/features/`
  shows only `M specs/features/scene-templates-and-external-loader/05-evidence.md`
  (zero diff for `00-context.md`..`04-contract.md`). `shasum -a 256
  specs/features/scene-templates-and-external-loader/04-contract.md` →
  `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4`.
- **Version/registry invariants**: `package.json`, `package-lock.json` root
  and `src/mcp-server.mjs` `MCP_SERVER_VERSION` remain `0.6.1`; sole runtime
  dependency remains `@larksuiteoapi/node-sdk: ^1.46.0`, no devDependencies;
  `shasum -a 256 ~/.loopx/registry.global.json` →
  `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`
  (byte-identical to baseline; untouched).

| Check | Command | Observed result | Status |
|---|---|---|---|
| Full test suite (UTC) | `TZ=UTC npm test` | exit `0`; `tests 699`, `suites 0`, `pass 699`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Full test suite (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | exit `0`; `tests 699`, `suites 0`, `pass 699`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Leak scan (staged Slice 2 tree) | `npm run check:leaks` | exit `0`; `check:leaks passed: 135 files scanned, 124 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | exit `0`; `agent-lark-ui-0.6.1.tgz`, `version: 0.6.1`, `64` files, `specs/` entries `0`; includes `src/templates/external-loader.mjs`, `src/templates/external-template.mjs`, `src/templates/strict-json.mjs` | PASS |
| LoopX doctor | repo-local `loopx-flow doctor` | exit `0`; 1 non-blocking environment warning (`branch_protection_check_v0` missing for `single_owner`, `reasons:["protection_missing"]`); `[i] Doctor 完成（1 项环境告警）` | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | repo-local `loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `affected: []`, `violations: []`; non-applicable L0 checks skipped for external target repo | PASS |
| Frozen 00-04 zero diff | `git diff --stat origin/main -- specs/.../0[0-4]-*.md` | empty output (zero diff); `git diff --name-status origin/main -- specs/features/scene-templates-and-external-loader/` only `M .../05-evidence.md` | PASS |
| Contract hash | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Version invariants | `package.json`, `package-lock.json`, `MCP_SERVER_VERSION` | all `0.6.1`; dependency set unchanged | PASS |

**Slice 2 tests added** (focused counts observed):
`test/strict-json.test.mjs` (12), `test/external-template-format.test.mjs`
(11), `test/external-template-compile.test.mjs` (14),
`test/security-external-template.test.mjs` (12, including source audit,
public exports, docs/SKILL sync and cross-surface secret/C0/C1 scrubbing),
`test/external-loader.test.mjs` (22, including FIFO/socket fail-closed,
symlink/traversal, 262144/262145 size boundary, directory caps, fd-only
bounded read audit, macOS residual-risk documentation),
`test/cli-external-template.test.mjs` (10),
`test/mcp-external-template.test.mjs` (7), `test/template-catalog.test.mjs`
(4), plus extended `test/skill-drift.test.mjs`.

These results were observed on the staged Slice 2 working tree before the
PR #10 commit; the exact pushed `headRefOid` is recorded in the PR #10 body
and the `worker_done` report (a file cannot contain its own commit object
hash). No merge, release, tag, or Gate approval is claimed.

### 5.5 PR #10 Round 1 exact-head review fixes (F1–F4)

Codex Round 1 exact-head review of `0a0965294bb833e609a07ef180e4011dd142c91c`
(`#issuecomment-7825837944`) returned `REQUEST_CHANGES` with four findings.
All four were closed via strict TDD: regression assertions were added first
and observed red, then the implementation/docs fixes were applied and observed
green.

- **F1 [P1] — benign `.` path segments rejected**: `rejectTraversal` in
  `src/templates/external-loader.mjs` now rejects only `..` segments (plus
  existing NUL/C0/DEL control, canonical-root, `path.relative` containment,
  `lstatSync`, single fd open, and symlink/escape defenses). Benign relative
  paths such as `./t.json`, `./templates`, and `AGENT_LARK_TEMPLATES_DIR=./templates`
  load successfully through the loader and CLI; `..` traversal remains
  `TEMPLATE_PATH_UNSAFE`. Tests: `test/external-loader.test.mjs` benign-dot
  positive/traversal-negative test (existing bad list updated) and
  `test/cli-external-template.test.mjs` relative flags/env subprocess test.
- **F2 [P1] — wrong `string_list` default `max_length`**:
  `validateExternalDeclaration` now defaults `string_list.max_length` to the
  locked `200` (string remains `2000`), fixing both runtime validation and
  generated `getSchema().json_schema.properties.<field>.items.maxLength`.
  Regression tests in `test/external-template-format.test.mjs` (normalized
  defaults) and `test/external-template-compile.test.mjs` (200 accepted,
  201 rejected as `INVALID_LENGTH`/`must be at most 200 characters`, schema
  `items.maxLength=200`, string default `2000`, explicit `max_length: 2000`
  accepted with schema/validation at 2000 boundary).
- **F3 [P2] — post-sanitization protocol failure code**:
  `compileWithPrepared` now returns `TEMPLATE_COMPILE_ERROR` (top-level and
  scrubbed error entry `$`) when post-sanitization `validateDecisionRequest`
  fails, matching REQ-STL-011 and the other post-sanitize branches. Regression
  test in `test/external-template-compile.test.mjs` using
  `compile(exampleInput(), { secrets: ['approval'] })` asserts
  `TEMPLATE_COMPILE_ERROR` and no secret echo.
- **F4 [P3] — README overstatement**: `README.md` now states the implemented
  path rejection accurately — NUL/C0/DEL controls (U+0000–U+001F, U+007F),
  `..` segments/path escapes, final leaf/root/candidate symlinks,
  FIFOs/devices/sockets, and `*.json` directories; benign `.` segments are
  allowed; intermediate symlinks in an explicit file's parent path are
  canonicalized via `realpathSync(path.dirname(...))` rather than rejected;
  and C1 controls (U+0080–U+009F) are not rejected as path characters.
  `test/security-external-template.test.mjs` docs sync test locks these
  assertions.

Clean-tree verification observed after the fixes (fix commit `5c4e999`, before
the evidence-only commit; final pushed `headRefOid` is recorded in PR #10 body
and the `worker_done` report):

| Check | Command | Observed result | Status |
|---|---|---|---|
| Full test suite (UTC) | `TZ=UTC npm test` | exit `0`; `tests 704`, `suites 0`, `pass 704`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Full test suite (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | exit `0`; `tests 704`, `suites 0`, `pass 704`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0` | PASS |
| Leak scan | `npm run check:leaks` | exit `0`; `check:leaks passed: 135 files scanned, 135 tracked, 0 findings` | PASS |
| Pack contents | `npm pack --dry-run --json` | exit `0`; `agent-lark-ui-0.6.1.tgz`, `version: 0.6.1`, `64` files, `specs/` entries `0`; includes `external-loader.mjs`, `external-template.mjs`, `strict-json.mjs` | PASS |
| LoopX doctor | repo-local `loopx-flow doctor` | exit `0`; 1 non-blocking `branch_protection_check_v0` warning; `[i] Doctor 完成（1 项环境告警）` | PASS (exit 0, warning noted) |
| LoopX L0 pre-review | repo-local `loopx-flow pre-review --l0-only --json` | exit `0`; `ok: true`, `status: "passed"`, `affected: ["packaging-and-onboarding"]`, `violations: []` | PASS |
| Frozen 00-04 zero diff | `git diff --stat origin/main -- specs/.../0[0-4]-*.md` | empty output; contract SHA-256 `d8d084a62e7bf0ece7abfc5db5d431bb2ee2c9e7b6b1b06966e579090c11c0c4` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Version/dependency invariants | `package.json`, `package-lock.json`, `MCP_SERVER_VERSION` | `0.6.1` all; sole dependency `@larksuiteoapi/node-sdk ^1.46.0`, no devDependencies | PASS |
| Skill references | runtime comparison vs `getTemplate(...).getSchema()` | `pr-review`, `contract-change`, `tech-decision` references byte-identical | PASS |

No merge, release, tag, Gate approval, dependency/version change, or registry
write was performed.
