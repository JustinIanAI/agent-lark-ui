# 03 — Implementation Tasks (TDD Plan)

- **Feature**: `scene-templates-and-external-loader`
- **Status**: DRAFT — **NOT STARTED** (requires Gate 1 human approval of
  `04-contract.md`; do not implement before approval)
- **Anchors**: `REQ-STL-001..022`, `AC-01..AC-28`, `ADR-STL-001..015`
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
   or user-supplied `RegExp` in template loading/compilation code. Use Node
   built-ins only; do not change `package.json` dependencies or version.
5. Never leak absolute paths, raw env values, raw unknown input keys, raw
   secrets, or file contents in errors/diagnostics. All new error messages are
   single-line and scrubbed.
6. Each task lists exact write scope; do not touch files outside it without
   updating the task/contract through review.
7. Both slices are independently reviewable. Slice 2 stacks on Slice 1 and must
   not begin before Slice 1 tasks `S1-T1`..`S1-T5` are complete or explicitly
   approved for parallel work after `S1-T3` establishes `BUILTIN_TEMPLATE_NAMES`.

## Baseline (from Phase 0 evidence)

- `origin/main` @ `89f670bf621644acbc282c9d232226fd5a532462` (`v0.6.1`)
- `npm test`: 549 pass / 0 fail
- `npm run check:leaks`: 104 files scanned, 0 findings
- `npm pack --dry-run --json`: 53 files, 0 `specs/` entries

---

# Slice 1 — Built-in PRD v2 scene templates (`contract-change`, `tech-decision`)

**Slice write scope**:
`src/templates/contract-change.mjs`, `src/templates/tech-decision.mjs`,
`src/templates/index.mjs`, `src/index.mjs`, `src/decision-send.mjs`,
`src/mcp-server.mjs`, `skills/agent-lark-ui/SKILL.md`,
`skills/agent-lark-ui/references/contract-change.json`,
`skills/agent-lark-ui/references/tech-decision.json`,
`examples/contract-change-request.json`, `examples/tech-decision-request.json`,
`README.md`, `docs/protocol.md`, `CHANGELOG.md`, `test/contract-change-template.test.mjs`,
`test/tech-decision-template.test.mjs`, `test/template-registry.test.mjs`,
`test/cli-template.test.mjs`, `test/mcp-server.test.mjs`,
`test/skill-drift.test.mjs`, `test/examples.test.mjs` (new/updated tests).

**Slice gate**: AC-01..AC-08, AC-22 (Slice 1 portion), AC-24 (built-in
portion), AC-25 (built-in portion), AC-28; full `npm test`, `npm run
check:leaks`, pack dry run, and code review approve Slice 1 before merge.

