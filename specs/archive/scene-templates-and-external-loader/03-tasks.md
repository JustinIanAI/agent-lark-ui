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
7. Both slices are independently reviewable. **Slice 2 must not begin until
   Slice 1 tasks `S1-T1`..`S1-T5` are complete and Slice 1 verification is
   green** (no earlier parallel start; locked dependency).
8. All template inputs/static strings use the domain-separated sanitizer
   BEFORE validation: configured secrets (`scrubConfiguredSecrets`, exact +
   mixed-case/percent/`+` variants) are always scrubbed FIRST. Built-in
   generic regexes (Bearer/assignment) run only in free-text/diagnostic
   domains. URL-domain preservation applies ONLY to explicit schema-confirmed
   URL fields (`pr.url`, `review.url`, `contract.url`, `decision.url`) or
   string values that parse as valid `http://`/`https://` URLs, and it strips
   userinfo, sensitive query parameters and sensitive `#fragment` parameters
   (recursively for nested http(s) redirect URL parameter values); ANY value
   that is not a valid `http://`/`https://` URL — including arbitrary
   external fields named `url`/`*_url` — falls back to the full free-text
   pipeline (configured-first scrub then full built-in secret patterns) so
   validation can reject it. `$schema`/`$id` are configured-only structural
   literals; `https://json-schema.org/draft/2020-12/schema` stays exact and
   clean harmless URLs stay byte-identical. External template loading is
   cross-platform (macOS + Linux) with the honest local single-user threat
   model locked in ADR-STL-010; never gate positive loading on Linux or
   `/proc/self/fd`. All rendered
   outputs, descriptors, schemas, dry-run/live-send payloads, errors and
   diagnostics are domain-sanitized and C0/C1-normalized at template and
   CLI/MCP outward boundaries (ADR-STL-012). `sanitizeTemplateDiagnostic`
   single-line-normalizes every `why`/`hint`/stderr message (configured-first,
   all C0/C1→space, ≤300 chars).

## Baseline (from Phase 0 evidence)

- `origin/main` @ `89f670bf621644acbc282c9d232226fd5a532462` (`v0.6.1`)
- `npm test`: 549 pass / 0 fail
- `npm run check:leaks`: 104 files scanned, 0 findings
- `npm pack --dry-run --json`: 53 files, 0 `specs/` entries

---

# Slice 1 — Built-in PRD v2 scene templates (`contract-change`, `tech-decision`)

**Slice write scope**:
`src/templates/sanitize.mjs`, `src/templates/pr-review.mjs` (shared sanitization
+ optional `{secrets}` context; exports/ordinary behavior unchanged),
`src/templates/contract-change.mjs`, `src/templates/tech-decision.mjs`,
`src/templates/index.mjs`, `src/index.mjs`, `src/decision-send.mjs`,
`src/mcp-server.mjs`, `skills/agent-lark-ui/SKILL.md`,
`skills/agent-lark-ui/references/contract-change.json`,
`skills/agent-lark-ui/references/tech-decision.json`,
`examples/contract-change-request.json`, `examples/tech-decision-request.json`,
`README.md`, `docs/protocol.md`, `CHANGELOG.md`,
`test/template-sanitization.test.mjs`, `test/contract-change-template.test.mjs`,
`test/tech-decision-template.test.mjs`, `test/template-registry.test.mjs`,
`test/cli-template.test.mjs`, `test/mcp-server.test.mjs`,
`test/skill-drift.test.mjs`, `test/examples.test.mjs` (new/updated tests).

**Slice gate**: AC-01..AC-08, AC-22 (Slice 1 portion), AC-24 (built-in
portion), AC-25 (built-in portion), AC-28; full `npm test`, `npm run
check:leaks`, pack dry run, and code review approve Slice 1 before merge.

