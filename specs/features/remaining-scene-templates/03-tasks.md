# 03 — Implementation Tasks (TDD Plan)

- **Feature**: `remaining-scene-templates`
- **Status**: DRAFT — **NOT STARTED** (requires Gate 1 human approval of
  `04-contract.md`; do not implement before approval)
- **Anchors**: `REQ-RST-001..012`, `AC-01..AC-24`, `ADR-RST-001..014`
- **Test runner**: `node --test` via `npm test`; all tasks follow RED → GREEN →
  REFACTOR and keep existing tests green (except explicitly listed intentional
  built-in list expectation updates).

## Execution rules

1. **Gate 0 (this Phase 0 PR)**: only the six capsule files exist; no
   production code in this PR.
2. **Gate 1**: Implementation begins only after a human approves
   `04-contract.md` and binds the LoopX goal
   (`PENDING-GATE1-REGISTRATION` currently). Do not self-approve.
3. Every task writes failing tests first (confirm failure output), implements
   the minimal change, reruns focused tests then `npm test`.
4. Never use `eval`, `new Function`, dynamic `import`, `vm`, child processes,
   or user-supplied `RegExp` in template code. Use Node built-ins only; do not
   change `package.json` dependencies or version.
5. Never leak absolute paths, raw env values, raw unknown input keys, raw
   secrets, or file contents in errors/diagnostics. All new error messages are
   single-line and scrubbed.
6. Each task lists exact write scope; do not touch files outside it without
   updating the task/contract through review.
7. **Slice 2 must not begin until Slice 1 tasks `S1-T1`..`S1-T4` are complete
   and Slice 1 verification is green** (no earlier parallel start; locked
   dependency).
8. All template inputs/static strings use the domain-separated sanitizer
   BEFORE validation: configured secrets (`scrubConfiguredSecrets`, exact +
   mixed-case/percent/`+` variants) are always scrubbed FIRST. Built-in
   generic regexes (Bearer/assignment) run only in free-text/diagnostic
   domains. URL-domain preservation applies ONLY to schema-confirmed URL
   fields (`decision.url`, `operation.url`, `release.url`) or values parsing
   as valid `http://`/`https://` URLs, and it strips userinfo, sensitive query
   parameters and sensitive `#fragment` parameters (recursively for nested
   http(s) redirect URL parameter values); ANY value that is not a valid
   `http://`/`https://` URL falls back to the full free-text pipeline.
   `$schema`/`$id` are configured-only structural literals. All rendered
   outputs, descriptors, schemas, dry-run/live-send payloads, errors and
   diagnostics are domain-sanitized and C0/C1-normalized at template and
   CLI/MCP outward boundaries. `sanitizeTemplateDiagnostic`
   single-line-normalizes every `why`/`hint`/stderr message (configured-first,
   all C0/C1→space, ≤300 chars).
9. Locked duplicate-name error codes: `DUPLICATE_ALTERNATIVE_NAME` on
   `execution-blocked.unblock_options[i].name` and
   `resource-coordination.allocation_options[i].name`;
   `DUPLICATE_GATE_NAME` on `release-approval.verification_gates[i].name`;
   `DUPLICATE_CHOICE_LABEL` on `info-request.candidate_choices[i].label`.
   All fail `INVALID_TEMPLATE_INPUT` (never missing-evidence entries).

## Baseline (from Phase 0 evidence)

- `origin/main` @ `ec5778d24f39ce74cffe1febab776cd0f48cef6d` (`v0.7.0`)
- `TZ=UTC npm test`: 704 pass / 0 fail; `TZ=Asia/Shanghai npm test`: 704 pass / 0 fail
- `npm run check:leaks`: 0 findings
- `npm pack --dry-run --json`: 0 `specs/` entries
- Registry SHA-256 before Phase 0: `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`

---

# Slice 1 — High-urgency engineering operations templates
(`execution-blocked`, `risk-authorization`, `release-approval`)