## S1-T1 — `contract-change` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-001, REQ-STL-021, REQ-STL-022
- **ACs**: AC-01, AC-02, AC-22 (pr-review unaffected), AC-24, AC-25
- **Depends on**: Gate 1 approval
- **Write scope**: `src/templates/contract-change.mjs`,
  `src/index.mjs` (add exports only),
  `test/contract-change-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] module exports: `CONTRACT_CHANGE_TEMPLATE === 'contract-change'`,
    `CONTRACT_CHANGE_SCHEMA_VERSION === '1.0'`, frozen
    `DEFAULT_CONTRACT_CHANGE_OPTIONS` (3 options: approve primary, revise
    default, reject danger), `CONTRACT_CHANGE_JSON_SCHEMA`,
    `CONTRACT_CHANGE_MINIMAL_EXAMPLE`, `contractChangeTemplate`,
    `validateContractChangeInput`, `assertValidContractChangeInput` (if
    exported), `compileContractChangeInput`, `getContractChangeSchema`;
  - [ ] registry-contract shape: frozen template `{name, version, description,
    validate, compile, getSchema}`; `getSchema()` deep copy (mutating result
    does not change later calls); `minimal_example` compiles `ok:true`; schema
    has `additionalProperties:false`, required `request_id`, `contract`,
    `locked_decisions`, `scope_impact`, `anyOf` source_bot/source_agent, patterns
    and limits matching ADR-STL-002/003;
  - [ ] required evidence self-healing: each of `request_id`, `source_bot`
    (`source_agent` alias works), `contract`,
    `contract.project`, `contract.feature`, `contract.title`,
    `contract.revision`, `locked_decisions`, `scope_impact` missing or
    blank/wrong-type/over-limit/invalid-control yields
    `MISSING_REQUIRED_EVIDENCE` with `template:'contract-change'` and
    `missing[]` `{field, why, hint}` entries pointing at the exact nested field
    (e.g. `contract.revision`);
  - [ ] `source_agent` alias maps to `source_bot`; `source_bot` wins when both
    present (or explicit rule tested consistently); both missing → missing
    `source_bot`;
  - [ ] validation failure on optional/unknown fields: unknown top-level key →
    `INVALID_TEMPLATE_INPUT` `errors[]` with `UNKNOWN_FIELD`; unknown nested
    `contract` key → error; sparse arrays (`breaking_changes`, `risks`,
    `images`, `tables`, `options`) → `SPARSE_ARRAY`; wrong optional types/too
    many items/over-length/blank items/bad `contract.url`/bad `options` → errors
    structured, no crash;
  - [ ] missing + errors combined returns `MISSING_REQUIRED_EVIDENCE` with both
    `missing` and `errors` (matching `pr-review` convention);
  - [ ] valid compile mapping: `kind:'approval'`, `allow_input` default `false`
    (explicit `true` honored), `subject_id =
    contract:<project>:<feature>`, `subject_revision = contract.revision`,
    `source_bot`, `request_id`, `title` truncated ≤200 as
    `project/feature: title`, `summary = locked_decisions`, default options and
    custom options preserved/normalized, optional `goal_id`/`item_id`/
    `urgency`/`expires_at`/`images`/`tables` passed through;
  - [ ] blocks order and content per design §4.3: summary, info callout
    `范围与影响`, warning callouts `破坏性变更` / `风险提示` only when
    non-empty with bullet lines, `回滚预案` info callout when present,
    `查看完整证据` collapsible (`expanded:false`) when present with chunking
    > boundary (use `MAX_BLOCK_MARKDOWN - 256`), image blocks, extra table
    blocks, final `actions` block containing normalized request;
  - [ ] long markdown chunking keeps every block valid and never splits a
    surrogate pair; over-cap block count fails closed with structured
    `TEMPLATE_COMPILE_ERROR`/error (no truncation);
  - [ ] compile output passes `validateDecisionRequest`, `validateBlocks`,
    `renderBlocksToElements`; card schema `'2.0'`, config
    `{wide_screen_mode:true, update_multi:true}`, header title
    `[Contract Change · <source_bot>] <title>` ≤200, header template from
    `headerTemplateFor` (approval orange, critical red);
  - [ ] input object is not mutated; compile is deterministic across repeated
    calls; `assertValidContractChangeInput` throws
    `TemplateValidationError`-compatible error with `result` on invalid input
    and returns validation result on valid input;
  - [ ] `validate()` returns success shape without card building on valid input
    and same failure envelopes on invalid input;
  - [ ] controls: multiline fields permit `\n`/`\t` and normalize CRLF/CR→LF
    (or reject CR per slice-consistent implementation — tests lock behavior per
    ADR-STL-012), reject other C0/C1; single-line `contract.title`/`revision`/
    `path`/project/feature reject all C0/C1.
- [ ] Run focused test file; capture failing output as RED evidence in PR/notes.
- [ ] **GREEN — implement** `src/templates/contract-change.mjs` following
  `src/templates/pr-review.mjs` pattern and design §4. Export from
  `src/index.mjs` (no other index changes).
- [ ] **REFACTOR**: share local helpers only where already available; do not
  alter `pr-review.mjs`.
- [ ] Run `node --test test/contract-change-template.test.mjs
  test/templates-pr-review.test.mjs` and `npm test` — all pass.

## S1-T2 — `tech-decision` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-002, REQ-STL-021, REQ-STL-022
- **ACs**: AC-03, AC-04, AC-22 (pr-review unaffected), AC-24, AC-25
- **Depends on**: Gate 1 approval (can run in parallel with S1-T1)
- **Write scope**: `src/templates/tech-decision.mjs`,
  `src/index.mjs` (add exports only),
  `test/tech-decision-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] module exports: `TECH_DECISION_TEMPLATE === 'tech-decision'`,
    `TECH_DECISION_SCHEMA_VERSION === '1.0'`, frozen
    `DEFAULT_TECH_DECISION_OPTIONS` (approve primary, revise default, reject
    danger), `TECH_DECISION_JSON_SCHEMA`, `TECH_DECISION_MINIMAL_EXAMPLE`,
    `techDecisionTemplate`, `validateTechDecisionInput`,
    `assertValidTechDecisionInput`, `compileTechDecisionInput`,
    `getTechDecisionSchema`;
  - [ ] schema shape/limits per design §5.1/§5.4; `getSchema()` defensive deep
    copy; `minimal_example` compiles `ok:true`;
  - [ ] required evidence and self-healing `missing[]` entries for
    `request_id`, `source_bot`, `decision`, `decision.id`, `decision.title`,
    `problem_statement`, `alternatives` (absent, non-array, `<2`, `>8`),
    `alternatives[i].name`, `.pros` (missing/empty/non-array), `.cons`,
    `recommended_option`, `recommendation_rationale`, `reversibility`; nested
    field paths exact;
  - [ ] alternative rules: trimmed unique names; duplicate name error
    `DUPLICATE_ALTERNATIVE_NAME` or documented code; `pros`/`cons` each 1–10
    strings each 1–500; optional `summary` 1–1000, `cost` 1–500, `risk` 1–500;
    unknown keys inside `decision` or `alternatives[i]` rejected; sparse
    `alternatives`/`pros`/`cons` rejected; wrong types/over-length/blank items
    structured errors;
  - [ ] `recommended_option` must exactly match a trimmed alternative name;
    mismatch reports required self-healing missing entry on
    `recommended_option` with hint listing "2-8 alternative names" (no raw
    large/secret value echo); blank/missing same;
  - [ ] optional `constraints`/`risks` arrays ≤20 items ≤1000 each, validated
    and bullet-rendered; unknown top-level keys errors; options default/custom
    handling; `allow_input` default false;
  - [ ] compile mapping: `kind:'approval'`, `title =
    truncate(id: title, 200)`, `summary = problem_statement`, `subject_id =
    tech-decision:<decision.id>`, `subject_revision` included only when
    `decision.revision` provided, defaults/custom options, optional common
    fields passed through;
  - [ ] blocks order/content per design §5.3: summary (with optional
    revision/url), success callout `推荐方案` (`**<recommended>**` +
    rationale), `方案对比` table with conditional `summary` and `risk_cost`
    columns and cells per design, info callout `可逆性与约束` with
    reversibility + optional `约束：` bullets, warning `风险提示` only when
    risks present, collapsible evidence, images, extra tables, final actions;
  - [ ] table overflow (e.g. 8 alternatives × 10 pros/cons × 500 chars) fails
    closed with structured error and does not throw raw
    `BlocksValidationError`; all compiled blocks pass `validateBlocks` /
    `renderBlocksToElements`;
  - [ ] card schema/header title `[Tech Decision · <source_bot>] <title>` ≤200
    and `headerTemplateFor` template; deterministic, non-mutating;
  - [ ] `assertValidTechDecisionInput` throws validation error shape; controls
    handled per field class.
- [ ] Run focused test file; capture RED evidence.
- [ ] **GREEN — implement** `src/templates/tech-decision.mjs` per design §5;
  export from `src/index.mjs`.
- [ ] **REFACTOR**; keep `pr-review.mjs` untouched.
- [ ] Run focused tests + `npm test` — all pass.

## S1-T3 — Registry built-ins, catalog base, CLI & MCP discovery/schema integration

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-003, REQ-STL-004, REQ-STL-005, REQ-STL-018 (catalog foundation)
- **ACs**: AC-05, AC-06, AC-07, AC-22 (intentional list updates), AC-24, AC-25
- **Depends on**: S1-T1, S1-T2 (for full tests; registry scaffolding can start
  after both modules exist)