## S1-T0 — Shared sanitization module and `pr-review` context wiring

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-019, REQ-STL-020, REQ-STL-021, REQ-STL-022
- **ACs**: AC-13 (shared helpers), AC-14, AC-22 (pr-review compatibility), AC-23, AC-24, AC-25
- **Depends on**: Gate 1 approval
- **Write scope**: `src/templates/sanitize.mjs`,
  `src/templates/pr-review.mjs`, `test/template-sanitization.test.mjs`

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] `sanitizeTemplateText(value, secrets)` (free-text domain) runs
    `scrubConfiguredSecrets` FIRST (exact + mixed-case/percent/`+` variants),
    then built-in Bearer/assignment regexes on the scrubbed value (no blanket
    `https?://\\S+` redaction), scans embedded `https?://\\S+` tokens
    preserving valid clean http(s) URLs byte-identical while replacing tokens
    with userinfo/sensitive query params/sensitive `#fragment` params (e.g.
    `#access_token=`, `#id_token=`, `#signature=`)/nested unsafe http(s)
    redirect URL params/unparseable URL text wholly with `[REDACTED]`, then
    final `scrubConfiguredSecrets`; handles empty/invalid/missing secrets
    deterministically, never mutates inputs/secrets; regression
    `prefixSecret token=abc suffixSecret` with secrets
    `['prefixSecret','suffixSecret']` becomes `[REDACTED]` with no
    configured-secret fragment (including encoded variants), not fragmented by
    the built-in assignment regex; free-text URL `https://x.test/a#access_token=abc`
    becomes `[REDACTED]`; clean harmless
    `https://example.test/path?a=1#section-2` stays byte-identical;
  - [ ] `sanitizeTemplateUrl(value, secrets)` (structured URL domain ONLY for
    explicit schema-confirmed URL fields `pr.url`, `review.url`, `contract.url`,
    `decision.url` or values parsing as valid `http://`/`https://` URLs):
    configured-first scrub with `[REDACTED]` marker converted to URL-safe
    literal `REDACTED`; parses URL; invalid/NON-http(s) values delegate to full
    free-text `sanitizeTemplateText(value, secrets)` (configured-first then
    full built-in secret patterns) so validation rejects them with no leak
    (regression external field named `url` / `*_url` value
    `token=literal-secret` becomes `[REDACTED]`, not preserved); for valid
    http(s) URLs clears username/password, removes query params whose decoded
    name matches `/token|secret|password|passwd|authorization|api[_-]?key|signature/i`,
    parses `#fragment` as `&`-separated name/value pairs and removes entries
    whose decoded name matches the same sensitive regex (clearing `hash` when
    empty), recursively sanitizes remaining query/fragment parameter values
    that parse as valid http(s) redirect URLs (same userinfo/query/fragment
    rules, depth ≤3), returns clean harmless http(s) URLs byte-identical
    (including non-sensitive `#section-2`), unchanged original byte-identical;
    never applies Bearer/assignment/blanket URL regex to valid URL-domain
    values;
  - [ ] `sanitizeTemplateSchemaLiteral(value, secrets)` (structural literal
    for `$schema`/`$id`): configured-secret scrub only; clean
    `https://json-schema.org/draft/2020-12/schema` stays byte-identical;
  - [ ] `sanitizeTemplateDiagnostic(value, secrets, max=300)` scrubs configured
    secrets FIRST then `redactSensitiveText`, replaces every C0/C1
    (`\u0000-\u001f\u007f-\u009f`) including CR/LF/tab with one space, trims,
    truncates safely to ≤300 code units, re-scrubs configured secrets and
    re-normalizes controls; no raw secret/key/OS text leaks;
  - [ ] `sanitizeTemplatePayload(value, secrets)` domain-aware deep-copies
    plain objects/arrays bounded depth ≤16: `$schema`/`$id` keys use
    schema-literal (configured-only) domain, explicit URL fields and generic
    keys named `url` or ending `_url` use URL domain ONLY when the string value
    parses as valid `http://`/`https://` URL (otherwise full free-text
    fallback), other strings use free-text domain; normalizes CRLF/CR→LF, replaces
    disallowed C0/C1 with space while preserving `\t`/`\n`, rejects/sanitizes
    unsupported values fail-closed, never mutates source or returns aliases;
  - [ ] `assertSingleLineClean` rejects all C0/C1; `assertMultilineClean`
    requires CRLF/CR already normalized and rejects
    `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` while allowing
    tab/LF;
  - [ ] `pr-review` compatibility: exports (`TemplateValidationError`,
    `prReviewTemplate`, validate/assert/compile/getSchema helpers) unchanged;
    clean-input compile result, blocks, card, schema (`$schema` exact) and
    `skills/agent-lark-ui/references/pr-review.json` byte-identical; clean
    `pr.url` fixture `https://github.com/acme/service/pull/7` and summary
    `[查看 PR](...)` link preserved; optional `{secrets}` context scrubs
    secrets before validation and in title/summary/blocks/card/options/errors/
    missing hints; `secrets:[]` and unrelated configured secrets preserve
    byte-identical output; C0/C1 sanitization applies even with `secrets:[]`;
    `assertValidTemplateInput` still throws shared `TemplateValidationError`
    with `.result`;
  - [ ] source audit: sanitize module and updated pr-review module contain no
    eval/new Function/vm/dynamic import/require/child_process/user RegExp and
    no blanket `redactSensitiveText` call on URL/schema payload domains.
- [ ] Run focused tests; capture RED evidence.
- [ ] **GREEN — implement** `sanitize.mjs` with the locked domain functions
  (`sanitizeTemplateText`, `sanitizeTemplateUrl`,
  `sanitizeTemplateSchemaLiteral`, `sanitizeTemplatePayload`,
  `sanitizeTemplateDiagnostic`, `assertSingleLineClean`,
  `assertMultilineClean`) and wire `pr-review.mjs` methods to optional
  `context={secrets}` + domain-aware sanitization while preserving clean-input
  output/schema/reference compatibility.
- [ ] **REFACTOR**; run focused + full `npm test`.