**Slice write scope**:
`src/templates/execution-blocked.mjs`, `src/templates/risk-authorization.mjs`,
`src/templates/release-approval.mjs`, `src/templates/index.mjs`,
`src/index.mjs`, `src/decision-send.mjs` (usage text only),
`src/mcp-server.mjs` (no functional change; descriptor content grows),
`skills/agent-lark-ui/SKILL.md` (Slice 1 rows; final rewrite in Slice 2),
`skills/agent-lark-ui/references/{execution-blocked,risk-authorization,release-approval}.json`,
`examples/{execution-blocked,risk-authorization,release-approval}-request.json`,
`README.md`, `docs/protocol.md`, `CHANGELOG.md`,
`test/execution-blocked-template.test.mjs`,
`test/risk-authorization-template.test.mjs`,
`test/release-approval-template.test.mjs`,
`test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
`test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`,
`test/examples.test.mjs`,
**plus the five existing test files that hardcode the three-name built-in
list** (intentional list-expectation updates only; every other assertion
stays intact): `test/templates-pr-review.test.mjs`,
`test/template-catalog.test.mjs`, `test/mcp-external-template.test.mjs`,
`test/review-round1.test.mjs`, `test/review-round2.test.mjs`
(new/updated tests).

**Slice gate**: AC-01..AC-14, AC-19, AC-20; full `npm test`,
`npm run check:leaks`, pack dry run, and code review approve Slice 1 before
merge.

## S1-T1 — `execution-blocked` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-001
- **ACs**: AC-01, AC-02, AC-03, AC-13, AC-14
- **Depends on**: Gate 1 approval
- **Write scope**: `src/templates/execution-blocked.mjs`,
  `test/execution-blocked-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] required evidence validation: missing `request_id`/`source_bot`/
    `decision`/`blocker_summary`/`blocked_stage`/`root_cause`/`impact`/
    `attempted_steps`/`unblock_options`/`recommended_option` each produce one
    `missing` entry `{field, why, hint}` under `MISSING_REQUIRED_EVIDENCE`;
    blank/over-limit/control-char/wrong-type required values map the same way;
  - [ ] `recommended_option` mismatch → missing entry on
    `recommended_option` with self-healing hint; duplicate trimmed
    `unblock_options[].name` → `INVALID_TEMPLATE_INPUT` error
    `{field:'unblock_options[i].name', code:'DUPLICATE_ALTERNATIVE_NAME'}`;
  - [ ] unknown top-level key → `UNKNOWN_FIELD` at `'$'` with zero raw key
    echo; nested unknown keys in `decision`/`unblock_options[i]` rejected at
    containing path; `__proto__`/`constructor`/`prototype` at any depth →
    `FORBIDDEN_KEY`; sparse arrays → `SPARSE_ARRAY`;
  - [ ] sanitizer integration: free-text inputs scrubbed configured-first
    before validation; `decision.url` passes structured URL domain (clean URL
    preserved; `#access_token=`/`user:pass@`/sensitive query stripped);
    diagnostics scrubbed; success payload outward-sanitized;
  - [ ] compile: default options applied when omitted; explicit `options`
    validated 2–4; `allow_input` defaults `false`; subject binding
    `execution-blocked:<decision.id>` (+ optional revision); blocks match the
    §4.3 order; card header `[Execution Blocked · <source_bot>]`;
    `getSchema()` deep copies and minimal example compiles `ok:true`;
  - [ ] comparison-table aggregate length limit: an `unblock_options` option
    whose `pros`/`cons` joined cells exceed 10,000 chars total
    (`prosCell.length + consCell.length > 10_000` at max-length inputs —
    per-cell ~5,029 chars stays below `MAX_CELL_TEXT_LENGTH = 10_000`, so
    `TableSpec` per-cell validation does NOT fire) → `INVALID_TEMPLATE_INPUT`
    `{field:'unblock_options', code:'INVALID_LENGTH'}` at **input
    validation** stage — not at compile stage, not silently truncated;
  - [ ] input object never mutated; `source_bot` own-property precedence over
    `source_agent` alias.
- [ ] **GREEN — implement** `src/templates/execution-blocked.mjs` mirroring
  `tech-decision.mjs` structure: constants/defaults, `sanitizeInput`,
  `scanForbiddenKeys`, `checkSparseArray`, required/optional validators,
  `validateInternal`, `sanitizeDiagnostics`, `compileExecutionBlockedInput`,
  `buildBlocks`, `buildCard`, `EXECUTION_BLOCKED_JSON_SCHEMA`,
  `EXECUTION_BLOCKED_MINIMAL_EXAMPLE`, safe-example repair via
  `example-safe.mjs`, `getExecutionBlockedSchema`, frozen
  `executionBlockedTemplate`.