- **Write scope**: `src/templates/index.mjs`, `src/index.mjs`,
  `src/decision-send.mjs`, `src/mcp-server.mjs`,
  `test/template-registry.test.mjs`, `test/cli-template.test.mjs`,
  `test/mcp-server.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] `index.mjs` exports `BUILTIN_TEMPLATE_NAMES` frozen
    `['contract-change','pr-review','tech-decision']`; `listTemplates()`
    returns sorted 3 built-ins; `getTemplate()` retrieves each; registry
    objects frozen/cloned like `pr-review`;
  - [ ] duplicate `registerTemplate('pr-review', ...)`/built-in name still fails
    with `TemplateRegistryError` and now exposes `.code =
    'TEMPLATE_NAME_CONFLICT'` (additive) without breaking existing messages;
  - [ ] `compileTemplate(name, input)` works for both new templates and remains
    unchanged for `pr-review`;
  - [ ] `createTemplateCatalog()` with no externals lists built-ins and
    descriptors with `source:'builtin'`; custom registry entries appear as
    `source:'custom'`; sorted list; unknown `getTemplate` returns `null`;
  - [ ] CLI parser accepts `--list-templates` standalone, rejects combining it
    with `--request`, `--template`, `--schema`, `--blocks-schema`, `--invalidate`,
    `--cancel`, `--apply`, `--fail`, `--status` (UsageError exit 2);
  - [ ] CLI `--list-templates` prints 2-space pretty JSON `{ok:true,
    templates:[{name,version,description,source}]}`, sorted, three built-ins,
    exit 0; does not read credentials/env file or make network calls (inject
    `io` spy/no fetch);
  - [ ] CLI `--template contract-change --schema` and `tech-decision --schema`
    print pretty JSON deep-equal `getSchema()`, exit 0;
  - [ ] CLI compile/send/dry-run for both new templates (dry-run JSON includes
    `template`, `blocks`, `card`, `ok:true`, exit 0); missing evidence behavior
    matches existing template failure JSON/exit 2; invalid template flag
    combos remain existing errors;
  - [ ] unknown template `--template nope --schema` / compile yields
    `UNKNOWN_TEMPLATE` with sorted `available_templates:
    ['contract-change','pr-review','tech-decision']` exit 2; all existing CLI
    lifecycle/receipt/`--blocks-schema` tests unaffected (update only expected
    available list assertions where needed);
  - [ ] MCP `list_decision_templates` returns sorted entries each with
    `source:'builtin'|'custom'`; existing `pr-review` entry fields preserved;
    `get_decision_template_schema` works for both new templates; tool names
    remain exactly the 9 existing names and input schemas unchanged; unknown
    template `available_templates` updated sorted;
  - [ ] `send_decision_card` dry-run for new templates returns valid card/blocks
    and live-send path compiles via registered template; missing-evidence tool
    error shape preserved.
- [ ] Run focused tests; capture RED evidence.
- [ ] **GREEN — implement** registrations/catalog in `src/templates/index.mjs`;
  CLI `--list-templates` + catalog resolution in `src/decision-send.mjs`; MCP
  descriptor `source` + catalog use in `src/mcp-server.mjs` (keep 9 tools and
  schemas); update `src/index.mjs` exports; update intentional existing test
  expectations for built-in/available lists.
- [ ] **REFACTOR**; confirm `src/templates/pr-review.mjs` diff is empty.
- [ ] Run focused tests + `npm test` — all pass.

## S1-T4 — Skill references, SKILL progressive disclosure, examples, docs

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-006, REQ-STL-007 (Slice 1 docs), REQ-STL-022 (Slice 1)
- **ACs**: AC-08, AC-22 (pr-review reference unchanged), AC-26 (Slice 1 portion, if referenced)
- **Depends on**: S1-T1, S1-T2, S1-T3
- **Write scope**: `skills/agent-lark-ui/SKILL.md`,
  `skills/agent-lark-ui/references/contract-change.json`,
  `skills/agent-lark-ui/references/tech-decision.json`,
  `examples/contract-change-request.json`,
  `examples/tech-decision-request.json`,
  `README.md`, `docs/protocol.md`, `CHANGELOG.md`,
  `test/skill-drift.test.mjs`, `test/examples.test.mjs` (new/updated)

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] `test/skill-drift.test.mjs`: reference files for
    `contract-change.json` and `tech-decision.json` exist and deep-equal runtime
    `JSON.stringify(getSchema(), null, 2) + '\n'`; references end with newline;
    required SKILL tokens: `references/contract-change.json`,
    `references/tech-decision.json`, `--template contract-change --schema`,
    `--template tech-decision --schema`, `--list-templates`; existing
    `pr-review.json`, `blocks-schema.json`, `--template pr-review --schema`,
    `--blocks-schema`, `agent_hitl_v1`, `MISSING_REQUIRED_EVIDENCE`,
    `allow_input`, `false` tokens preserved; `SKILL.md` line count 35–50;
  - [ ] `test/examples.test.mjs`: both `examples/*-request.json` files parse and
    compile `ok:true` via exported template compile functions (and through CLI
    dry-run if existing example tests cover examples); no secrets/control chars;
  - [ ] docs assertions/manual checks: `README.md` documents both templates
    (purpose, `--schema`, `--list-templates`, default options/allow_input false,
    `MISSING_REQUIRED_EVIDENCE`), `docs/protocol.md` references scene templates
    and links to template schemas/Skill without breaking existing contract
    headings/tests, `CHANGELOG.md` `[Unreleased]` (or repo convention) has
    Slice 1 entry; no dependency/version edits.
- [ ] Run `node --test test/skill-drift.test.mjs test/examples.test.mjs` —
  confirm fail (RED).
- [ ] **GREEN**:
  - generate `skills/agent-lark-ui/references/contract-change.json` and
    `tech-decision.json` from runtime schemas (script or Node one-liner writing
    exact formatted output);
  - rewrite `skills/agent-lark-ui/SKILL.md` tersely within 35–50 lines:
    existing framing + route table/rows for all three templates with
    `--template <name> --schema`, `--list-templates`, references paths,
    guardrails (`allow_input:false` default, `MISSING_REQUIRED_EVIDENCE`, raw
    Card JSON only via blocks/template path); keep release-critical tokens;
  - add minimal valid request examples in `examples/` (using template minimal
    examples or near-minimal variants);
  - update `README.md`, `docs/protocol.md`, `CHANGELOG.md` for Slice 1.
- [ ] **REFACTOR & verify** skill line count + drift tests + examples + full
  `npm test`.

## S1-T5 — Slice 1 verification & review gate

- **Status**: [ ] Not started
- **Requirements**: all Slice 1 requirements (REQ-STL-001..007, 018, 021, 022)
- **ACs**: AC-01..AC-08, AC-22 (Slice 1), AC-24, AC-25, AC-28
- **Depends on**: S1-T1..S1-T4
- **Write scope**: no production file changes expected (verification/evidence
  only in PR description or follow-up review notes; do not edit this capsule
  without contract update)

- [ ] Run full `npm test` — all tests pass, 0 fail.
- [ ] Run `npm run check:leaks` — 0 findings.
- [ ] Run `npm pack --dry-run --json` — verify 0 paths containing `specs/` and
  no unexpected new files outside documented Slice 1 deliverables.
- [ ] Verify `git diff --name-only origin/main...HEAD` matches Slice 1 write
  scope only; `skills/agent-lark-ui/references/pr-review.json` unchanged;
  `src/templates/pr-review.mjs` unchanged; `package.json`/`package-lock.json`
  unchanged.
- [ ] Run code review (`/code-review` or repo equivalent) + security review for
  new templates/blocks/scrubbing; address findings with tests.
- [ ] Capture Slice 1 evidence and open/merge Slice 1 PR per approved workflow.
  Do not merge Slice 2 before Slice 1 approval unless explicitly approved in a
  combined plan.

---

# Slice 2 — Safe external declarative template loader (zero-code extension)

**Slice write scope**:
`src/templates/strict-json.mjs`, `src/templates/external-template.mjs`,
`src/templates/external-loader.mjs`, `src/templates/index.mjs`, `src/index.mjs`,
`src/decision-send.mjs`, `src/mcp-server.mjs`, `bin/agent-lark-mcp.mjs` (only
if exit-code plumbing requires an update), `skills/agent-lark-ui/SKILL.md`,
`README.md`, `docs/protocol.md`, `CHANGELOG.md`,
`test/strict-json.test.mjs`, `test/external-template-format.test.mjs`,
`test/external-loader.test.mjs`, `test/external-template-compile.test.mjs`,
`test/template-catalog.test.mjs`, `test/cli-external-template.test.mjs`,
`test/mcp-external-template.test.mjs`, `test/security-external-template.test.mjs`,
`test/skill-drift.test.mjs` (Slice 2 token additions),
`test/cli-template.test.mjs`, `test/mcp-server.test.mjs` (intentional updates).

**Slice gate**: AC-09..AC-28, full `npm test`, `npm run check:leaks`, pack dry
run, security-focused review (adversarial checklist in design §11), and all
existing behavior/backward compatibility tests pass.

## S2-T1 — Strict JSON parser (`src/templates/strict-json.mjs`)

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-009
- **ACs**: AC-09, AC-23, AC-24, AC-27
- **Depends on**: Slice 1 completion or approved start after S1-T3
- **Write scope**: `src/templates/strict-json.mjs`, `src/index.mjs` (export
  only), `test/strict-json.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for `parseStrictJson(text, {maxDepth})`:
  - [ ] valid objects/arrays/strings/numbers/booleans/null parse to expected
    structures; nested but `depth <= 32` passes default; custom `maxDepth`
    honored;
  - [ ] malformed syntax: empty/whitespace-only, trailing tokens, comments
    (`//`, `/* */`), trailing commas, single quotes, unquoted keys, leading
    zeros, `+1`, `NaN`, `Infinity`, invalid escapes (`\x`, `\u12`, raw newline
    in string) → `{ok:false, code:'INVALID_JSON', field, why}` no throw;
  - [ ] duplicate keys at root and nested → `DUPLICATE_KEY` with sanitized field
    path; actual duplicate value not silently retained;
  - [ ] forbidden keys `__proto__`, `constructor`, `prototype` at any object
    depth → `FORBIDDEN_KEY`; output containers are null-prototype
    (`Object.getPrototypeOf(value) === null`); `Object.prototype` has no added
    properties after parsing adversarial payloads;
  - [ ] depth > maxDepth (deeply nested arrays/objects, e.g. 40) →
    `MAX_DEPTH` bounded recursion no stack crash;
  - [ ] unpaired high/low surrogates in `\uXXXX` escapes and raw lone surrogate
    code units → `INVALID_UNICODE`; valid surrogate pair decodes correctly;
  - [ ] number edge cases (negative, exponent, fractional, `-0`, huge finite
    overflow → `INVALID_JSON`); strings with all escapes decode correctly;
  - [ ] field paths never echo unsafe/secret-looking key content: use safe
    charset keys in path or sanitized segment; test secret-looking key does not
    appear in error `field`/`why`;
  - [ ] parser never invokes getters/proxies: input is string, output plain
    data; does not throw for any malformed input in a small deterministic
    fuzz/mutation set;
  - [ ] source audit test: file contains no `eval`, `new Function`, `vm`,
    `require(`, dynamic `import`, or user-supplied `RegExp` construction.
- [ ] Run focused tests; RED evidence.
- [ ] **GREEN — implement** linear recursive-descent parser with null-prototype
  containers, depth counter, duplicate key `Set`, sanitized path formatter.
- [ ] **REFACTOR**; run full `npm test`.

## S2-T2 — External declarative format v1 validator/compiler/schema

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-008, REQ-STL-011, REQ-STL-012, REQ-STL-013, REQ-STL-019, REQ-STL-020, REQ-STL-021
- **ACs**: AC-10, AC-13, AC-14, AC-15, AC-16, AC-23, AC-24, AC-25, AC-27
- **Depends on**: S2-T1
- **Write scope**: `src/templates/external-template.mjs`,
  `src/index.mjs` (export only), `test/external-template-format.test.mjs`,
  `test/external-template-compile.test.mjs`,
  `test/security-external-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests (format/declaration validation)** for:
  - [ ] valid design §7.5 example declaration passes
    `validateExternalTemplateDefinition` and builds frozen external template
    with `name`, `version`, `description`, `source:'external'`,
    `validate/compile/getSchema`; unsupported/wrong `template_schema_version`
    → `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`; missing required top-level keys,
    unknown top-level keys, wrong types/lengths, invalid `template` name,
    invalid `version` pattern, invalid kind, control chars in static strings
    rejected with structured `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE',
    template, errors:[{field,code,why,hint}]}`;
  - [ ] field definitions: 1–32 fields, unique names, valid name regex,
    reserved common names rejected (`RESERVED_FIELD_NAME`), type only
    `string|string_list`, `required` boolean, `max_length` defaults/ranges,
    `single_line` boolean only for string (reject on string_list), description/
    hint bounds; >32 fields rejected; unknown field def key rejected;
  - [ ] placeholder parsing: `{{name}}` with declared fields tokenizes; unknown
    placeholder → `UNKNOWN_PLACEHOLDER`; malformed `{{`, `{{ name }}`, `}}`
    stray, `{{not-valid}}` → `INVALID_PLACEHOLDER_SYNTAX`; placeholder in
    disallowed leaf (`when_field`, `tone`, `expanded`, `img_key`, field defs,
    options) → `PLACEHOLDER_NOT_ALLOWED`; stray single braces literal allowed;
  - [ ] options static: 2–4 options valid via protocol, invalid style/id/label/
    description/button_label/payload/placeholders rejected `INVALID_OPTION`;
    omitted allowed (defaults); `when_field` must name declared field
    (`INVALID_WHEN_FIELD`) and reject placeholders; unknown/forbidden block
    types (`actions`, `table`, custom) rejected; block leaf keys/static fields
    validated; `img_key` pattern/no `..`; callout tone enum; expanded boolean;
    block count 1–32;
  - [ ] `minimal_example` required object; scrubbed copy applied (secret strings
    redacted with provided `secrets`); example failing compile (missing field,
    invalid placeholder output bound, over-length template output) → load
    failure with `INVALID_EXAMPLE` detail or wrapped error, no template built;
  - [ ] definition validation returns all errors for a declaration (sorted
    deterministic order) and never mutates input or prototype.
- [ ] **RED — write failing tests (compile pipeline)** for:
  - [ ] valid compile: `ok:true`, `source:'external'`, `schema_version:'1.0'`,
    `request` normalized by `validateDecisionRequest`, `blocks` include
    declared blocks in order + final actions, all pass `validateBlocks`/
    `renderBlocksToElements`, card schema 2.0/header title
    `[<template> · <source_bot>] <title>` ≤200/`headerTemplateFor`;
  - [ ] interpolation: single pass; values containing `{{other}}`, `$&`, `$1`,
    `$'`, `\\` remain literal; string_list joins `- item` lines; missing
    optional string → `''`; missing optional string_list → `''`; `when_field`
    omits block for absent/blank/empty-list field, keeps otherwise; `divider`
    output; static image with alt template; empty optional subject id/revision
    omitted, present rendered trimmed ≤200; kind/options defaults & explicit
    static options normalized; implicit common fields validation + alias
    `source_agent`;
  - [ ] input validation: required missing/blank/wrong-type/null/over-length/
    disallowed-control → `MISSING_REQUIRED_EVIDENCE` self-healing entries with
    declaration hint/generic hint; optional wrong type/over-length/blank item/
    sparse array → `INVALID_TEMPLATE_INPUT` `errors[]`; unknown top-level input
    key → single anonymized `UNKNOWN_FIELD` error `field:'$'` (does not echo
    unknown key); forbidden input keys rejected/no pollution; unknown template
    field types (object/number for string) rejected;
  - [ ] compiled output errors: `title_template` output blank/over 200/newline
    → structured `INVALID_TEMPLATE_INPUT` on `title_template`; summary output
    blank/over 4000/disallowed controls → structured error; subject output
    over 200/blank control reject; block markdown/title/alt blank/over limits
    reject; block count >64 reject; no truncation; protocol validation failure
    mapping returns structured envelopes;
  - [ ] `validate()` returns success without blocks/card and failure envelopes
    matching compile; `getSchema()` generated draft 2020-12 schema: strict
    object, required + declared field properties and limits, source_bot/
    source_agent anyOf, common fields, description; `minimal_example` deep
    copy/scrubbed; mutating returned schema/example does not alter template;
    repeated calls deterministic; input/definition not mutated;
  - [ ] scrubbing: compile with `{secrets:[...]}` redacts secret values/variants
    before validation/length/controls in input, rendered leaves, title/summary/
    subject, errors/missing `why`/`hint`; built-in `redactSensitiveText`
    patterns (bearer tokens, assignments, URLs) redacted too; secret in an
    error-triggering value not echoed; secret in declaration example scrubbed
    from schema; active secret list not mutated;
  - [ ] C0/C1 matrix: multiline fields normalize CRLF/CR→LF and allow tab/LF;
    reject U+0000–0008, U+000B, U+000C, U+000E–001F, U+007F–009F in text;
    single-line fields/outputs/list items reject all C0/C1 including CR/LF/tab;
    rejects occur with structured errors, not silent stripping;
  - [ ] no code execution / raw escape: external compiler rejects unknown
    keys/types that could carry raw blocks/card/options payload; source audit
    test no eval/Function/import/require/vm/child_process/RegExp constructor;
    placeholder scanner linear (fuzz payloads of many `{{` complete quickly
    under test timeout with structured errors);
  - [ ] mutation/fuzz robustness set returns structured errors (no thrown raw
    exceptions) for weird strings, deeply nested inputs (within caps), large
    list values, weird unicode.
- [ ] Run focused tests; RED evidence.
- [ ] **GREEN — implement** `external-template.mjs` stage by stage: tokenizer/
  validator → scrubbing/input normalization → render/protocol validation →
  block/card builder → schema/example builder; keep own-property access and
  explicit allowlists throughout.
- [ ] **REFACTOR**; run focused + full `npm test`.

## S2-T3 — Safe external loader (`src/templates/external-loader.mjs`)

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-009 (strict parser integration), REQ-STL-010, REQ-STL-019 (loader diagnostics), REQ-STL-021
- **ACs**: AC-09 (loader integration), AC-11, AC-12, AC-15 (loader diagnostics), AC-23, AC-24, AC-25, AC-27
- **Depends on**: S2-T1, S2-T2
- **Write scope**: `src/templates/external-loader.mjs`, `src/index.mjs`
  (exports), `test/external-loader.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] constants exported exactly (`AGENT_LARK_TEMPLATES_ENV`,
    `MAX_TEMPLATE_FILE_BYTES=262144`, `MAX_TEMPLATE_JSON_DEPTH=32`,
    `MAX_TEMPLATE_DIR_ENTRIES=1024`, `MAX_TEMPLATE_FILES=64`,
    `MAX_EXTERNAL_FIELDS=32`, `MAX_EXTERNAL_BLOCKS=32`, filename regex, etc.);
  - [ ] explicit file load valid declaration returns `{ok:true,
    templates:[externalTemplate], sources:{file_count:1,dir_count:0}}`; sorted
    names; template source external; minimal example scrubbed;
  - [ ] directory load: matching `.json` regular files loaded sorted by
    basename; non-matching entries (dotfiles, `notes.txt`, subdirectory,
    non-`.json`, invalid filename with slash impossible) ignored; results sorted
    by template name; `dir_count` count; empty directory (or only non-matching)
    → `TEMPLATE_DIR_EMPTY`;
  - [ ] both explicit file and dir: file processed first then sorted dir;
    failure in either yields no templates; success counts both;
  - [ ] env source: `AGENT_LARK_TEMPLATES_DIR` used when neither explicit option
    passed; empty/undefined ignored; explicit file/dir override env entirely
    (env path invalid or pointing at bad dir ignored when explicit present);
    env path with NUL/C0 → `TEMPLATE_PATH_UNSAFE` source `env`; non-string
    explicit file/dir option → structured `TEMPLATE_PATH_UNSAFE`; nonexistent/
    non-regular root file/dir → `TEMPLATE_IO_ERROR`/`TEMPLATE_PATH_UNSAFE` (no
    absolute path in error);
  - [ ] symlink safety:
    - [ ] explicit file symlink (to valid json outside or inside) rejected
      `TEMPLATE_PATH_UNSAFE` without loading target;
    - [ ] explicit dir final component symlink rejected; directory containing
      matching-name symlink entry to outside/inside file rejected; symlink to
      directory named `x.json` rejected; non-matching symlink named `README`
      ignored (never read);
    - [ ] hardlink is regular file (allowed if content valid — document
      expected);
    - [ ] realpath containment check: entry canonical path equals
      `root + sep + basename`; test with nested/junction setup where feasible;
  - [ ] special files: FIFO/directory named `bad.json` in dir rejected
    `TEMPLATE_PATH_UNSAFE`; directory named `file.json` explicit rejected;
    FIFO explicit rejected without hanging (guard test with timeout/platform
    check with `mkfifo` if available; otherwise directory/socket stand-in);
  - [ ] size/limits:
    - [ ] file exactly 262144 bytes valid (or structured content under cap)
      loads; 262145 bytes → `TEMPLATE_FILE_TOO_LARGE`; sparse/growing file test
      (bounded read max + 1) rejects;
    - [ ] directory with 1025 entries → `TEMPLATE_DIR_TOO_MANY_ENTRIES` (stop
      scanning, no hang);
    - [ ] directory with 65 matching valid-named `.json` files →
      `TEMPLATE_DIR_TOO_MANY_FILES` (can use valid tiny files);
    - [ ] deep JSON >32 depth → loader `INVALID_JSON` with detail `MAX_DEPTH`;
    - [ ] path with control chars in explicit/env value rejected
      `TEMPLATE_PATH_UNSAFE`;
  - [ ] JSON/UTF-8 handling: invalid UTF-8 bytes (`0xFF`, truncated multibyte)
    → `INVALID_JSON` (fatal decode); UTF-8 BOM → `INVALID_JSON`; duplicate
    keys → `INVALID_JSON` detail `DUPLICATE_KEY`; forbidden keys at parse depth
    → loader `FORBIDDEN_KEY` detail/why, no prototype pollution; syntax error →
    `INVALID_JSON`; root non-object declaration (array/string/null) →
    `INVALID_EXTERNAL_TEMPLATE` detail `INVALID_TYPE`;
  - [ ] definition validation failure in loaded file: loader result
    `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE', errors:[...]}` with each
    declaration error wrapped `{code:'INVALID_EXTERNAL_TEMPLATE', source,
    basename?, field, detail_code:<specific>, why, hint}`; minimal_example
    failure wrapped similarly; no templates returned;
  - [ ] diagnostics safety: errors never contain absolute paths, env value,
    file content, or secret values; sanitized `basename` only when matching safe
    charset/truncated ≤80 and scrubbed; unsafe basename reported `null`/omitted;
    source `'file'|'dir'|'env'` correct; OS error mapping doesn't leak raw
    message/path; injected loader secrets scrub diagnostics;
  - [ ] atomic/fail-fast: directory with one valid + one invalid file returns
    `ok:false` and zero templates; sorted deterministic first error; no global
    registry mutation (`listTemplates()` unchanged after load success/failure);
    loader result templates frozen and sorted.
- [ ] Run focused tests; capture RED evidence.
- [ ] **GREEN — implement** source resolution, safe read helper, directory
  scanner, parser integration, definition/builder integration, error mapping,
  deterministic fail-fast.
- [ ] **REFACTOR**; run focused + full `npm test`.

## S2-T4 — Catalog collision/isolation & registry integration

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-018, REQ-STL-021
- **ACs**: AC-10 (collision), AC-18, AC-21, AC-24, AC-25
- **Depends on**: S2-T2, S2-T3 (can test with hand-built external templates
  after S2-T2; full loader collision tests after S2-T3)
- **Write scope**: `src/templates/index.mjs`, `src/index.mjs` (exports),
  `test/template-catalog.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] `createTemplateCatalog({external})` frozen overlay: builtins `source:
    'builtin'`, external `'external'`, programmatic custom `'custom'`;
    sorted `listTemplates()` and descriptors; `getTemplate` precedence
    internal map lookup (no missing); `compileTemplate(name, input, context)`
    delegates with context;
  - [ ] external name colliding with built-in (`pr-review`,
    `contract-change`, `tech-decision`) throws `TemplateRegistryError` with
    `.code='TEMPLATE_NAME_CONFLICT'`; collision with registered custom template
    throws same; duplicate names within `external` array throws same; no global
    mutation and base registry remains usable;
  - [ ] loader collision: template file defining `template:'pr-review'` →
    `{ok:false, code:'TEMPLATE_NAME_CONFLICT', errors:[...]}` zero templates;
    collision with custom template registered via `registerTemplate` → same;
    duplicate template names across two files/dir entries → same (deterministic
    first conflict);
  - [ ] built-ins never shadowed by external regardless of flag/order/env;
    catalog base snapshot isolated from later global `registerTemplate` calls
    (or documented snapshot semantics tested); per-catalog isolation: two
    catalogs with different external names do not see each other, global
    `getTemplate`/`listTemplates` never includes externals;
  - [ ] `registerTemplate` duplicate `.code='TEMPLATE_NAME_CONFLICT'` (existing
    registry behavior preserved); invalid definitions still fail existing
    validations;
  - [ ] deterministic driven tests: two loads same dir produce same template
    descriptors/names; catalog descriptors mutation doesn't affect future
    descriptors.
- [ ] Run focused tests; RED evidence.
- [ ] **GREEN — implement** catalog overlay/collision checks/export wiring;
  integrate collision checks in loader (or loader via catalog helper).
- [ ] **REFACTOR**; full `npm test`.

## S2-T5 — CLI external template loading & modes

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-014, REQ-STL-015, REQ-STL-019, REQ-STL-020, REQ-STL-021
- **ACs**: AC-15 (CLI secrets), AC-16 (CLI path), AC-17, AC-18, AC-21 (CLI isolation), AC-22, AC-24
- **Depends on**: S2-T3, S2-T4
- **Write scope**: `src/decision-send.mjs`, `test/cli-external-template.test.mjs`,
  `test/cli-template.test.mjs` (intentional updates only),
  `test/security-external-template.test.mjs` (CLI leaks section)

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] parser supports `--template-file <path>`, `--templates-dir <dir>`;
    missing value usage error; repeated flag behavior deterministic (last or
    usage error — lock with test, prefer existing parser style); allowed only
    with `--template` (compile/send), `--schema`, or `--list-templates`;
    disallowed with raw `--request` without template, lifecycle/receipt modes,
    `--blocks-schema`, `--help` → UsageError exit 2, no file read (spy);
  - [ ] `--list-templates` with `--template-file` / `--templates-dir` / env
    returns sorted descriptors `{name,version,description,source}` including
    internal and external; pretty JSON exit 0; no credentials/network;
  - [ ] `--template external-name --schema` returns generated schema pretty JSON
    exit 0; `--template external-name --dry-run --json` compiles valid request
    and returns `ok:true,dry_run:true,template,blocks,card` exit 0; live send
    path uses compiled request/card and existing transport behavior (mock io);
    external template compile missing evidence returns existing failure JSON
    and exit 2;
  - [ ] explicit `--template-file`/`--templates-dir` override env
    `AGENT_LARK_TEMPLATES_DIR` entirely; env used in `--template`/`--schema`/
    `--list-templates` when no explicit; both flags combine file first then
    dir; env empty ignored; env invalid fails as loader error exit 2; env set
    with `--request` raw / `--status` / receipt/lifecycle / `--blocks-schema`
    is ignored (no fs access; spy);
  - [ ] loader failure in any template mode: stdout compact JSON equals loader
    failure result (always JSON regardless of positional/`--json`), stderr one
    scrubbed single-line `agent-lark-send: external template load failed
    (<code>).` (truncated/scrubbed), exit 2; no credentials/network; test codes
    `TEMPLATE_PATH_UNSAFE`, `INVALID_JSON`, `TEMPLATE_NAME_CONFLICT`,
    `INVALID_EXTERNAL_TEMPLATE`, `TEMPLATE_FILE_TOO_LARGE`;
  - [ ] unknown external-unavailable template error lists sorted
    `available_templates` including external names + builtins with no duplicate;
  - [ ] CLI active secret scrubbing: env secret values passed to loader
    diagnostics and external compile context from `io.env`; test secret in
    template example/input/error path never appears in stdout/stderr/JSON;
  - [ ] existing CLI tests for template/lifecycle/receipt/raw remain passing
    (update only expected usage/help text tokens or available lists documented).
- [ ] Run focused tests; RED evidence.
- [ ] **GREEN — implement** flag parsing, mode guards, source resolution
  wiring, loader failure output/stderr/exit mapping, catalog usage, secret
  context, help text updates; ensure raw/lifecycle paths never call loader.
- [ ] **REFACTOR**; modify existing `test/cli-template.test.mjs` expectations
  only if intentional; full `npm test`.

## S2-T6 — MCP external template loading, fail-closed startup, tool integration

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-016, REQ-STL-017, REQ-STL-019, REQ-STL-020, REQ-STL-021
- **ACs**: AC-15 (MCP secrets), AC-19, AC-20, AC-21 (MCP isolation), AC-22, AC-24
- **Depends on**: S2-T3, S2-T4
- **Write scope**: `src/mcp-server.mjs`, `bin/agent-lark-mcp.mjs` (only if
  exit plumbing needed), `test/mcp-external-template.test.mjs`,
  `test/mcp-server.test.mjs` (intentional updates only),
  `test/security-external-template.test.mjs` (MCP leaks section)

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] `createMcpServer({templateFile})`, `{templatesDir}`, and env
    `scriptOptions.env.AGENT_LARK_TEMPLATES_DIR` / `process.env` (test with
    injected env, avoid real process env mutation if possible) load external
    templates; explicit options override env; empty env no externals; multiple
    servers with different configs are isolated catalogs; global registry
    `listTemplates()` never includes externals;
  - [ ] `list_decision_templates` returns sorted entries with
    `source:'external'` for external files alongside builtins; schemas via
    `get_decision_template_schema`; `send_decision_card` dry-run and live
    path compile external template with active secrets (`serverOptions.env`
    secrets collected via existing mechanism) and return/register existing
    shaped results; tool `isError`/`ok:false` envelopes on compile failures
    with missing/errors preserved and scrubbed;
  - [ ] unknown template tool error includes sorted `available_templates` with
    builtins + external names;
  - [ ] crash-free fail-closed startup: `createMcpServer` with invalid
    external file/dir throws `ExternalTemplateLoadError` instance; fields
    `.name='ExternalTemplateLoadError'`, `.code='EXTERNAL_TEMPLATE_LOAD_ERROR'`,
    `.cause_code` equals loader category code, `.errors` scrubbed structured
    array, `.message` single-line scrubbed `external template load failed
    (<cause_code>)`; no absolute path/content/secret in thrown error; server
    not constructed;
  - [ ] `runMcpStdio` with failing external config writes one scrubbed
    single-line diagnostic to stderr only, writes nothing to stdout (no JSON-RPC
    bytes), returns 1; success path unchanged (existing tests); `bin` wrapper
    exit propagation verified by existing/added test if feasible;
  - [ ] tool surface unchanged: existing 9 tool names exactly, no new tool
    path args/input fields added; input schemas for all 9 tools remain
    byte/structurally equal to baseline; server does not expose any tool to
    reload templates at runtime;
  - [ ] active secrets from MCP env redact secret values in external compiled
    card/blocks/errors/unknown-template error/list descriptors; server startup
    error diagnostics scrubbed with env secrets as well.
- [ ] Run focused tests; RED evidence.
- [ ] **GREEN — implement** construction-time loader call with options/env
  precedence, `ExternalTemplateLoadError` export/throw, `runMcpStdio` catch &
  stderr/return 1, per-server catalog usage in list/schema/send handlers,
  `source` descriptors, error mapping, secret context.
- [ ] **REFACTOR**; update intentional existing MCP test expectations; full
  `npm test`.

## S2-T7 — External security hardening tests, docs, Skill sync, exports

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-007, REQ-STL-019, REQ-STL-020, REQ-STL-021, REQ-STL-022
- **ACs**: AC-08 (SKILL Slice 2 tokens), AC-15, AC-16, AC-23, AC-26, AC-27
- **Depends on**: S2-T1..S2-T6
- **Write scope**: `src/index.mjs` (verify/complete exports only),
  `skills/agent-lark-ui/SKILL.md`, `README.md`, `docs/protocol.md`,
  `CHANGELOG.md`, `test/skill-drift.test.mjs`,
  `test/security-external-template.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] public exports from `src/index.mjs`: all Slice 2 names in design §9.5
    exist and are functions/constants/classes with expected types; existing
    exports unchanged; no duplicate/ambiguous names;
  - [ ] skill drift Slice 2 tokens: `SKILL.md` 35–50 lines; includes
    `--template-file`, `--templates-dir`, `AGENT_LARK_TEMPLATES_DIR`,
    `TEMPLATE_NAME_CONFLICT`, external JSON v1/external templates route and
    default `allow_input:false` / `MISSING_REQUIRED_EVIDENCE` guardrails;
    references deep-equal still pass;
  - [ ] docs assertions/tests or review checklist: `README.md` documents
    built-in scene templates, `--list-templates`, external loading
    flags/env format/security limits/fail-closed behavior/collisions/secret
    scrubbing/examples; `docs/protocol.md` documents external template
    compilation into DecisionRequest/blocks/Card 2.0 without raw card bypass;
    `CHANGELOG.md` has Slice 2 entry; no dependency/version changes;
  - [ ] consolidated security tests (cross-surface): prototype pollution
    payloads in JSON, nested input, unknown keys do not pollute
    `Object.prototype`; secrets never appear in CLI stdout/stderr/JSON, MCP
    results/errors/startup stderr, schema/list output, loader errors; symlink
    and traversal attempts rejected CLI + loader + MCP; no eval/Function/vm/
    dynamic import/require/child_process/RegExp constructor in
    `src/templates/{strict-json,external-template,external-loader}.mjs` (and
    new template modules have no eval); `package.json` files filter still
    excludes `specs/`.