## S1-T1 — `contract-change` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-001, REQ-STL-021, REQ-STL-022
- **ACs**: AC-01, AC-02, AC-22 (pr-review unaffected), AC-24, AC-25
- **Depends on**: Gate 1 approval, S1-T0 (shared sanitization)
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
    `validateContractChangeInput`, `assertValidContractChangeInput` (exact
    required export), `compileContractChangeInput`,
    `getContractChangeSchema`;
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
  - [ ] `source_agent` alias maps to `source_bot`; locked precedence:
    `source_bot` own-property presence wins when both present (exact
    `pr-review` behavior); both missing → missing `source_bot`;
  - [ ] validation failure on optional/unknown fields: unknown top-level key →
    `INVALID_TEMPLATE_INPUT` `errors[]` with `UNKNOWN_FIELD` at `field:'$'` and
    no raw key echo; unknown nested `contract` key → error at `contract` with
    no raw key echo; forbidden keys `__proto__`/`constructor`/`prototype` at
    any depth → `FORBIDDEN_KEY`; sparse arrays (`breaking_changes`, `risks`,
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
    calls; `assertValidContractChangeInput` is exported and throws shared
    `TemplateValidationError` (imported from `src/templates/pr-review.mjs`)
    with `.result` on invalid input and returns validation result on valid
    input;
  - [ ] `validate()` returns success shape without card building on valid input
    and same failure envelopes on invalid input; optional `{secrets}` context
    accepted by `validate`/`compile`/`getSchema`;
  - [ ] scrub-before-validate/output coverage (ADR-STL-012): configured secrets
    are scrubbed FIRST, then built-in Bearer/assignment patterns on free-text
    domains; active secrets (`LARK_APP_SECRET`, bearer-token etc.) in any
    input free-text string/list item/title/summary/options/table/image are
    redacted before validation/length/control checks and never appear in
    compiled request, blocks, card, schema, missing `why`/`hint` or error
    envelopes; configured secret overlapping built-in assignment/bearer text
    (e.g. secrets `['prefixSecret','suffixSecret']` around `token=abc`) is
    redacted whole with no fragment; `contract.url` uses URL-domain sanitizer
    (clean `https://github.com/...` preserved byte-identical, userinfo/
    sensitive query params and sensitive `#fragment` params removed); any
    invalid/non-http(s) value falls back to full free-text pipeline; secrets
    split across static text + field
    are covered; post-scrub bounds re-checked fail-closed; all diagnostics are
    single-line ≤300 with C0/C1 replaced by spaces; outward payloads
    domain-aware, CRLF/CR→LF and disallowed C0/C1 replaced per sanitizer;
  - [ ] controls: multiline fields always normalize CRLF/CR→LF then allow
    only `\n`/`\t`, rejecting other C0/C1 (`\u0000-\u0008`, `\u000b`,
    `\u000c`, `\u000e-\u001f`, `\u007f-\u009f`); single-line
    `contract.title`/`revision`/`path`/project/feature reject all C0/C1;
    locked behavior, no alternate "reject CR" branch.
- [ ] Run focused test file; capture failing output as RED evidence in PR/notes.
- [ ] **GREEN — implement** `src/templates/contract-change.mjs` following
  `src/templates/pr-review.mjs` pattern and design §4, using shared
  `sanitizeTemplateText`/`sanitizeTemplatePayload`/`sanitizeTemplateDiagnostic`
  and shared `TemplateValidationError`. Export from `src/index.mjs` (no other
  index changes).
- [ ] **REFACTOR**: reuse shared helpers from `src/templates/sanitize.mjs`; do
  not change `pr-review.mjs` exports, ordinary rendering, or schema/reference
  output (its Slice 1 sanitization changes are owned by S1-T0).
- [ ] Run `node --test test/contract-change-template.test.mjs
  test/templates-pr-review.test.mjs` and `npm test` — all pass.

## S1-T2 — `tech-decision` single-source template module

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-002, REQ-STL-021, REQ-STL-022
- **ACs**: AC-03, AC-04, AC-22 (pr-review unaffected), AC-24, AC-25
- **Depends on**: Gate 1 approval, S1-T0 (can run in parallel with S1-T1)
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
  - [ ] alternative rules: trimmed unique names; duplicate trimmed name fails
    `INVALID_TEMPLATE_INPUT` with locked error
    `{field:'alternatives[i].name', code:'DUPLICATE_ALTERNATIVE_NAME', ...}`;
    `pros`/`cons` each 1–10 strings each 1–500; optional `summary` 1–1000,
    `cost` 1–500, `risk` 1–500; unknown keys inside `decision` or
    `alternatives[i]` rejected at containing path with no raw key echo;
    forbidden keys rejected `FORBIDDEN_KEY`; sparse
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
  - [ ] `assertValidTechDecisionInput` is exported and throws shared
    `TemplateValidationError` with `.result`; controls handled per locked
    field-class matrix (multiline CRLF/CR→LF allowed tab/LF; single-line/list
    reject all C0/C1);
  - [ ] scrub-before-validate/output coverage (ADR-STL-012): configured secrets
    are scrubbed FIRST then built-in Bearer/assignment patterns on free-text
    domains; active secrets in any input free-text string/list item/
    alternative/table/image/option are scrubbed before validation and never
    appear in compiled request, blocks, card, schema, missing/error
    diagnostics; configured-secret overlap with built-in patterns is redacted
    whole; `decision.url` uses URL-domain sanitizer preserving clean URLs
    byte-identical and stripping userinfo/sensitive query params and sensitive
    `#fragment` params, invalid/non-http(s) values fall back to full free-text
    pipeline; all
    diagnostics single-line sanitized; outward payloads domain-aware and
    C0/C1-normalized; post-scrub bounds rechecked.
- [ ] Run focused test file; capture RED evidence.
- [ ] **GREEN — implement** `src/templates/tech-decision.mjs` per design §5
  using shared sanitizer and shared `TemplateValidationError`; export from
  `src/index.mjs`.
- [ ] **REFACTOR**; preserve `pr-review.mjs` exports/ordinary behavior/schema
  reference (sanitization wiring already owned by S1-T0).
- [ ] Run focused tests + `npm test` — all pass.

## S1-T3 — Registry built-ins, catalog base, CLI & MCP discovery/schema integration

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-003, REQ-STL-004, REQ-STL-005, REQ-STL-018 (catalog foundation)
- **ACs**: AC-05, AC-06, AC-07, AC-22 (intentional list updates), AC-24, AC-25
- **Depends on**: S1-T1, S1-T2 (both complete before this task starts)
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
    error shape preserved; pr-review invoked through registry/CLI/MCP also
    applies shared sanitization;
  - [ ] sanitization outward boundaries: CLI `--list-templates` descriptors,
    `--schema`, dry-run blocks/card/elements, live-send request/card, error
    payloads and stderr, MCP list descriptors/schema/tool results/errors all
    pass `sanitizeTemplatePayload`/`sanitizeTemplateDiagnostic` with active
    secrets; C0/C1 normalized; post-sanitize bounds fail-closed.
- [ ] Run focused tests; capture RED evidence.
- [ ] **GREEN — implement** registrations/catalog in `src/templates/index.mjs`;
  CLI `--list-templates` + catalog resolution + full payload sanitization in
  `src/decision-send.mjs`; MCP descriptor `source` + catalog use + payload
  sanitization in `src/mcp-server.mjs` (keep 9 tools and schemas); update
  `src/index.mjs` exports; update intentional existing test expectations for
  built-in/available lists.
- [ ] **REFACTOR**; confirm `src/templates/pr-review.mjs` exports, ordinary
  output and reference schema are unchanged by this task (shared sanitization
  changes are from S1-T0).
- [ ] Run focused tests + `npm test` — all pass.

## S1-T4 — Skill references, SKILL progressive disclosure, examples, docs

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-006, REQ-STL-007 (Slice 1 docs), REQ-STL-022 (Slice 1)
- **ACs**: AC-08, AC-22 (pr-review reference unchanged), AC-26 (Slice 1 portion)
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
    `MISSING_REQUIRED_EVIDENCE`, scrub/control policy), `docs/protocol.md`
    references scene templates and links to template schemas/Skill without
    breaking existing contract headings/tests, `CHANGELOG.md` adds the Slice 1
    entry under the existing `[Unreleased]` section; no dependency/version
    edits.
- [ ] Run `node --test test/skill-drift.test.mjs test/examples.test.mjs` —
  confirm fail (RED).
- [ ] **GREEN**:
  - generate `skills/agent-lark-ui/references/contract-change.json` and
    `tech-decision.json` from runtime schemas with a deterministic Node
    command importing `getContractChangeSchema`/`getTechDecisionSchema` and
    writing `JSON.stringify(schema, null, 2) + '\n'` (command recorded in PR
    notes);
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
- **Requirements**: all Slice 1 requirements (REQ-STL-001..007, 018, 019..022)
- **ACs**: AC-01..AC-08, AC-13, AC-14, AC-22 (Slice 1), AC-24, AC-25, AC-28
- **Depends on**: S1-T0, S1-T1..S1-T4
- **Write scope**: no production file changes expected (verification/evidence
  only in PR description or follow-up review notes; do not edit this capsule
  without contract update)