- [ ] **REFACTOR**: run focused tests + `npm test` green.

## S1-T2 — `risk-authorization` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-002
- **ACs**: AC-04, AC-05, AC-13, AC-14
- **Depends on**: Gate 1 approval
- **Write scope**: `src/templates/risk-authorization.mjs`,
  `test/risk-authorization-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] required evidence: `operation` object with `id`/`title`/`summary`,
    `target_scope`, `risk_level`, `blast_radius`, `rollback_plan`,
    `compliance_ref`; `risk_level` outside `low|medium|high|critical` → missing
    entry on `risk_level` with hint `Use one of low, medium, high, critical.`;
  - [ ] optional evidence (`compliance_notes`, `expected_result`,
    `not_executing_consequence`, `mitigations`, `constraints`, `risks`,
    `evidence_markdown`, `images`, `tables`, `options`, common fields)
    validated; unknown/forbidden/sparse handling identical to S1-T1;
  - [ ] sanitizer integration identical to S1-T1 (incl. `operation.url` URL
    domain);
  - [ ] compile: default options `[approve_scoped, deny_operation,
    defer_decision]`; subject binding `risk-authorization:<operation.id>`;
    blocks match §5.3 order; header `[Risk Authorization · <source_bot>]`;
    `getSchema()` + minimal example compile `ok:true`;
  - [ ] input never mutated; alias precedence locked.
- [ ] **GREEN — implement** `src/templates/risk-authorization.mjs` mirroring
  S1-T1 structure with the §5 field contract.
- [ ] **REFACTOR**: focused tests + `npm test` green.

## S1-T3 — `release-approval` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-003
- **ACs**: AC-06, AC-07, AC-13, AC-14
- **Depends on**: Gate 1 approval
- **Write scope**: `src/templates/release-approval.mjs`,
  `test/release-approval-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] required evidence: `release` object (`project` pattern,
    `version` pattern, `title`, hex `revision`, `summary`),
    `verification_gates` 2–8 with unique names and `status ∈
    {pass,fail,pending}` (wrong status → missing entry on
    `verification_gates[i].status`), `rollout_plan`, `breaking_changes`;
    duplicate gate names → `INVALID_TEMPLATE_INPUT`
    `{field:'verification_gates[i].name', code:'DUPLICATE_GATE_NAME'}`;
  - [ ] optional evidence (`unresolved_issues`, `rollback_plan`,
    `acceptance_evidence`, `constraints`, `risks`, `evidence_markdown`,
    `images`, `tables`, `options`, common fields);
  - [ ] sanitizer integration identical to S1-T1 (incl. `release.url` URL
    domain);
  - [ ] compile: default options `[approve_release, hold_release,
    rollback_release]`; subject binding `release:<project>@<version>` +
    `subject_revision = release.revision` always set; gates table with
    localized status column; blocks match §6.3 order; header
    `[Release Approval · <source_bot>]`; `getSchema()` + minimal example
    compile `ok:true`;
  - [ ] input never mutated; alias precedence locked.
- [ ] **GREEN — implement** `src/templates/release-approval.mjs` mirroring
  S1-T1 structure with the §6 field contract (closest sibling:
  `contract-change.mjs` for identity + hex revision).
- [ ] **REFACTOR**: focused tests + `npm test` green.