- [ ] Run security/skill tests; RED evidence.
- [ ] **GREEN**: complete exports; update `SKILL.md` within 35–50 lines with
  terse external loading route/flags/env/security/collision guidance; update
  `README.md`, `docs/protocol.md`, `CHANGELOG.md` for Slice 2; ensure source
  audit passes.
- [ ] **REFACTOR**; full `npm test` + `npm run check:leaks` + pack dry run.

## S2-T8 — Slice 2 verification, security review & release gate

- **Status**: [ ] Not started
- **Requirements**: all Slice 2 requirements + Slice 1 regression
- **ACs**: AC-09..AC-28
- **Depends on**: S2-T1..S2-T7
- **Write scope**: no production changes expected (verification/evidence only)

- [ ] Run full `npm test` — all tests pass, 0 fail.
- [ ] Run `npm run check:leaks` — 0 findings.
- [ ] Run `npm pack --dry-run --json` — 0 `specs/` entries and no unexpected
  packaged files/package.json changes.
- [ ] Run `git diff --name-only origin/main...HEAD` — matches Slice 2 write
  scope; verify `src/templates/pr-review.mjs`,
  `skills/agent-lark-ui/references/*.json` (except any expected none),
  `skills/agent-lark-ui/references/pr-review.json`, protocol/store/receipt/
  lifecycle files, `package.json`, `package-lock.json` unchanged.