- [ ] Run full `npm test` — all tests pass, 0 fail.
- [ ] Run `npm run check:leaks` — 0 findings.
- [ ] Run `npm pack --dry-run --json` — verify 0 paths containing `specs/` and
  no unexpected new files outside documented Slice 1 deliverables.
- [ ] Verify `git diff --name-only origin/main...HEAD` matches Slice 1 write
  scope only; `skills/agent-lark-ui/references/pr-review.json` unchanged;
  `src/templates/pr-review.mjs` changes limited to shared sanitization/context
  wiring with exports/ordinary output unchanged; `package.json`/
  `package-lock.json` unchanged.
- [ ] Run code review (`/code-review` or repo equivalent) + security review for
  new templates/blocks/scrubbing; address findings with tests.
- [ ] Capture Slice 1 evidence and open/merge Slice 1 PR per approved workflow.
  Slice 2 work must not begin until Slice 1 through S1-T5 is complete, merged
  per approved workflow, and verification green (locked dependency; no parallel
  start exception).

---

# Slice 2 — Safe external declarative template loader (zero-code extension)

**Slice write scope**:
`src/templates/strict-json.mjs`, `src/templates/external-template.mjs`,
`src/templates/external-loader.mjs`, `src/templates/index.mjs`,
`src/templates/sanitize.mjs` (shared helper extensions if required),
`src/index.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs`,
`skills/agent-lark-ui/SKILL.md`, `README.md`, `docs/protocol.md`,
`CHANGELOG.md`, `test/template-sanitization.test.mjs` (Slice 2 additions),
`test/strict-json.test.mjs`, `test/external-template-format.test.mjs`,
`test/external-loader.test.mjs`, `test/external-template-compile.test.mjs`,
`test/template-catalog.test.mjs`, `test/cli-external-template.test.mjs`,
`test/mcp-external-template.test.mjs`, `test/security-external-template.test.mjs`,
`test/skill-drift.test.mjs` (Slice 2 token additions),
`test/cli-template.test.mjs`, `test/mcp-server.test.mjs` (intentional updates).
`bin/agent-lark-mcp.mjs` is verify-only (existing exit-code propagation; no
change). `src/templates/pr-review.mjs` remains as completed in S1-T0 (no
Slice 2 edits).

**Slice gate**: AC-09..AC-28, full `npm test`, `npm run check:leaks`, pack dry
run, security-focused review (adversarial checklist in design §11), and all
existing behavior/backward compatibility tests pass.

## S2-T1 — Strict JSON parser (`src/templates/strict-json.mjs`)

- **Status**: [ ] Not started
- **Requirements**: REQ-STL-009
- **ACs**: AC-09, AC-23, AC-24, AC-27
- **Depends on**: Slice 1 complete through `S1-T5` (locked; no earlier start)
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
  - [ ] field paths never echo unsafe/secret-looking key content: segments use
    a key only if it matches `^[A-Za-z0-9_.:-]{1,64}$`, otherwise fixed `[?]`
    segment preserving indices; test secret-looking key does not appear in
    error `field`/`why`; exact `FORBIDDEN_KEYS` `['__proto__','constructor',
    'prototype']` at every object depth;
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
    exact locked `RESERVED_FIELD_NAMES` (`__proto__`, `constructor`,
    `prototype`, `request_id`, `source_bot`, `source_agent`, `goal_id`,
    `item_id`, `kind`, `title`, `summary`, `detail_markdown`, `urgency`,
    `expires_at`, `allow_input`, `options`, `images`, `tables`, `subject_id`,
    `subject_revision`) rejected `RESERVED_FIELD_NAME`; type only
    `string|string_list`, `required` boolean, `max_length` defaults/ranges,
    `single_line` boolean only for string (reject on string_list
    `INVALID_CONTENT`), description/hint bounds; >32 fields rejected; unknown
    field def key `UNKNOWN_FIELD` no key echo; forbidden keys at every object
    depth rejected `FORBIDDEN_KEY` in definition/fields/subject/blocks/options/
    minimal_example/payloads before unknown-key checks;
  - [ ] placeholder parsing: `{{name}}` with declared fields tokenizes; unknown
    placeholder → `UNKNOWN_PLACEHOLDER`; malformed `{{`, `{{ name }}`, `}}`
    stray, `{{not-valid}}` → `INVALID_PLACEHOLDER_SYNTAX`; placeholder in
    disallowed leaf (`when_field`, `tone`, `expanded`, `img_key`, field defs,
    options) → `PLACEHOLDER_NOT_ALLOWED`; stray single braces literal allowed;
    raw template string length 20000 accepted / 20001 rejected
    `INVALID_LENGTH`; 64 placeholders accepted / 65 rejected `INVALID_LENGTH`
    per template string;
  - [ ] options aligned to protocol per kind: `kind` default `approval`; for
    `approval`, omitted options allowed (compile omits so protocol injects
    `DEFAULT_APPROVAL_OPTIONS`), explicit dense 2–4 accepted (4 ok, 5/1/0
    rejected `INVALID_OPTION`); for `single_choice` and `action_trigger`,
    omitted options rejected `INVALID_OPTION`, dense 1–10 accepted (10 ok,
    0/11 rejected), non-dense/sparse rejected; static option keys exactly
    `id,label,style,description,button_label` (`payload`/unknown rejected
    `INVALID_OPTION`); no placeholders; protocol validation on sanitized
    option view; `allow_input` is input boolean default `false` explicit for
    all kinds and card renderer behavior matches `src/hitl-card.mjs`
    (approval-only remark form); invalid `when_field` →
    `INVALID_WHEN_FIELD`; unknown/forbidden block types (`actions` →
    `FORBIDDEN_BLOCK_TYPE`, `table`/custom → `UNKNOWN_BLOCK_TYPE`); block
    leaf keys/static fields validated; `img_key` pattern/no `..`; callout tone
    enum; expanded boolean; block count 1–32;
  - [ ] static declaration sanitization at load: configured secrets scrubbed
    FIRST then free-text domain built-in scan (Bearer/assignment; clean URLs
    preserved; sensitive `#fragment` and sensitive query params on valid
    embedded http(s) URLs redacted) applied to `description`, field
    `description`/`hint`, template literal segments, option strings, static
    block values; `minimal_example` sanitized through domain-aware
    `sanitizeTemplatePayload` (explicit URL fields/valid http(s) values keep
    URL domain strips userinfo/sensitive query/sensitive fragment; clean URL
    fields preserved byte-identical; arbitrary `url`/`*_url` values that are
    not valid http(s) URLs fall back to full free-text pipeline; `$schema`/
    `$id` configured-only structural) before bounds/protocol validation;
    stored frozen declaration view contains no raw secrets; post-scrub
    bounds/controls revalidated fail-closed; no blanket
    `redactSensitiveText` over URL/schema fields;
  - [ ] `minimal_example` required object; scrubbed/normalized copy stored
    (configured secrets redacted configured-first, clean URLs/`$schema`
    preserved, valid http(s) URL fragments sanitized, arbitrary
    `url`/`*_url` invalid/non-http(s) values full free-text fallback,
    CRLF/CR→LF); regression `minimal_example` field arbitrarily named `url`
    with value `token=literal-secret` becomes `[REDACTED]` (no leak in
    stored example/schema/static declaration view); example failing compile (missing field, output
    bound, hidden/control) wraps exactly as loader error
    `{code:'INVALID_EXTERNAL_TEMPLATE', detail_code:'INVALID_EXAMPLE',
    field:'minimal_example', why:'minimal_example did not compile (<compile
    code>)', hint:'Fix minimal_example so it compiles against this template.'}`
    with no raw values/template built;
  - [ ] domain sanitizer regressions: configured secrets take precedence over
    built-in patterns in free text (`prefixSecret token=abc suffixSecret`
    becomes `[REDACTED]`, no secret fragment including mixed-case/percent/`+`
    forms); clean harmless `https://...` URLs in free-text markdown (incl.
    harmless `#section`) and valid http(s) `url`/`*_url` fields stay
    byte-identical; URL fields strip userinfo/sensitive query params and
    sensitive `#fragment` params (`#access_token=`, `#id_token=`,
    `#signature=`); nested http(s) redirect URL query/fragment param values
    sanitized recursively (depth ≤3); non-URL values in arbitrary external
    fields named `url`/`*_url` (e.g. `token=literal-secret`) fall back to
    full free-text pipeline -> `[REDACTED]`;
    `$schema: 'https://json-schema.org/draft/2020-12/schema'` stays exact
    through `getSchema()` and payload sanitization; schema example still
    compiles;
  - [ ] definition validation returns all errors for a declaration (sorted
    deterministic order), all `why`/`hint` passed through
    `sanitizeTemplateDiagnostic` with secrets (single-line ≤300, C0/C1→space),
    and never mutates input or prototype.