## S1-T4 — Registry, CLI, MCP, Skill, docs, examples integration (Slice 1)

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-004, REQ-RST-005, REQ-RST-006, REQ-RST-009 (Slice 1 portion), REQ-RST-010 (Slice 1 portion), REQ-RST-011 (cross-cutting), REQ-RST-012 (cross-cutting)
- **ACs**: AC-08, AC-09, AC-10, AC-15, AC-16, AC-17, AC-18
- **Depends on**: S1-T1, S1-T2, S1-T3
- **Write scope**: `src/templates/index.mjs`, `src/index.mjs`,
  `src/decision-send.mjs` (usage text for the first three new templates),
  `src/mcp-server.mjs` (descriptor guidance for the first three new
  templates),
  `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/{execution-blocked,risk-authorization,release-approval}.json`,
  `examples/{execution-blocked,risk-authorization,release-approval}-request.json`,
  `README.md`, `docs/protocol.md`, `CHANGELOG.md`,
  `test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`,
  `test/examples.test.mjs`,
  **plus intentional built-in list updates in**
  `test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`,
  `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`,
  `test/review-round2.test.mjs` (three-name → six-name expectations only)

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] registry: `BUILTIN_TEMPLATE_NAMES` = six sorted names;
    `listTemplates()` returns six; `registerTemplate()` duplicate of any
    built-in throws `TemplateRegistryError` with `.code='TEMPLATE_NAME_CONFLICT'`;
    `createTemplateCatalog()` external overlay colliding with any of the six
    throws the same;
  - [ ] CLI: `--list-templates` lists six sorted descriptors;
    `--template execution-blocked --schema` prints schema; unknown template
    keeps `UNKNOWN_TEMPLATE` + sorted `available_templates`, exit 2;
    compile dry-run works for all three;
  - [ ] MCP: `list_decision_templates` returns six descriptors with
    `source:'builtin'`; `get_decision_template_schema` resolves all three;
    `send_decision_card` compiles all three;
  - [ ] Skill drift: `SKILL.md` within 35–50 lines, required tokens include
    the three new reference paths + `--template <name> --schema` routes;
    references deep-equal runtime `getSchema()`;
  - [ ] examples: all three example JSON files compile `ok:true`;
  - [ ] five existing hardcoded-list test files updated to the six-name
    expectations (`templates-pr-review`, `template-catalog`,
    `mcp-external-template`, `review-round1`, `review-round2`); all other
    assertions in those files stay intact.
- [ ] **GREEN — implement**: register the three templates in
  `src/templates/index.mjs`; re-export from `src/index.mjs`; update usage
  text and MCP descriptor guidance; generate reference JSON from
  `getSchema()`; add examples; update drift test tokens; update docs;
  update the five existing test files' built-in list expectations.
- [ ] **REFACTOR**: `npm test` green; intentional built-in list expectation
  updates reviewed.

## S1-T5 — Slice 1 verification & review gate

- **Status**: [ ] Not started
- **ACs**: AC-19, AC-20
- **Depends on**: S1-T1..S1-T4

- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green
- [ ] `npm run check:leaks` 0 findings
- [ ] `npm pack --dry-run --json` 0 `specs/` entries
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations
- [ ] registry SHA-256 unchanged
- [ ] code review approve Slice 1 before merge

---

# Slice 2 — Collaboration & coordination templates + final docs/SKILL sync
(`info-request`, `resource-coordination`)

**Slice write scope**:
`src/templates/info-request.mjs`, `src/templates/resource-coordination.mjs`,
`src/templates/index.mjs`, `src/index.mjs`,
`src/decision-send.mjs` (final usage-text sync),
`src/mcp-server.mjs` (final descriptor-guidance sync),
`skills/agent-lark-ui/SKILL.md` (final rewrite for all five),
`skills/agent-lark-ui/references/{info-request,resource-coordination}.json`,
`examples/{info-request,resource-coordination}-request.json`,
`README.md`, `docs/protocol.md`, `CHANGELOG.md`,
`test/info-request-template.test.mjs`,
`test/resource-coordination-template.test.mjs`,
`test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
`test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`,
`test/examples.test.mjs`,
**plus the five existing test files that hardcode the three-name built-in
list** (intentional list-expectation updates only; every other assertion
stays intact): `test/templates-pr-review.test.mjs`,
`test/template-catalog.test.mjs`, `test/mcp-external-template.test.mjs`,
`test/review-round1.test.mjs`, `test/review-round2.test.mjs`.

**Slice gate**: AC-11, AC-12, AC-13, AC-14, AC-21, AC-22, AC-23, AC-24;
full `npm test`, `npm run check:leaks`, pack dry run, and code review approve
Slice 2 before merge.

## S2-T1 — `info-request` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-007
- **ACs**: AC-11, AC-13, AC-14
- **Depends on**: Gate 1 approval; Slice 1 green
- **Write scope**: `src/templates/info-request.mjs`,
  `test/info-request-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] required evidence: `decision` object, `question`, `missing_context`,
    `usage_purpose`, `candidate_choices` (2–8 objects with unique trimmed
    `label` 1–200 and `when` 1–1000); duplicate labels →
    `INVALID_TEMPLATE_INPUT` `{field:'candidate_choices[i].label',
    code:'DUPLICATE_CHOICE_LABEL'}`;
  - [ ] optional evidence (`existing_info`, `default_assumption`,
    `evidence_markdown`, `images`, `tables`, `options`, common fields);
  - [ ] **Path 1 lock**: default `allow_input` is `false`; with defaults,
    compiled request has `allow_input:false` and no remark form; explicit
    `allow_input:true` is honored; default options are
    `[choose_option_1, choose_option_2, reply_in_chat]`;
  - [ ] sanitizer integration identical to S1-T1 (incl. `decision.url` URL
    domain);
  - [ ] compile: subject binding `info-request:<decision.id>`; blocks match
    §7.3 order (candidate-choice callout lines `- **<label>**：<when>`);
    header `[Info Request · <source_bot>]`; `getSchema()` + minimal example
    compile `ok:true`;
  - [ ] input never mutated; alias precedence locked.