- [ ] Run security review against design §11 adversarial checklist (path/
  symlink/FIFO, prototype pollution, JSON ambiguity, injection, scrubbing,
  control chars, raw card escape, resource limits, no code exec, MCP path
  surface, leak channels); address any findings with tests and record
  evidence.
- [ ] Run code review; address findings; re-run full verification.
- [ ] Capture final evidence (test counts, leak scan, pack file count, diff
  scope) for the Slice 2 PR; merge/release/registry updates only per LoopX
  gates and human approval.

---

## Traceability summary

| Requirements | Primary tasks | Primary ACs |
|---|---|---|
| REQ-STL-001 | S1-T1 | AC-01, AC-02 |
| REQ-STL-002 | S1-T2 | AC-03, AC-04 |
| REQ-STL-003 | S1-T3 | AC-05 |
| REQ-STL-004 | S1-T3 | AC-06 |
| REQ-STL-005 | S1-T3 | AC-07 |
| REQ-STL-006 | S1-T4 | AC-08 |
| REQ-STL-007 | S1-T4, S2-T7 | AC-08, AC-26 |
| REQ-STL-008 | S2-T2 | AC-10, AC-13, AC-14 |
| REQ-STL-009 | S2-T1 | AC-09 |
| REQ-STL-010 | S2-T3 | AC-11, AC-12 |
| REQ-STL-011 | S2-T2 | AC-13, AC-14 |
| REQ-STL-012 | S2-T2 | AC-14, AC-16, AC-24 |
| REQ-STL-013 | S2-T2 | AC-13, AC-14, AC-23 |
| REQ-STL-014 | S2-T5 | AC-17 |
| REQ-STL-015 | S2-T5 | AC-18, AC-24 |
| REQ-STL-016 | S2-T6 | AC-19 |
| REQ-STL-017 | S2-T6 | AC-20 |
| REQ-STL-018 | S1-T3, S2-T4 | AC-05, AC-21 |
| REQ-STL-019 | S2-T2, S2-T3, S2-T5, S2-T6 | AC-15, AC-18, AC-19 |
| REQ-STL-020 | S2-T2, S2-T3, S2-T5, S2-T6 | AC-16 |
| REQ-STL-021 | S2-T1..S2-T7, S1-T1, S1-T2, S1-T3 | AC-23, AC-24, AC-25, AC-27 |
| REQ-STL-022 | S1-T4, S1-T5, S2-T7, S2-T8 | AC-22, AC-26, AC-28 |