- [ ] **RED — write failing tests (compile pipeline)** for:
  - [ ] valid compile: `ok:true`, `source:'external'`, `schema_version:'1.0'`,
    `request` normalized by `validateDecisionRequest`, `blocks` include
    declared blocks in order + final actions, all pass `validateBlocks`/
    `renderBlocksToElements`, card schema 2.0/header title
    `[<template> · <source_bot>] <title>` ≤200/`headerTemplateFor`;
  - [ ] interpolation: single pass no recursion; values containing
    `{{other}}`, `$&`, `$1`, `$'`, `\\` remain literal; string_list joins
    `- item` lines; missing optional string → `''`; missing optional
    string_list → `''`; `when_field` omits block for absent/blank/empty-list
    field, keeps otherwise; `divider` output; static image with alt template;
    empty optional subject id/revision omitted, present rendered trimmed ≤200;
    kind/options defaults & explicit static options per-kind matrix
    (approval omitted → protocol default; single_choice/action_trigger
    required explicit); implicit common fields validation + exact
    `source_agent` alias precedence; `allow_input` explicit boolean default
    `false`;
  - [ ] pre-join budget / amplification controls (locked): raw input total
    >262144 rejected `INVALID_LENGTH` before any scrub/allocation (262144
    accepted subject to per-field caps); `string_list` max 20 items accepted,
    21 rejected required-missing/optional-INVALID_LENGTH per kind; 64 repeated
    max-length placeholders rejected `INVALID_LENGTH` on template path before
    join/pieces allocation; predicted leaf bounds (title 200, summary 4000,
    subject 200, markdown 20000, block titles/alt 200) and cumulative rendered
    cap 262144 enforced before allocation; post-scrub growth beyond cap fails
    closed `INVALID_LENGTH`; no partial output/allocation and no truncation;
  - [ ] input validation: required missing/blank/wrong-type/null/over-length/
    disallowed-control → `MISSING_REQUIRED_EVIDENCE` self-healing entries with
    declaration hint/generic hint; optional wrong type/over-length/blank item/
    sparse array → `INVALID_TEMPLATE_INPUT` `errors[]`; unknown top-level input
    key → single anonymized `UNKNOWN_FIELD` error `field:'$'` (does not echo
    unknown key); forbidden keys at any input depth rejected `FORBIDDEN_KEY`
    no pollution; unknown template field types (object/number for string)
    rejected `INVALID_TYPE`;
  - [ ] compiled output errors: `title_template` output blank/over 200/newline
    → structured `INVALID_TEMPLATE_INPUT` on `title_template`; summary output
    blank/over 4000/disallowed controls → structured error; subject output
    over 200/blank control reject; block markdown/title/alt blank/over limits
    reject; block count >64 reject; render errors field path exact; no
    truncation; protocol validation failure mapping returns structured
    envelopes; post-sanitize bounds/card failure returns
    `TEMPLATE_COMPILE_ERROR`;
  - [ ] `validate()` returns success without blocks/card and failure envelopes
    matching compile; `getSchema(context?)` generated draft 2020-12 schema:
    strict object, required + declared field properties/limits,
    `string_list` `maxItems:20`, source_bot/source_agent anyOf, common fields
    (`allow_input` default false), sanitized description; `minimal_example`
    deep copy/scrubbed; mutating returned schema/example does not alter
    template; repeated calls deterministic; input/definition not mutated;
  - [ ] full scrubbing coverage (ADR-STL-012): compile with `{secrets:[...]}`
    scrubs configured secrets FIRST (exact + mixed-case/percent/`+` variants)
    in all input free-text strings/common fields/list items before validation/
    length/controls; rendered title/summary/subject/all block leaves/header/
    card/options (including default approval options) domain-sanitized; static
    description/hints/labels/button labels/template literals/example/schema
    contain no declared or active secrets; built-in Bearer/assignment patterns
    redacted on free-text after configured-first but clean `https://` URLs
    preserved; structured explicit URL fields/valid http(s) values use URL
    domain (strip userinfo/sensitive query/sensitive fragment, nested redirect
    sanitized) and invalid/non-http(s) `url`/`*_url` values fall back to full
    free-text; `$schema`/`$id` configured-only structural; `secrets:[]` and unrelated secrets yield
    byte-identical clean outputs; secret in an error-triggering value never
    appears in `why`/`hint`/errors/missing; diagnostics single-line ≤300 with
    C0/C1→space (configured-first, may use generic URL redaction); outward
    payload domain-aware sanitization normalizes CRLF/CR→LF and replaces
    disallowed C0/C1 while preserving tab/LF in valid multiline content; active
    secret list not mutated; compiled/template objects frozen and not mutated;
  - [ ] C0/C1 matrix: multiline fields normalize CRLF/CR→LF and allow tab/LF;
    reject U+0000–0008, U+000B, U+000C, U+000E–001F, U+007F–009F in text;
    single-line fields/outputs/list items reject all C0/C1 including CR/LF/tab;
    rejects occur with structured errors, not silent stripping; diagnostics
    replace all controls (incl newline/tab) with spaces, outward payload
    sanitizer replaces disallowed C0/C1 and normalizes CR;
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
    `MAX_EXTERNAL_FIELDS=32`, `MAX_EXTERNAL_BLOCKS=32`,
    `MAX_EXTERNAL_LIST_ITEMS=20`, `MAX_EXTERNAL_TEMPLATE_STRING_CHARS=20000`,
    `MAX_EXTERNAL_PLACEHOLDERS_PER_STRING=64`,
    `MAX_EXTERNAL_INPUT_CHARS=262144`, `MAX_EXTERNAL_RENDERED_CHARS=262144`,
    `MAX_DIAGNOSTIC_CHARS=300`, `FORBIDDEN_KEYS`, `RESERVED_FIELD_NAMES`,
    filename regex, etc.);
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
  - [ ] cross-platform positive loading (macOS + Linux, runs natively):
    - [ ] explicit file load valid declaration works on macOS and Linux
      (`process.platform` macOS/linux) — no Linux-only gate, no
      `/proc/self/fd` dependency, no non-Linux fail-closed envelope; required
      open flags use `fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (no
      `O_CLOEXEC`/`O_DIRECTORY` requirement) and if `O_NOFOLLOW`/`O_NONBLOCK`
      are unavailable on an unsupported platform fail closed
      `TEMPLATE_PATH_UNSAFE` without dropping flags;
    - [ ] directory load valid declarations works on macOS and Linux (same
      native test run; CI acceptance records macOS primary + Linux);
    - [ ] zero configured sources returns `{ok:true, templates:[],
      sources:{file_count:0, dir_count:0}}` without platform probe or any
      path access;
    - [ ] canonical root & path safety (same on macOS + Linux):
      `path.resolve` then reject non-string/empty/NUL/C0 and any `..` path
      segment or path escape via `path.relative` containment
      (`TEMPLATE_PATH_UNSAFE`); directory source rejects final root symlink
      (`lstatSync`), `canonicalRoot = realpathSync(resolvedDir)`; explicit
      file rejects final leaf symlink (`lstatSync`), `canonicalRoot =
      realpathSync(dirname(resolved))`, `resolvedPath =
      join(canonicalRoot, basename)` with containment check (system ancestor
      canonicalization such as macOS `/var -> /private/var` allowed);
    - [ ] symlink/path safety: explicit file symlink (to valid json outside or
      inside) rejected `TEMPLATE_PATH_UNSAFE` without loading target; explicit
      dir final component symlink rejected; any symlink along relative path
      segments from canonical root (intermediate ancestor or leaf) rejected
      by `lstatSync` check `TEMPLATE_PATH_UNSAFE` without following target
      (canonicalizing a system ancestor like `/var` is allowed, user-supplied
      symlinks are not); directory containing matching-name symlink entry to
      outside/inside file rejected; symlink to directory named `x.json`
      rejected; non-matching symlink named `README` ignored (never read);
      symlink loops (`a -> b`, `b -> a`) rejected `TEMPLATE_PATH_UNSAFE`;
      `.`/`..` path components and empty path rejected
      `TEMPLATE_PATH_UNSAFE`; hardlink is regular file (allowed if content
      valid);
    - [ ] descriptor/TOCTOU semantics (cross-platform): source audit
      `external-loader.mjs` uses `realpathSync` only to canonicalize the
      configured root/parent and `lstatSync` only for the documented
      symlink/non-regular checks; leaf file and every directory candidate is
      opened exactly once with
      `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`
      (`ELOOP`/`ENOTDIR`/`EISDIR` -> `TEMPLATE_PATH_UNSAFE`,
      `ENOENT`/`EACCES` -> `TEMPLATE_IO_ERROR`); `fstatSync(fd)` verifies
      `isFile()` and `size <= MAX_TEMPLATE_FILE_BYTES`; content is read ONLY
      from that opened fd in 64 KiB chunks bounded at cap+1 with re-`fstat`
      on the same fd (same dev/ino/regular/size), closed in `finally`, never
      reopened by path; spy/fd tests assert the flags and that content is
      never read with `readFileSync(path)`/`readFile(path)`/second path open;
      directory root opened once with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
      `fstatSync(rootFd).isDirectory()` verified, entries enumerated via
      `readdirSync(canonicalRoot, {withFileTypes:true})` (direct entries only,
      no recursion, ≤1024 entries `TEMPLATE_DIR_TOO_MANY_ENTRIES`, ≤64
      matching candidates `TEMPLATE_DIR_TOO_MANY_FILES`, deterministic sorted
      basenames, non-matching ignored), each candidate lstat/containment/
      single open/fstat/bounded read/close;
    - [ ] honest threat model / residual risk tests: tests assert observable
      fail-closed conditions (symlinks, FIFO, directory named `*.json`,
      traversal, oversized, symlink swap before open) and do NOT assert an
      impossible atomic guarantee against same-UID concurrent attacker
      parent-directory swap-and-restore on macOS (Node lacks `openat(2)`
      bindings); swap attempts observable during enumeration/open fail closed
      where detectable; source audit documents the residual risk rather than
      claiming it impossible or disabling macOS;
  - [ ] special files (macOS + Linux positive): FIFO/directory named
    `bad.json` in dir rejected `TEMPLATE_PATH_UNSAFE`; directory named
    `file.json` explicit rejected; FIFO explicit rejected without hanging
    (`O_NONBLOCK` + `fstatSync(fd).isFile()`; POSIX test uses `mkfifo` with
    timeout guard, always runs directory/socket stand-in rejection);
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
    basename, field, detail_code:<specific>, why, hint}`; minimal_example
    compile failure wrapped as exactly one entry
    `{code:'INVALID_EXTERNAL_TEMPLATE', source, basename,
    detail_code:'INVALID_EXAMPLE', field:'minimal_example',
    why:'minimal_example did not compile (<compile code>)',
    hint:'Fix minimal_example so it compiles against this template.'}` (no raw
    values); no templates returned;
  - [ ] diagnostics safety: errors never contain absolute paths, env value,
    file content, or secret values; sanitized `basename` only when matching safe
    charset/truncated ≤80 and scrubbed; unsafe basename reported `null`;
    source `'file'|'dir'|'env'` correct; OS error mapping doesn't leak raw
    message/path; injected loader secrets scrub diagnostics (including static
    declaration view/options/hints/example) configured-first; every
    `why`/`hint` passes `sanitizeTemplateDiagnostic` (single-line ≤300,
    C0/C1→space); outward loader payloads pass domain-aware
    `sanitizeTemplatePayload` (clean URLs/`$schema` preserved);
  - [ ] atomic/fail-fast: directory with one valid + one invalid file returns
    `ok:false` and zero templates; sorted deterministic first error; no global
    registry mutation (`listTemplates()` unchanged after load success/failure);
    loader result templates frozen and sorted.