- [ ] **GREEN — implement** `src/templates/info-request.mjs` mirroring S1-T1
  structure with the §7 field contract.
- [ ] **REFACTOR**: focused tests + `npm test` green.

## S2-T2 — `resource-coordination` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-008
- **ACs**: AC-12, AC-13, AC-14
- **Depends on**: Gate 1 approval; Slice 1 green
- **Write scope**: `src/templates/resource-coordination.mjs`,
  `test/resource-coordination-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] required evidence: `decision` object, `requested_resource`,
    `owning_team`, `urgency_note`, `impact_scope`, `allocation_options`
    (2–8 objects with unique trimmed `name`, required `pros`/`cons` 1–10
    items each 1–500, optional `summary`/`risk`); duplicate names →
    `INVALID_TEMPLATE_INPUT` `{field:'allocation_options[i].name',
    code:'DUPLICATE_ALLOCATION_NAME'}`;
  - [ ] optional evidence (`fallback_plan`, `wait_queue`, `constraints`,
    `risks`, `evidence_markdown`, `images`, `tables`, `options`, common
    fields);
  - [ ] sanitizer integration identical to S1-T1 (incl. `decision.url` URL
    domain);
  - [ ] compile: default options `[approve_allocation, propose_alternative,
    defer_allocation]`; subject binding
    `resource-coordination:<decision.id>`; allocation comparison table;
    blocks match §8.3 order; header `[Resource Coordination · <source_bot>]`;
    `getSchema()` + minimal example compile `ok:true`;
  - [ ] comparison-table aggregate length limit: an `allocation_options`
    option whose `pros`/`cons` joined cells exceed 10,000 chars total
    (`prosCell.length + consCell.length > 10_000` at max-length inputs —
    per-cell ~5,029 chars stays below `MAX_CELL_TEXT_LENGTH = 10_000`, so
    `TableSpec` per-cell validation does NOT fire) → `INVALID_TEMPLATE_INPUT`
    `{field:'allocation_options', code:'INVALID_LENGTH'}` at **input
    validation** stage — not at compile stage, not silently truncated;
  - [ ] input never mutated; alias precedence locked.
- [ ] **GREEN — implement** `src/templates/resource-coordination.mjs`
  mirroring S1-T1 structure with the §8 field contract.
- [ ] **REFACTOR**: focused tests + `npm test` green.

## S2-T3 — Final registry, CLI, MCP, Skill/docs sync for all five templates

- **Status**: [ ] Not started
- **Requirements**: REQ-RST-004, REQ-RST-005, REQ-RST-006 (final sync), REQ-RST-009, REQ-RST-010
- **ACs**: AC-08, AC-09, AC-10, AC-15, AC-16, AC-17, AC-18, AC-21, AC-22,
  AC-23
- **Depends on**: S2-T1, S2-T2; Slice 1 green
- **Write scope**: `src/templates/index.mjs`, `src/index.mjs`,
  `src/decision-send.mjs` (final usage-text sync covering all five new
  templates), `src/mcp-server.mjs` (final descriptor-guidance sync covering
  all five new templates),
  `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/{info-request,resource-coordination}.json`,
  `examples/{info-request,resource-coordination}-request.json`,
  `README.md`, `docs/protocol.md`, `CHANGELOG.md`,
  `test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`,
  `test/examples.test.mjs`,
  **plus intentional built-in list updates in**
  `test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`,
  `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`,
  `test/review-round2.test.mjs` (six-name → eight-name expectations only)

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] registry: `BUILTIN_TEMPLATE_NAMES` = eight sorted names;
    `listTemplates()` returns eight; collision protection covers all eight;
  - [ ] CLI: `--list-templates` lists eight; schema/dry-run resolve all five;
  - [ ] MCP: descriptors and `available_templates` list eight;
  - [ ] Skill drift: `SKILL.md` within 35–50 lines with all eight reference
    paths + route tokens; all eight references deep-equal runtime
    `getSchema()`;
  - [ ] examples: both new example JSON files compile `ok:true`;
  - [ ] five existing hardcoded-list test files updated to the eight-name
    expectations (`templates-pr-review`, `template-catalog`,
    `mcp-external-template`, `review-round1`, `review-round2`); all other
    assertions stay intact.
- [ ] **GREEN — implement**: register the two templates; final `SKILL.md`
  rewrite covering all eight templates within the line bound; final usage-text
  and MCP descriptor-guidance sync covering all five new templates; generate
  the two new references; add examples; update docs; update the five existing
  test files' built-in list expectations to eight names.
- [ ] **REFACTOR**: `npm test` green.

## S2-T4 — Slice 2 verification & review gate

- **Status**: [ ] Not started
- **ACs**: AC-24
- **Depends on**: S2-T1..S2-T3

- [ ] `TZ=UTC npm test` and `TZ=Asia/Shanghai npm test` full green
- [ ] `npm run check:leaks` 0 findings
- [ ] `npm pack --dry-run --json` 0 `specs/` entries
- [ ] `loopx-flow doctor` exit 0; `loopx-flow pre-review --l0-only --json`
  exit 0, 0 violations
- [ ] registry SHA-256 unchanged
- [ ] code review approve Slice 2 before merge

---

## Traceability summary

| Task | Requirements | ACs |
|---|---|---|
| S1-T1 | REQ-RST-001 | AC-01..AC-03, AC-13, AC-14 |
| S1-T2 | REQ-RST-002 | AC-04, AC-05, AC-13, AC-14 |
| S1-T3 | REQ-RST-003 | AC-06, AC-07, AC-13, AC-14 |
| S1-T4 | REQ-RST-004..006, REQ-RST-009 (Slice 1 portion), REQ-RST-010 (Slice 1 portion), REQ-RST-011 (cross-cutting), REQ-RST-012 (cross-cutting) | AC-08..AC-10, AC-15..AC-18 |
| S1-T5 | — | AC-19, AC-20 |
| S2-T1 | REQ-RST-007 | AC-11, AC-13, AC-14 |
| S2-T2 | REQ-RST-008 | AC-12, AC-13, AC-14 |
| S2-T3 | REQ-RST-004..006 (final sync), REQ-RST-009, REQ-RST-010 | AC-08..AC-10, AC-15..AC-18, AC-21..AC-23 |
| S2-T4 | — | AC-24 |

**Cross-cutting requirements (no single owning task; enforced by every
template task and both verification gates):**

- **REQ-RST-011** (shared sanitizer reuse with zero regressions) is a
  binding invariant of S1-T1..T3, S2-T1, S2-T2 (each template module must
  route all inputs/outputs/diagnostics through `src/templates/sanitize.mjs`
  and build minimal examples via `src/templates/example-safe.mjs`) and is
  verified by AC-13/AC-14 in both slice gates.
- **REQ-RST-012** (backward compatibility, packaging & Phase 0 discipline)
  is a binding invariant of S1-T4, S2-T3 (existing outputs byte-compatible,
  packaging clean) and is verified by AC-19/AC-24 plus the leak scan and
  pack dry-run in both slice gates.