- [ ] Run focused tests; capture RED evidence.
- [ ] **GREEN — implement** cross-platform path/open helpers (macOS + Linux):
  `hasPathControl`, `rejectTraversal` (`..` segment + `path.relative`
  containment), canonical root via `realpathSync`, `lstatSync` checks
  rejecting symlinks along relative segments and final root/leaf symlinks,
  single `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` leaf
  and directory candidate opens, `fstatSync` `isFile()`/size cap/directory
  check, fd-only 64 KiB bounded read/`read`/re-`fstat`/close in `finally`,
  directory enumeration via `readdirSync(canonicalRoot, {withFileTypes:true})`
  with entry/file caps and sorted basenames; no Linux-only platform gate, no
  `/proc/self/fd` dependency, no `O_CLOEXEC`/`O_DIRECTORY` requirement, no
  `readFileSync(path)`/path reopen; document honest local single-user threat
  model + macOS same-UID parent swap residual risk; parser integration,
  definition/builder integration with shared domain sanitizer, scrubbed error
  mapping, deterministic fail-fast.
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
    (locked snapshot semantics; tested); per-catalog isolation: two catalogs
    with different external names do not see each other, global
    `getTemplate`/`listTemplates` never includes externals;
  - [ ] `registerTemplate` duplicate `.code='TEMPLATE_NAME_CONFLICT'` (existing
    registry behavior preserved); invalid definitions still fail existing
    validations;
  - [ ] deterministic driven tests: two loads same dir produce same template
    descriptors/names; catalog descriptors mutation doesn't affect future
    descriptors; `listTemplateDescriptors({secrets})` and
    `compileTemplate(name,input,{secrets})` sanitize descriptors/results/errors
    with active secrets and C0/C1 normalization; post-sanitize bounds failure
    fails closed.
- [ ] Run focused tests; RED evidence.
- [ ] **GREEN — implement** catalog overlay/collision checks/export wiring;
  loader directly checks reserved/built-in/base-registry names and incremental
  duplicate external names (no circular dependency on catalog helper);
  descriptors/results/errors passed through domain-aware sanitization
  (configured-first; clean URLs/`$schema` preserved).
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
    repeated flag occurrences take the **last occurrence** (locked to existing
    value-flag parser style, test both flags); missing value (next token starts
    with `--` or end) or empty value throws `UsageError` (exit 2); allowed only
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
  - [ ] CLI active secret + C0/C1 sanitization: env secret values passed to
    loader diagnostics and every template compile/validate/getSchema
    (`pr-review` included) context from `io.env`; test secret in template
    declaration/example/options/labels/hints/input/error never appears in
    stdout/stderr/JSON; configured secrets scrubbed configured-first; C0/C1 in
    diagnostics replaced single-line; clean URLs and `$schema` preserved in
    `--schema`/dry-run/list output; `--list-templates`, `--schema`, dry-run
    success (including `blocks`/`card`/`elements`), live-send request/card,
    loader failure JSON and error envelopes pass through domain-aware
    `sanitizeTemplatePayload` (CRLF/CR→LF, disallowed C0/C1→space, bound
    recheck fail-closed) and stderr via `sanitizeTemplateDiagnostic`; spy
    confirms live transport receives only sanitized request/card;
  - [ ] platform behavior: positive external CLI loading tests run natively
    on both macOS and Linux (no Linux-only skip/gate, no non-Linux fail-closed
    envelope); configured valid template files/dirs load on macOS primary host
    and Linux; env ignored modes never call loader on any platform; invalid
    traversal/symlink/non-regular/oversized inputs fail closed on both
    platforms; URL fragment/free-text fallback behavior covered at CLI output
    boundaries;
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
- **Write scope**: `src/mcp-server.mjs`, `test/mcp-external-template.test.mjs`,
  `test/mcp-server.test.mjs` (intentional updates only),
  `test/security-external-template.test.mjs` (MCP leaks section);
  `bin/agent-lark-mcp.mjs` verify-only no change.

### TDD steps

- [ ] **RED — write failing tests** for:
  - [ ] `createMcpServer({templateFile})`, `{templatesDir}`, and env
    `agent-lark-mcp` subprocess for `process.env` path) load external
    templates; tests never mutate `process.env` directly. explicit options override env; empty env no externals; multiple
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
    bytes), returns 1; success path unchanged (existing tests); `bin`
    wrapper exit propagation locked by an added subprocess test;
  - [ ] tool surface unchanged: existing 9 tool names exactly, no new tool
    path args/input fields added; input schemas for all 9 tools remain
    byte/structurally equal to baseline; server does not expose any tool to
    reload templates at runtime;
  - [ ] active secrets from MCP env redact secret values (configured-first) and
    normalize C0/C1 in EVERY domain-aware output: external/built-in compile
    results, dry-run blocks/card/elements, live-send request/card,
    `get_decision_template_schema` (`$schema` preserved exact),
    `list_decision_templates` descriptors, unknown-template error, all tool
    results/errors/missing hints and server startup stderr; compile/validate/
    getSchema receive `{secrets: activeSecrets()}` for all templates including
    `pr-review`/`contract-change`/`tech-decision`; post-sanitize bounds/card
    failure is fail-closed `INTERNAL_ERROR`;
  - [ ] platform behavior: positive external MCP loading tests run natively
    on both macOS and Linux (no Linux-only skip/gate, no non-Linux
    fail-closed); configured valid external sources load and serve
    list/schema/send on macOS primary host and Linux; invalid configured
    sources throw `ExternalTemplateLoadError` with structured scrubbed
    errors; zero sources starts normally; URL fragment/fallback scrubbing
    covered in MCP outward results;
  - [ ] `runMcpStdio` startup failure message uses `sanitizeTemplateDiagnostic`
    with env secrets (single-line ≤300, all C0/C1→space); stdout remains empty
    of JSON-RPC bytes;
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
  - [ ] public exports from `src/index.mjs`: all Slice 1/2 names in design
    §9.5 exist and are functions/constants/classes with expected types
    (including `assertValidContractChangeInput`,
    `assertValidTechDecisionInput`, new `MAX_EXTERNAL_*`/`MAX_DIAGNOSTIC_CHARS`/
    `FORBIDDEN_KEYS`/`RESERVED_FIELD_NAMES` constants); existing exports
    preserved; no duplicate/ambiguous names;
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
    payloads in JSON, nested input/options/blocks/example unknown keys do not
    pollute `Object.prototype`; configured-first secrets never appear in CLI
    stdout/stderr/JSON (list/schema/dry-run/live payload), MCP results/errors/
    startup stderr, schema/list output, loader errors, built-in outputs; clean
    URLs/`$schema` preserved, valid http(s) URL userinfo/sensitive query/
    sensitive fragment params stripped, nested redirect params sanitized,
    arbitrary non-URL `url`/`*_url` values full free-text fallback;
    configured-secret overlap with built-in Bearer/assignment patterns redacted
    whole; symlink (leaf/intermediate/entry/candidate/loop), FIFO, directory
    named `*.json` and observable swap attempts rejected `TEMPLATE_PATH_UNSAFE`
    on macOS and Linux (CLI + loader + MCP); source audit confirms loader uses
    `realpathSync` only to canonicalize root/parent and `lstatSync` only for
    documented symlink/non-regular checks, single `fs.openSync(resolvedPath,
    O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` for leaf/candidates, `fstatSync`
    `isFile()`/size, fd-only bounded chunk read/re-`fstat`/close, zero
    `readFileSync(path)`/path reopen, no Linux-only platform gate, no
    `/proc/self/fd` dependency, no `O_CLOEXEC`/`O_DIRECTORY` requirement;
    honest local single-user threat model documents macOS same-UID concurrent
    parent-directory swap-and-restore as out-of-scope residual risk (tests do
    not assert an impossible atomic guarantee); amplification limits enforce
    pre-join budget; no eval/Function/vm/dynamic import/require/
    child_process/RegExp constructor in
    `src/templates/{sanitize,pr-review,contract-change,tech-decision,strict-json,external-template,external-loader,index}.mjs`;
    `package.json` files filter still excludes `specs/`.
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
  scope plus completed Slice 1 files; verify
  `src/templates/pr-review.mjs` has only S1-T0 shared sanitization/context
  wiring with exports/ordinary behavior/reference schema unchanged,
  `skills/agent-lark-ui/references/pr-review.json` unchanged, protocol/store/
  receipt/lifecycle files, `package.json`, `package-lock.json` unchanged, and
  `bin/agent-lark-mcp.mjs` unchanged.
- [ ] Run security review against design §11 adversarial checklist (path/
  symlink/FIFO, prototype pollution, JSON ambiguity, injection, scrubbing,
  control chars, raw card escape, resource limits, no code exec, MCP path
  surface, leak channels); address any findings with tests and record
  evidence.
- [ ] Run code review; address findings; re-run full verification.
- [ ] Capture final evidence (test counts, leak scan, pack file count, diff
  scope) for the Slice 2 PR; positive external loader tests (explicit file,
  directory, symlink/FIFO/traversal/size fail-closed, single-open/fd-only
  read source audit, hardlink, canonical ancestor) run natively on
  macOS (primary host) and Linux; acceptance evidence records both platforms
  (no Linux-only runner requirement, no non-Linux fail-closed envelope);
  honest local single-user threat model + macOS same-UID parent swap residual
  risk documented; URL fragment/non-URL fallback tests included; merge/
  release/registry updates only per LoopX gates and human approval.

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
| REQ-STL-019 | S1-T0, S1-T1, S1-T2, S1-T3, S2-T2, S2-T3, S2-T4, S2-T5, S2-T6 | AC-13, AC-15, AC-18, AC-19 |
| REQ-STL-020 | S1-T0, S1-T1, S1-T2, S2-T2, S2-T3, S2-T5, S2-T6 | AC-14, AC-16 |
| REQ-STL-021 | S2-T1..S2-T7, S1-T0, S1-T1, S1-T2, S1-T3 | AC-23, AC-24, AC-25, AC-27 |
| REQ-STL-022 | S1-T0, S1-T4, S1-T5, S2-T7, S2-T8 | AC-22, AC-26, AC-28 |
