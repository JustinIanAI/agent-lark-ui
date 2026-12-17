# 01 — Architecture Decisions

- **Status**: DRAFT (Pending Human Approval — Gate 1 not requested in Phase 0)
- **Feature**: `scene-templates-and-external-loader`
- **Base**: `agent-lark-ui` `v0.6.1` (`89f670bf621644acbc282c9d232226fd5a532462`)
- **Revision**: Initial Phase 0 Spec Anchor

All decisions below are proposals for the two implementation slices. IDs are
stable and referenced by `02-design.md`, `03-tasks.md`, and `04-contract.md`.

---

## ADR-STL-001 — Split into two cohesive vertical slices that reuse the existing safe pipeline

- **Status**: PROPOSED
- **Context**: Direction A introduces two capabilities: built-in PRD v2 scene
  templates and a zero-code external declarative loader. Both must reuse the
  existing `blocks[]` IR, `DecisionRequest` validator, Card 2.0 renderer, and
  CLI/MCP surfaces without destabilizing `pr-review` or the store/receipt work
  shipped in `v0.6.1`.
- **Decision**:
  1. **Slice 1 — Built-in PRD v2 high-frequency scene templates**:
     `contract-change` and `tech-decision`, each a self-contained single-source
     module matching `pr-review.mjs` conventions, registered in the built-in
     template registry and exposed through CLI/MCP/schema/Skill drift locks.
  2. **Slice 2 — Safe external declarative template loader**: strict JSON
     parser, declarative definition validator/compiler/schema generator, safe
     filesystem loader, collision-free per-invocation/per-server catalog,
     CLI/MCP integration, and scrubbing/normalization.
  3. Both slices compile **only** to the existing allowlisted `blocks[]` IR and
     `DecisionRequest` schema, and render cards only through
     `renderBlocksToElements()` + the shared Card 2.0 construction conventions.
  4. No new runtime dependency; Node.js built-in modules only.
- **Consequences**:
  - Slice 1 can merge independently and improves the common PRD v2 workflow
    immediately; Slice 2 stacks on the Slice 1 registry/catalog.
  - Duplication of small validation helpers between built-in template modules
    is acceptable to avoid refactoring `pr-review.mjs` (whose behavior and
    public API must stay byte-compatible).
  - Every template—built-in or external—shares the same evidence error shape,
    `allow_input: false` default, safe blocks validation, and protocol check.
- **Alternatives rejected**:
  - One monolithic slice: mixes template content risk with loader/filesystem
    security risk and makes review/tests harder to isolate.
  - Building external templates as JS plugins/ESM imports: violates the
    zero-code/fail-closed requirement and introduces arbitrary code execution.
  - Emitting raw Card 2.0 JSON from templates: bypasses the safe IR and invites
    malformed/unsafe cards.

---

## ADR-STL-002 — `contract-change` is a Gate 1 contract/spec approval template with explicit identity, revision, and impact evidence

- **Status**: PROPOSED
- **Context**: Gate 1 needs a consistent evidence contract before implementation
  starts: which contract/feature is being approved, at what revision, what is
  locked, what scope/breaking impact exists, and what rollback/risk notes the
  approver should see. Raw `DecisionRequest`s vary per agent and cannot
  self-heal missing evidence.
- **Decision**:
  1. Add single-source module `src/templates/contract-change.mjs` exporting:
     `CONTRACT_CHANGE_TEMPLATE = 'contract-change'`,
     `CONTRACT_CHANGE_SCHEMA_VERSION = '1.0'`, `DEFAULT_CONTRACT_CHANGE_OPTIONS`,
     `ContractChangeValidationError` (or shared
     `TemplateValidationError`-compatible error shape), `contractChangeTemplate`,
     `validateContractChangeInput`, `assertValidContractChangeInput`,
     `compileContractChangeInput`, `CONTRACT_CHANGE_JSON_SCHEMA`,
     `CONTRACT_CHANGE_MINIMAL_EXAMPLE`, `getContractChangeSchema`.
     Its module-local `getSchema` alias is attached to the template object but
     not re-exported as a conflicting name from `src/index.mjs`.
  2. Required evidence:
     - `request_id` matching `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`;
     - `source_bot` (or `source_agent` alias) 1–64 chars;
     - `contract` object with required `project` (1–120 chars,
       `^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$`), `feature` (1–64 chars,
       `^[a-z0-9][a-z0-9._-]{0,63}$`), `title` (1–300 chars), `revision`
       (7–64 hex chars covering commit SHA and raw SHA-256);
       optional `path` (1–400 chars, no control chars) and `url` (http(s),
       ≤ 2000 chars);
     - `locked_decisions` (1–4000 chars, multiline allowed);
     - `scope_impact` (1–2000 chars, multiline allowed; scope boundaries and
       breaking/non-breaking impact).
  3. Optional evidence:
     - `breaking_changes` (dense string array ≤ 20 items, each 1–1000 chars);
     - `risks` (dense string array ≤ 20 items, each 1–1000 chars);
     - `rollback_notes` (1–2000 chars);
     - `evidence_markdown` (1–20000 chars);
     - `images` (≤ 5 protocol `ImageSpec`s), `tables` (≤ 3 protocol
       `TableSpec`s);
     - `options` (2–4 valid `agent_hitl_v1` options), `goal_id`, `item_id`,
       `urgency`, `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`;
     `DEFAULT_CONTRACT_CHANGE_OPTIONS = [{id:'approve_contract',
     label:'✅ 批准契约', style:'primary'}, {id:'revise_contract',
     label:'✏️ 退回修订', style:'default'}, {id:'reject_contract',
     label:'❌ 拒绝契约', style:'danger'}]`; `allow_input` defaults `false`.
  5. Subject auto-binding: `subject_id = contract:<project>:<feature>`
     (guaranteed length ≤ `194` < protocol limit `200` by field bounds) and
     `subject_revision = contract.revision` (≤ 64 < 200).
  6. Validation mirrors `pr-review`: missing/blank/wrong-type/over-limit/
     control-invalid required evidence returns `{ok:false,
     code:'MISSING_REQUIRED_EVIDENCE', template:'contract-change',
     missing:[{field,why,hint}], errors?}`; optional malformed values and
     unknown fields return `INVALID_TEMPLATE_INPUT` with `{field, code, why,
     hint}`; final `validateDecisionRequest` errors map to the same envelopes;
     inputs are never mutated; inputs are read as plain objects only.
- **Consequences**:
  - Contract-change decisions get stable supersede semantics keyed by
    contract identity and revision.
  - `project`/`feature` length/pattern bounds keep `subject_id` within protocol
    limits without silent truncation/collision.
  - `revision` is content-addressable hex only; non-hex labels are rejected with
    a precise hint.
- **Alternatives rejected**:
  - Free-form `contract` string: harder to bind supersede and validate.
  - Truncating `subject_id`: could collide distinct contracts.
  - Requiring a hard-coded PR object: contract/spec Anchor may exist before a PR
    or use a spec file path; optional `path`/`url` covers links.

---

## ADR-STL-003 — `contract-change` compiles to a bounded safe blocks layout with self-describing schema

- **Status**: PROPOSED
- **Context**: Approvers need a readable single card: contract identity and
  revision, locked decisions, scope/breaking impact, risks/rollback, optional
  evidence, and one-click actions. The layout must stay within the safe block
  IR limits and match `pr-review` conventions.
- **Decision**:
  1. Card header: `schema: '2.0'`,
     `config: {wide_screen_mode:true, update_multi:true}`; header title
     `truncateText("[Contract Change · " + source_bot + "] " + request.title, 200)`;
     request `title = truncateText(contract.project + "/" + contract.feature +
     ": " + contract.title, 200)`; header template =
     `headerTemplateFor(request)` (approval → orange; critical urgency → red).
  2. Blocks, in deterministic order:
     - `summary` — contract identity line, revision (`revision` code), optional
       `[查看契约](url)` or `path`, blank line, `locked_decisions`;
     - `callout` (`tone:'info'`, title `范围与影响`, markdown `scope_impact`);
     - if `breaking_changes` non-empty: one or more `callout` (`tone:'warning'`,
       title `破坏性变更` / `破坏性变更 (i/n)`) with `- ` bullet lines,
       chunked at `MAX_BLOCK_MARKDOWN - 256`;
     - if `risks` non-empty: chunked `callout` warning `风险提示`;
     - if `rollback_notes` present: `callout` (`tone:'info'`, title `回滚预案`,
       markdown `rollback_notes`);
     - if `evidence_markdown` present: chunked `collapsible` (`title`
       `查看完整证据` / `查看完整证据 (i/n)`, `expanded:false`, markdown
       `evidence_markdown`, chunks concatenated with `---` separator);
     - each protocol `images` entry as `image` block; each extra `tables` entry
       as `table` block;
     - final `actions` block `{type:'actions', request}` where `request` is the
       normalized protocol request.
  3. Every block list passes through `renderBlocksToElements()` (fail closed on
     unknown/sparse/over-limit/control/nesting errors); final DecisionRequest
     passes `validateDecisionRequest()`.
  4. `getContractChangeSchema()` returns a fresh defensive copy of
     `{template:'contract-change', schema_version:'1.0', json_schema,
     minimal_example}`; schema is JSON Schema draft 2020-12 with
     `additionalProperties:false`, explicit required fields, `anyOf`
     source_bot/source_agent, and bounded properties. `minimal_example`
     compiles `ok:true` through `compileContractChangeInput`.
- **Consequences**:
  - Card layout is deterministic and testable via block type sequences and
    tags.
  - Large optional evidence fails closed at block limits instead of producing an
    invalid card.
  - Schema drift can be locked by a JSON reference file generated from
    `getSchema()`.
- **Alternatives rejected**:
  - Skipping self-healing errors and throwing raw exceptions: breaks the agent
    retry contract used by `pr-review`.
  - Embedding all optional evidence as one giant markdown block: loses
    adaptive table/collapsible/image rendering and risks block-length failure.
  - Custom card renderer per template: bypasses shared Card 2.0 controls.

---

## ADR-STL-004 — `tech-decision` requires explicit compared alternatives, recommended-option consistency, and reversibility evidence

- **Status**: PROPOSED
- **Context**: Technical option trade-offs fail review when alternatives are
  vague or the recommendation does not match a listed option. A template should
  force comparable evidence while staying ergonomic for agents.
- **Decision**:
  1. Add single-source module `src/templates/tech-decision.mjs` exporting
     `TECH_DECISION_TEMPLATE = 'tech-decision'`,
     `TECH_DECISION_SCHEMA_VERSION = '1.0'`,
     `DEFAULT_TECH_DECISION_OPTIONS`, `techDecisionTemplate`,
     `validateTechDecisionInput`, `assertValidTechDecisionInput`,
     `compileTechDecisionInput`, `TECH_DECISION_JSON_SCHEMA`,
     `TECH_DECISION_MINIMAL_EXAMPLE`, `getTechDecisionSchema`.
  2. Required evidence:
     - `request_id` and `source_bot`/`source_agent` as above;
     - `decision` object with required `id` (1–128 chars,
       `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), `title` (1–300 chars);
       optional `revision` (1–128 chars of same safe charset) and `url`
       (http(s), ≤ 2000 chars);
     - `problem_statement` (1–4000 chars);
     - `alternatives` dense array of 2–8 objects, each with required
       `name` (1–120 chars, unique after trim), `pros` (dense string array
       1–10 items, each 1–500 chars), `cons` (same); optional `summary`
       (1–1000 chars), `cost` (1–500 chars), `risk` (1–500 chars); no unknown
       keys;
     - `recommended_option` (1–120 chars) that must equal one trimmed
       `alternatives[].name` (case-sensitive); mismatch is a self-healing
       `MISSING_REQUIRED_EVIDENCE` entry on `recommended_option`;
     - `recommendation_rationale` (1–4000 chars);
     - `reversibility` (1–2000 chars).
  3. Optional evidence: `constraints` (dense string array ≤ 20, each 1–1000
     chars), `risks` (same), `evidence_markdown` (1–20000 chars), `images`
     (≤ 5), `tables` (≤ 3), `options` (2–4 valid approval options), `goal_id`,
     `item_id`, `urgency`, `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`; default options
     `[{id:'approve_decision', label:'✅ 采纳推荐方案', style:'primary'},
     {id:'revise_decision', label:'✏️ 补充论证', style:'default'},
     {id:'reject_decision', label:'❌ 否决重选', style:'danger'}]`;
     `allow_input` defaults `false`.
  5. Subject auto-binding: `subject_id = tech-decision:<decision.id>`
     (≤ 142 chars); `subject_revision = decision.revision` is set only when
     `decision.revision` is provided (no fabricated revision).
  6. Validation/error envelopes mirror `contract-change`/`pr-review`:
     required evidence failures in `missing[]` with `{field, why, hint}`;
     optional/unknown/sparse/over-length issues in `errors[]` under
     `INVALID_TEMPLATE_INPUT`; no input mutation; protocol validation runs
     before success.
- **Consequences**:
  - A recommendation cannot silently reference an option that is not in the
    comparison table.
  - Duplicate alternative names fail closed to avoid ambiguous recommendation
    matching/table rows.
  - Revision is optional; subject supersede still works when callers provide
    `decision.revision`, and `subject_id` alone is harmless otherwise.
- **Alternatives rejected**:
  - Free-text trade-off notes only: loses structured comparison and consistency
    checks.
  - Numeric `recommended_option` index: brittle and less readable than matching
    names (still validated for uniqueness).
  - Requiring `decision.revision` always: some technical decisions are keyed by
    stable decision id before a commit/revision exists.

---

## ADR-STL-005 — `tech-decision` renders a structured comparison table plus recommendation and reversibility callouts

- **Status**: PROPOSED
- **Context**: Multi-option decisions are best compared side-by-side; the card
  must remain within safe block limits and use the shared three-tier adaptive
  table renderer.
- **Decision**:
  1. Header/request mapping parallel to `contract-change`:
     `request.title = truncateText(decision.id + ": " + decision.title, 200)`;
     header title `[Tech Decision · <source_bot>] <title>` truncated 200;
     `request.summary = problem_statement`; header template =
     `headerTemplateFor(request)`.
  2. Blocks in deterministic order:
     - `summary` — `**Tech Decision · <decision.id>** — <decision.title>`,
       optional revision/url line, blank line, `problem_statement`;
     - `callout` (`tone:'success'`, title `推荐方案`, markdown
       `**<recommended_option>**\n\n<recommendation_rationale>`);
     - `table` (title `方案对比`) built from alternatives: columns `option`
       (`方案`, name), `summary` (`概述`) only if any alternative has a
       summary, `pros` (`优点`, `- ` bullet lines), `cons` (`缺点`, bullets),
       `risk_cost` (`风险 / 成本`) only if any alternative has `risk` or
       `cost` (lines `风险：…`, `成本：…`); row keys match column names;
     - `callout` (`tone:'info'`, title `可逆性与约束`) containing `reversibility`
       and, when `constraints` is non-empty, a `约束：` bullet list;
     - if `risks` non-empty: chunked `callout` warning `风险提示`;
     - if `evidence_markdown` present: chunked `collapsible` `查看完整证据`
       (`expanded:false`);
     - protocol `images`, extra `tables`, final `actions` block with normalized
       request.
  3. Block construction passes through `renderBlocksToElements()`; request
     passes `validateDecisionRequest()`.
  4. `getTechDecisionSchema()` returns a defensive copy of
     `{template:'tech-decision', schema_version:'1.0', json_schema,
     minimal_example}`; minimal example compiles `ok:true`.
- **Consequences**:
  - Comparison table automatically uses the existing Card 2.0 native/
    kv-cards/wide-fallback adaptive table renderer.
  - Column inclusion is deterministic from alternatives, keeping card tests
    predictable.
- **Alternatives rejected**:
  - Multiple callouts per alternative: harder to compare side by side and
    inflates block count.
  - Fixed 5-column table always: unnecessary empty columns on minimal
    decisions; conditional optional columns keep cards compact.
  - Rendering comparison as raw markdown table: bypasses the adaptive table
    renderer and its wide fallback.

---

## ADR-STL-006 — Register built-ins in the existing registry and integrate discovery through CLI, MCP, and drift-locked Skill references

- **Status**: PROPOSED
- **Context**: Templates are only useful to agents if discoverable through the
  existing entrypoints and if docs/schemas cannot silently drift.
- **Decision**:
  1. `src/templates/index.mjs` imports and registers both new built-ins beside
     `pr-review`; `BUILTIN_TEMPLATE_NAMES` is locked as
     `['contract-change', 'pr-review', 'tech-decision']` (sorted). The built-in
     registry list returned by `listTemplates()` becomes those three sorted
     names (existing tests updated intentionally to assert all three; custom
     registrations remain append-only and cannot reuse built-in names).
  2. `src/index.mjs` re-exports the new template objects/functions/schemas/
     constants under distinct names (`contractChangeTemplate`,
     `compileContractChangeInput`, `getContractChangeSchema`,
     `techDecisionTemplate`, `compileTechDecisionInput`,
     `getTechDecisionSchema`, etc.); no duplicate `getSchema` binding is
     re-exported.
  3. CLI (`src/decision-send.mjs`):
     - add boolean `--list-templates` (standalone discovery mode) printing one
       JSON object `{ok:true, templates:[{name, version, description, source}]}`,
       sorted by name, with no credentials/network; pretty-printed 2-space JSON
       on stdout, exit 0;
     - `--template <name> --schema` resolves all registered templates (built-in
       and, in Slice 2, loaded external templates); unknown name remains
       structured `UNKNOWN_TEMPLATE` with sorted `available_templates` and
       exit 2;
     - compile/send dry-run resolves all registered templates; usage text and
       examples updated; `--schema` missing `--template` behavior unchanged.
  4. MCP (`src/mcp-server.mjs`): existing 9 tools keep names and strict
     `additionalProperties:false` input schemas; `list_decision_templates`
     returns sorted descriptors with additive `source` (`builtin` | `external` |
     `custom`); `get_decision_template_schema` and `send_decision_card` resolve
     all catalog templates; `available_templates` lists all sorted names;
     instructions mention the new built-ins/external discovery if needed while
     preserving existing receipt-tool guidance.
  5. Skill/docs drift:
     - generate and commit `skills/agent-lark-ui/references/contract-change.json`
       and `tech-decision.json` equal to runtime `getSchema()` outputs;
     - update `skills/agent-lark-ui/SKILL.md` progressive disclosure rows and
       flags while staying within the drift test's 35–50 line limit;
     - extend `test/skill-drift.test.mjs` to drift-lock all three template
       references + `blocks-schema.json` and require the new Skill route tokens;
     - update `README.md`, `docs/protocol.md`, `CHANGELOG.md`, and add
       `examples/contract-change-request.json` / `examples/tech-decision-request.json`
       (Slice 1 implementation scope only; Phase 0 touches none of these).
  6. `pr-review` behavior, errors, blocks, card output, schema, and reference
     JSON stay unchanged.
- **Consequences**:
  - Agents discover scene templates through existing schema/list/send flows.
  - Existing tests asserting `['pr-review']` or `available_templates:
    ['pr-review']` change intentionally to the three sorted built-ins; all
    other baseline assertions stay intact.
- **Alternatives rejected**:
  - Separate CLI binary/MCP server per template: fragments discovery and
    duplicates server maintenance.
  - Only documenting templates in README: agents rely on schema/list tooling and
    drift tests.
  - Renaming/removing `pr-review`: breaking change with no benefit.

---

## ADR-STL-007 — External templates are declarative JSON v1 with a deliberately narrow, safe expression surface

- **Status**: PROPOSED
- **Context**: Zero-code customization must be expressive enough for
  custom scene cards but small enough to validate exhaustively and compile
  without an interpreter. Every feature added to the format is attack surface.
- **Decision**:
  1. **One JSON template definition per file**, top-level object with exact
     allowed keys:
     - `template_schema_version`: required string, must be `"1.0"`;
       wrong version fails closed with `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`
       error code in validation errors (`INVALID_EXTERNAL_TEMPLATE` top-level).
     - `template`: required name matching `TEMPLATE_NAME_RE`
       (`^[a-z0-9][a-z0-9-]{0,63}$`).
     - `version`: required template version matching
       `^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$`.
     - `description`: required 1–200 chars single-line.
     - `kind`: optional enum `approval|single_choice|action_trigger` (default
       `approval`).
     - `title_template`, `summary_template`: required template strings (see
       placeholder grammar) producing the DecisionRequest title (≤ 200) and
       summary (≤ 4000).
     - `fields`: required dense array of 1–32 field definitions, allowed keys
       `name`, `type`, `required`, `max_length`, `single_line`, `description`,
       `hint`:
       - `name` required matching `^[a-z][a-z0-9_]{0,39}$`; unique; must not be
         a reserved common input name (`request_id`, `source_bot`,
         `source_agent`, `goal_id`, `item_id`, `urgency`, `expires_at`,
         `allow_input`);
       - `type` required enum `string|string_list`;
       - `required` optional boolean (default `false`);
       - `max_length` optional integer: for `string` default 2000, range
         1–20000; for `string_list` item limit default 200, range 1–2000;
       - `single_line` optional boolean (default `false`) for `string`; list
         items are always single-line;
       - `description` optional 0–200 chars; `hint` optional 0–300 chars.
     - `options`: optional static array of 2–4 `agent_hitl_v1` option objects
       (allowed static fields `id`, `label`, `style`, `description`,
       `button_label`; no placeholders; `payload` forbidden in external v1);
       omit to use protocol default approval options. Validation passes through
       protocol option rules.
     - `subject`: optional object with allowed keys `id_template`,
       `revision_template` (both template strings, no unknown keys); rendered
       trimmed non-empty values become `subject_id` / `subject_revision` (≤ 200
       single-line); blank renders omit the field.
     - `blocks`: required dense array of 1–32 declarative block objects. Allowed
       `type` values: `summary`, `callout`, `collapsible`, `divider`, `image`.
       `actions` is compiler-owned and forbidden; `table` and nested
       `collapsible.blocks` are not in v1. Allowed static keys per type:
       - common optional `when_field` (string naming a declared field);
       - `summary`: `markdown` required template string;
       - `callout`: `tone` optional static enum in `CALLOUT_TONES` (default
         `info`), `title` optional template string, `markdown` required template
         string;
       - `collapsible`: `title` required template string, `expanded` optional
         boolean (default `false`), `markdown` required template string;
       - `divider`: no fields;
       - `image`: `img_key` required static literal matching
         `^img_[A-Za-z0-9._-]{1,252}$` with no `..`, `alt` optional template
         string.
     - `minimal_example`: required plain input object that compiles `ok:true`
       against the declaration at load time (validated after template build);
       returned by `getSchema()`.
  2. **Placeholder grammar v1**: exact `{{field_name}}` where `field_name`
     matches a declared field name (`^[a-z][a-z0-9_]{0,39}$`). No whitespace,
     expressions, filters, dot paths, indexing, conditionals, loops, or function
     calls. Any `{{` in a template string that does not form a complete valid
     placeholder is `INVALID_PLACEHOLDER_SYNTAX`; any placeholder naming an
     undeclared field is `UNKNOWN_PLACEHOLDER`; placeholders in static/
     structural fields or `when_field` are `PLACEHOLDER_NOT_ALLOWED`. Literal
     text may contain single `{` or `}`; writers needing literal `{{` must
     avoid it (documented limitation; fail closed rather than partial parsing).
  3. Placeholder interpolation is allowed only in leaf text fields explicitly
     listed above (`title_template`, `summary_template`,
     `subject.*_template`, block `markdown`/`title`/`alt`). Block `type`,
     `tone`, `expanded`, `img_key`, `when_field`, field definitions, and
     options are static literals; no placeholder can alter structure, enum
     values, option ids, image keys, or field names.
  4. Input evidence fields for external templates are flat top-level keys only:
     the common implicit fields (`request_id`, `source_bot`/`source_agent`,
     `goal_id`, `item_id`, `urgency`, `expires_at`, `allow_input`) plus declared
     `fields`. External templates do not accept `options`, `images`, `tables`,
     or nested/unknown fields as runtime input in v1; compiler emits protocol
     `images: []`, `tables: []` (normalized by protocol).
  5. Optional-field semantics: absent/blank/empty `string` or `string_list`
     substitutes the empty string `""`; `string_list` renders as `- item`
     bullet lines joined with `\n`; block-level `when_field` omits the block
     when the referenced field is absent/blank/empty. A block that becomes
     blank/invalid after substitution fails closed with a structured compile
     error (never silently dropped unless `when_field` omitted it).
  6. No user-supplied regex, no arbitrary format/pattern validation, no code,
     no network, no includes/partials, no remote loading. Declarative v1 is
     intentionally small; future versions may add types only with a new
     `template_schema_version` and fail-closed compatibility rules.
- **Consequences**:
  - External templates cover common custom decision cards using text evidence
    and bullets without exposing an interpreter or regex engine.
  - Built-in templates remain the home for complex scene semantics (for example
    `tech-decision`'s comparison table and cross-field recommendation check).
  - `minimal_example` guarantees every external template's schema is
    self-describing and compile-tested at load.
- **Alternatives rejected**:
  - Allowing JS/JSONLogic/expression strings: code execution / evaluation
    surface and ReDoS/DoS risk.
  - Allowing arbitrary regex patterns or nested object maps: ReDoS and deep
    prototype/recursion complexity.
  - Supporting all block types/nesting/loops in v1: dynamic structural
    templates expand the security and validation envelope; built-ins already
    cover tables and complex scenes.
  - Allowing `payload` in static options: keeps external option data minimal
    and avoids opaque callback payload injection.

---

## ADR-STL-008 — External compilation is a deterministic, single-pass pipeline into the existing safe IR and protocol

- **Status**: PROPOSED
- **Context**: Interpolation is a classic injection boundary. External template
  compilation must not allow structural breakout, recursive expansion,
  replacement-pattern surprises, output blowup, or bypassing blocks/protocol
  validation.
- **Decision**:
  1. **Declaration load pipeline** (once per template):
     1. strict JSON parse (ADR-STL-010) producing null-prototype containers;
     2. validate declaration shape/types/bounds/static strings/placeholders/
        `when_field`/blocks/options/subject against allowlists, rejecting
        forbidden/unknown keys and control characters; scrub diagnostics with
        active secrets + built-in redaction;
     3. parse every template string into an immutable token array
        `[{kind:'literal', text} | {kind:'field', name}]` in a linear scan;
        validate placeholder names against declared fields and allowed leaf
        positions; reject malformed/stray `{{`; reject placeholder strings in
        structural/static positions;
     4. build a frozen template object with `name`, `version`, `description`,
        `source:'external'`, `validate(input, context?)`,
        `compile(input, context?)`, `getSchema()`;
     5. validate `minimal_example` by compiling it with the loader's scrubber
        (must yield `ok:true`; scrubbed/normalized copy stored for schema
        output), otherwise fail load closed with `INVALID_EXTERNAL_TEMPLATE`
        error on `minimal_example`.
  2. **Input compile pipeline** (per call; order matters):
     1. require plain input object; reject own forbidden keys
        (`__proto__`, `constructor`, `prototype`) and unknown fields
        (common + declared allowlist; never echo unsafe/arbitrary keys);
     2. validate `request_id` and `source_bot`/`source_agent` with the same
        rules/hints as built-ins;
     3. for each declared field, read via own-property check only; scrub
        string values with active secrets (`scrubConfiguredSecrets` then
        `redactSensitiveText`) **before** normalization/length/control checks;
        normalize multiline CRLF/CR → LF; reject remaining C0/C1 controls;
        single-line/list items reject all C0/C1 including CR/LF/tab; trim;
        enforce `required`, `max_length`, list `max_items`; collect missing
        required entries (`{field,why,hint}`, hints falling back to field
        `hint`/`description`/generic) and optional errors separately;
     4. if any required missing → return
        `{ok:false, code:'MISSING_REQUIRED_EVIDENCE', template,
        missing, errors?}`; else if any errors → `{ok:false,
        code:'INVALID_TEMPLATE_INPUT', template, missing:[], errors}`;
     5. evaluate template strings (`title_template`, `summary_template`,
        subject templates) from validated prepared values; absent optional →
        `""`; single-pass token join; scrub combined output; normalize/validate
        outputs (title ≤ 200 non-blank single-line; summary ≤ 4000 non-blank
        text; subject fields ≤ 200 single-line non-blank when non-empty); reject
        overflow/blank/control as structured `INVALID_TEMPLATE_INPUT` errors
        (no silent truncation);
     6. assemble candidate DecisionRequest from explicit allowlisted fields
        only: `request_id`, `source_bot`, `kind` (declaration kind),
        `title`, `summary`, `subject_id`/`subject_revision` when rendered
        non-empty, `options` from declaration if present, common optional
        fields, `allow_input` defaulting to `false`; no prototypes or spreads
        of untrusted objects; run `validateDecisionRequest(candidate)` and map
        errors to missing/errors envelopes; use normalized `request` (which
        carries protocol-normalized options/defaults/arrays) for actions;
     7. build blocks by cloning only allowed static block fields per type and
        substituting template tokens for allowed leaf fields, skipping
        `when_field`-gated blocks when the field is absent/blank/empty; scrub
        and normalize leaf outputs; enforce leaf bounds (markdown ≤ 20000,
        title ≤ 200, alt ≤ 200; static `img_key` already validated; `divider`
        empty); append `{type:'actions', request}`; fail closed if block count
        > `MAX_BLOCKS`;
     8. call `validateBlocks(blocks)` and `renderBlocksToElements(blocks)`
        (fail closed on any blocks error; map to structured template errors
        referencing `blocks[i].<field>`); construct card with `schema:'2.0'`,
        shared config, header title
        `truncateText("[<template name> · <source_bot>] <request.title>", 200)`
        and `headerTemplateFor(request)`;
     9. return `{ok:true, template, schema_version:'1.0', source:'external',
        request, blocks, elements, card}`; `validate()` returns the same
        validation result without blocks/card, plus `{ok:true, template,
        schema_version:'1.0', source:'external'}` on success.
  3. **Interpolation implementation**: tokenize at load, then at compile build
     `pieces[]` by iterating tokens and pushing literal text or field value and
     `pieces.join('')`. Never call `String.prototype.replace(pattern, value)`
     with an untrusted replacement string (which interprets `$&`, `$1`, `$'`),
     and never re-scan replaced output for `{{...}}`. Values containing
     `{{other}}` remain literal text and are never expanded. All scanning is
     linear; no user regex.
  4. **Escaping/content model**: output is only the allowlisted block IR and
     card elements produced by `renderBlocksToElements()`; no raw HTML, script,
     raw Card JSON, or structure-injection surface exists because interpolated
     values can only populate validated leaf text fields and block structure/
     enums/keys are static. Multiline `markdown`/`summary` values are Card 2.0
     markdown content (same content model as built-in templates) after secret
     scrubbing and C0/C1 normalization. Single-line outputs (`title`, subject,
     list items, callout/collapsible titles) reject controls including newlines
     so they cannot break card structure or single-line diagnostics.
  5. **Generated schema**: `getSchema()` returns defensive deep copies of
     `{template, schema_version:'1.0', json_schema, minimal_example}` built
     deterministically from the declaration: draft 2020-12 object schema with
     `$schema`, `title`, `description`, `additionalProperties:false`, common
     input properties + declared field properties (`string` with
     `minLength:1/maxLength`, `string_list` arrays with `minItems/maxItems`,
     items `maxLength`), `required`, `anyOf` source_bot/source_agent;
     `schema_version` is the external format version `'1.0'`.
- **Consequences**:
  - Both built-in and external compilation converge on identical safe rendering
    and protocol validation boundaries.
  - Compile failure paths are structured and self-healing for missing evidence.
  - Outputs are deterministic for tests and replay.
- **Alternatives rejected**:
  - Template string `replace()` substitution: vulnerable to `$` replacement
    metacharacters and recursive expansion.
  - Interpolating into JSON keys/structural fields: enables structure
    injection; rejected by grammar/validator.
  - Generating raw Card JSON in external definitions: bypasses block safety and
    shared controls.
  - Truncating overflowing compiled output: hides evidence; fail closed instead.

---

## ADR-STL-009 — Strict JSON and prototype-pollution defenses are mandatory at the loader boundary

- **Status**: PROPOSED
- **Context**: `JSON.parse()` accepts duplicate keys (last-wins), creates
  `__proto__` as an own property in surprising ways for consumers, allows
  arbitrary nesting depth, and `TextDecoder` defaults to lossy replacement for
  invalid UTF-8. Template JSON is untrusted input.
- **Decision**:
  1. Decode file bytes with `new TextDecoder('utf-8', { fatal: true })`; reject
     invalid UTF-8 and a leading UTF-8 BOM (`﻿`) as `INVALID_JSON`
     (structured error; no partial parse).
  2. Implement zero-dependency `src/templates/strict-json.mjs` with
     `parseStrictJson(text, { maxDepth = 32 } = {})` returning
     `{ok:true, value}` or `{ok:false, code, field, why}` (parser-internal
     codes: `INVALID_JSON`, `DUPLICATE_KEY`, `FORBIDDEN_KEY`, `MAX_DEPTH`,
     `INVALID_UNICODE`). It performs recursive
     descent parsing (linear time, bounded recursion by `maxDepth`) and rejects:
     - malformed JSON, trailing data, comments, unescaped controls, leading
       zeros, invalid escapes/numbers;
     - objects with duplicate keys at any level (`DUPLICATE_KEY`);
     - forbidden keys `__proto__`, `constructor`, `prototype` at any object
       level (`FORBIDDEN_KEY`);
     - nesting depth > `maxDepth` (`MAX_DEPTH`);
     - invalid/unpaired UTF-16 surrogates in strings (`INVALID_UNICODE`);
     - non-standard/unsafe values; output contains only JSON primitives, dense
       arrays, and null-prototype objects created with `Object.create(null)`.
  3. The parser never invokes getters/proxies/revivers; it builds fresh
     containers and copies only validated own string data. Callers treat parsed
     values as read-only and copy allowlisted fields into fresh plain objects.
  4. Definition validator and compiler use own-property reads
     (`Object.prototype.hasOwnProperty.call`) and safe sets/maps for allowed
     keys; all field names, option ids, block types, tones, placeholder names,
     and template names are allowlisted regex/enums. Never spread or deep-clone
     untrusted objects generically into runtime behavior.
  5. `Object.prototype` must remain untouched after parsing/validation/compile
     tests containing `__proto__`, `constructor`, `prototype` payloads.
- **Consequences**:
  - Ambiguous duplicate-key definitions cannot hide a second value from auditors
    or validators.
  - Prototype pollution attempts fail closed at parse time and in input
    validation.
  - A small parser (~200 lines) is easier to audit than external dependencies
    and keeps the package dependency-free.
- **Alternatives rejected**:
  - `JSON.parse()` + post-hoc recursive key scan: cannot detect duplicate keys
    (`last-wins` silently drops data) and CRLF/escape ambiguity remains; also
    getters/prototypes are less controllable.
  - Adding a third-party JSON schema/parser dependency: violates dependency-free
    constraint and expands supply-chain surface.
  - Accepting UTF-8 with replacement characters: hides corruption and enables
    ambiguous identifiers/content.

---

## ADR-STL-010 — Filesystem loading uses explicit bounded roots, no symlink escapes, regular-file checks, and atomic fail-closed semantics

- **Status**: PROPOSED
- **Context**: Loading template files from paths is an untrusted filesystem
  boundary. Risks include symlink/path traversal to unintended files, FIFO/
  device blocking, TOCTOU swaps, oversized files, huge directories,
  non-regular files, partial registration from mixed invalid dirs, and
  environment-variable surprises in unrelated CLI modes.
- **Decision**:
  1. **Limits (locked constants)**:
     `MAX_TEMPLATE_FILE_BYTES = 262144` (256 KiB);
     `MAX_TEMPLATE_JSON_DEPTH = 32`;
     `MAX_TEMPLATE_DIR_ENTRIES = 1024`;
     `MAX_TEMPLATE_FILES = 64`;
     `MAX_EXTERNAL_FIELDS = 32`; `MAX_EXTERNAL_BLOCKS = 32`;
     template filename pattern `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$` (no
     dotfiles/hidden/unicode/path separators; exact lowercase `.json`).
  2. **Explicit file loading** (`--template-file` or MCP `templateFile`):
     - value must be a non-empty string without NUL/C0 control characters
       (reject `TEMPLATE_PATH_UNSAFE`); resolve via `path.resolve`;
     - reject if the final component is a symlink (`lstat.isSymbolicLink()`) or
       not a regular file (`TEMPLATE_PATH_UNSAFE`);
     - open with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` where the platform
       exposes these constants (fallback `O_RDONLY`), so a swapped symlink or
       FIFO cannot be followed/block; `fstatSync(fd)` must report `isFile()`;
     - reject `size > MAX_TEMPLATE_FILE_BYTES` (`TEMPLATE_FILE_TOO_LARGE`);
     - read through the open fd in bounded chunks accumulating at most
       `MAX_TEMPLATE_FILE_BYTES + 1` bytes; if actual bytes exceed the cap (file
       grew after fstat) reject `TEMPLATE_FILE_TOO_LARGE`; close fd in
       `finally`;
     - one file contains exactly one template definition (object).
  3. **Directory loading** (`--templates-dir` or MCP `templatesDir`):
     - value validation as above; reject final-component symlink
       (`TEMPLATE_PATH_UNSAFE`); canonical root = `fs.realpathSync(path.resolve(dir))`;
       `statSync(root)` must be a directory; open/iterate with bounded streaming
       so scanning stops after `MAX_TEMPLATE_DIR_ENTRIES` entries
       (`TEMPLATE_DIR_TOO_MANY_ENTRIES`);
     - no recursion: only direct entries; entries whose basename does not match
       the `.json` filename pattern are ignored (ordinary files/dirs/dotfiles);
       any matching-name entry that is a symlink or non-regular file (directory,
       FIFO, socket, device) fails closed `TEMPLATE_PATH_UNSAFE`;
     - each candidate must `lstat` as regular non-symlink, its canonical
       `realpathSync` must remain inside the canonical root
       (`entryReal === root + path.sep + basename`, no `..`, no escape), and is
       opened with the same no-follow/nonblock/fstat/bounded-read rules as file
       loading;
     - candidate count > `MAX_TEMPLATE_FILES` (64) →
       `TEMPLATE_DIR_TOO_MANY_FILES`; zero matching candidates →
       `TEMPLATE_DIR_EMPTY`; directory is processed in deterministic sorted
       basename order (byte/code-unit lexicographic order).
  4. **Source resolution & precedence**:
     - CLI flags `--template-file <path>` and `--templates-dir <dir>` may each
       be supplied; when both are supplied order is file first, then directory
       (sorted entries); explicit flags override env entirely (if either
       explicit flag is present, `AGENT_LARK_TEMPLATES_DIR` is ignored).
     - When neither explicit flag is present, CLI/MCP read env
       `AGENT_LARK_TEMPLATES_DIR`; undefined or empty string = no external
       sources; otherwise the value is treated as one directory path (no
       delimiter splitting; reject NUL/C0 as `TEMPLATE_PATH_UNSAFE`).
     - CLI only performs external loading in template-related modes
       (`--list-templates`, `--template`/`--schema`, `--template` compile/send);
       raw `--request` without `--template`, lifecycle/receipt modes,
       `--blocks-schema`, and help ignore env and reject explicit loader flags
       as usage errors.
     - MCP reads programmatic `templateFile`/`templatesDir` options first; if
       neither is provided, reads `AGENT_LARK_TEMPLATES_DIR` from
       `serverOptions.env ?? process.env` at server construction. External
       sources are not accepted as per-tool arguments.
  5. **Atomic all-or-nothing load**: load every source, parse, validate
     definitions, compile-check `minimal_example`, detect intra-load duplicate
     names, and check collisions against all reserved/registered base names
     before returning any template. Sources/candidates are processed in
     deterministic order (explicit file then sorted directory entries); the
     loader fails fast on the first fatal error (a definition validation
     failure returns that file's declaration error entries together) and any
     error returns `{ok:false, code:<first error code>, errors:[...]}` with
     **no templates** (callers must not use partial results). Success returns
     `{ok:true, templates:[...sorted by name...], sources:{file_count,
     dir_count}}` (no absolute paths or raw content in results/errors).
  6. **Diagnostics**: errors include `source` kind (`file`/`dir`/`env`),
     optional sanitized `basename` (basename only, stripped to safe charset/
     length ≤ 80, scrubbed), error code, optional `detail_code` (specific
     parser/definition inner code), why, and hint; never include
     file contents, absolute paths, env values, or secret-like input. OS error
     codes map to `TEMPLATE_IO_ERROR`/`TEMPLATE_PATH_UNSAFE` without leaking
     raw system paths.
- **Consequences**:
  - Paths outside the explicitly selected root cannot be reached via symlinks or
    traversal entries; special files cannot block/execute.
  - Mixed valid/invalid directories never partially register templates.
  - Environment configuration never surprises non-template CLI modes.
- **Alternatives rejected**:
  - `fs.readFileSync()` + `JSON.parse()`: follows symlinks, can block on FIFOs,
    has no size cap/TOCTOU hardening, and loader errors leak absolute paths.
  - Recursive directory walking: expands attack surface/count unpredictably; v1
    is direct files only.
  - Skipping invalid `.json` files in a directory and loading the rest: violates
    fail-closed/atomic semantics.
  - Loading external templates from env in every CLI mode: unexpected filesystem
    reads in lifecycle/receipt modes.
  - MCP per-tool `templates_dir` arguments: lets a model choose arbitrary paths
    at runtime; startup configuration is explicit and operator-controlled.

---

## ADR-STL-011 — External templates never shadow built-ins or registered names; catalogs are invocation/server-scoped overlays with a locked structured error model

- **Status**: PROPOSED
- **Context**: The existing registry is a module-global `Map` seeded with
  built-ins. External loading that mutates global state could shadow
  `pr-review`/scene templates, leak across MCP server instances/tests, or leave
  stale templates after a directory is removed. Silent precedence would make
  approvals use the wrong card contract.
- **Decision**:
  1. **Reserved built-in names**: `BUILTIN_TEMPLATE_NAMES = ['contract-change',
     'pr-review', 'tech-decision']` are never shadowable/overwritable.
     `registerTemplate()` duplicate protection remains (it throws
     `TemplateRegistryError`; error gets `.code = 'TEMPLATE_NAME_CONFLICT'` for
     duplicate/reserved attempts as additive metadata while preserving message
     compatibility).
  2. **Collision rule**: during an external load, any external template name
     that equals (exact string) a reserved built-in name, a name currently
     present in the base global registry (`getTemplate(name) !== null`,
     including programmatic `registerTemplate` customs), or another external
     template already accepted in the same load fails the entire load with
     top-level `code: 'TEMPLATE_NAME_CONFLICT'` and a structured error entry
     (no silent override, no first/last-wins, no renaming). Names are compared
     after exact validation against `TEMPLATE_NAME_RE`; case sensitivity matches
     the registry (`PR-Review` is invalid, not an alias).
  3. **No global mutation**: `loadExternalTemplates()` does not call
     `registerTemplate()` and does not mutate the global registry. The global
     `listTemplates()` therefore continues to return built-ins plus any
     programmatic custom registrations only.
  4. **Template catalog overlay**: add `createTemplateCatalog({ external = [] }
     = {})` in `src/templates/index.mjs` returning a frozen catalog:
     - validates each external template object/name, re-checks collisions
       against the current base registry and duplicates among externals (throw
       `TemplateRegistryError` with `.code='TEMPLATE_NAME_CONFLICT'` if called
       directly with a conflict — defense in depth);
     - `listTemplates()` → sorted names across base registry + external overlay;
     - `getTemplate(name)` → template or `null`; external overlay lookup uses
       own Map key, base registry lookup falls back only for non-conflicting
       names;
     - `listTemplateDescriptors()` → sorted
       `[{name, version, description, source}]` where `source` is `'builtin'`
       if name is in `BUILTIN_TEMPLATE_NAMES`, `'external'` if from overlay,
       else `'custom'` for programmatic registrations;
     - `compileTemplate(name, input, context?)` → delegates to template
       `.compile(input, context)` or returns existing structured
       `UNKNOWN_TEMPLATE` shape with sorted available names.
  5. **Bases and precedence**:
     - Built-ins are always present and cannot be displaced.
     - Programmatic registered custom templates are base-registry entries;
       external load colliding with them fails `TEMPLATE_NAME_CONFLICT`.
     - External names never collide with each other or base entries, so
       catalog lookup has exactly one source per name; no precedence fallback
       is needed or permitted.
     - CLI creates one catalog after loading explicit/env sources for that
       invocation only.
     - Each `createMcpServer()` instance creates its own catalog at
       construction from its own options/env; two servers in the same process
       with different sources do not see each other's external templates.
  6. MCP `list_decision_templates` returns descriptors from the server's
     catalog (adding `source`); `available_templates` for unknown template
     errors uses `catalog.listTemplates()` sorted.
- **Consequences**:
  - Name collisions are explicit, deterministic, structured, and testable.
  - Server multi-instance tests and long-lived MCP hosts cannot leak templates
    across configurations.
  - Existing global `registerTemplate()` semantics are preserved for callers.
- **Alternatives rejected**:
  - Overlay precedence rules (external wins / last wins / first wins): silent
    shadowing can alter approval contracts; forbidden.
  - Naming-prefix auto-namespace (auto-renaming files): ambiguous lookup and
    hides configuration mistakes; callers must declare a unique non-reserved
    name or fail.
  - Registering externals globally: leaks across invocations/servers and makes
    collision behavior order-dependent.

---

## ADR-STL-012 — Secret scrubbing, C0/C1 normalization, and safe diagnostics are applied before validation and at every output page

- **Status**: PROPOSED
- **Context**: Template inputs, external template files, and error messages can
  contain credentials or control characters. Existing `v0.6.1` work established
  scrub-before-length/control validation at service/store layers using
  `scrubConfiguredSecrets` and `redactSensitiveText`. External templates add
  interpolation and file diagnostics, which must not become leak channels.
- **Decision**:
  1. **Active secrets resolution**:
     - CLI template modes collect service secrets from `io.env ?? process.env`
       using the existing env-secret keys (`LARK_APP_SECRET`, `FEISHU_APP_SECRET`,
       `LARK_APP_ID`, `FEISHU_APP_ID`, `AGENT_WEBHOOK_URL`, and any configured
       app secret if available) without loading credentials for template
       listing/schema/dry-run compilation; no network calls.
     - MCP uses its existing `activeSecrets()` collection (discovered env/config
       secrets) and passes it to external template load/compile/schema paths via
       context.
  2. **Scrub-before-normalize/validate**: For every external template input
     string and list item: apply `scrubConfiguredSecrets(value, secrets)` then
     `redactSensitiveText(value)`, **then** normalize/trim/control-check/length-
     check. Length limits are evaluated on the scrubbed value (consistent with
     the existing receipt contract); if a secret is replaced with
     `[REDACTED]`, it is never echoed back or persisted in outputs/cards.
     Static declaration templates are full of author text but outputs are still
     scrubbed at compile time; diagnostics are scrubbed with the same secrets.
  3. **Compiled leaf scrub**: After single-pass interpolation, scrub the final
     rendered title, summary, subject values, block markdown/title/alt (and
     static card/header strings) again with active secrets and built-in
     redaction before final normalization/control/length validation. This covers
     secrets split across static text + placeholder boundaries.
  4. **C0/C1 normalization**:
     - multiline text fields (`string` with `single_line:false`, `summary` output,
       block `markdown` leaves): normalize `\r\n` and bare `\r` to `\n`, reject
       remaining controls matching
       `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` (tab and newline
       allowed, consistent with existing built-in regex);
     - single-line fields (`single_line:true`, all `string_list` items, compiled
       `title`, subject renders, callout/collapsible titles, option ids/labels
       via protocol): reject all C0/C1 controls including `\t`, `\r`, `\n`
       (`[\u0000-\u001f\u007f-\u009f]`);
     - declaration static strings: validate control characters at load time with
       the same rules by target leaf (single-line title/description/hint/option
       strings vs multiline markdown templates); normalize CRLF in static
       multiline templates before interpolation.
  5. **Diagnostics**:
     - error envelopes contain only structured fields/codes, generic `why`/`hint`
       text, declared field names (safe regex by construction), sanitized
       basenames (≤ 80 chars, safe charset, scrubbed), and counts; never raw
       input values, declaration content, absolute paths, env values, secrets, or
       stack traces;
     - unknown input field names are echoed only if they match a safe identifier
       pattern (`^[A-Za-z0-9_.:-]{1,64}$`?) — to be strict, **do not echo
       arbitrary unknown keys at all**: report `field:'$'` with code
       `UNKNOWN_FIELD` and generic why `contains an unknown field`; declared
       field errors use the validated declared field name;
     - loader/definition/compile error `why` strings are filtered to a single
       line, scrubbed with active secrets + built-in redaction, and truncated
       (≤ 300 chars);
     - CLI stderr diagnostics in template modes are scrubbed and single-line;
       MCP tool error sanitization already scrubs payloads and receives the same
       scrubbed structures.
  6. **Schema/example safety**: `minimal_example` and generated schema returned
     by `getSchema()` are deep copies; example strings are normalized and
     scrubbed with loader secrets at template build time so schema output cannot
     reintroduce an active secret from a declaration example. Placeholder hints
     and field descriptions are static declaration strings validated at load
     time (and scrubbed for diagnostics).
- **Consequences**:
  - Secrets never appear in rendered cards, CLI/MCP structured errors, stderr
    diagnostics, or schema/list outputs through interpolation or validation
    paths.
  - Control-character handling is explicit and testable per field class.
  - Scrub-before-length means redacted secret length does not mask over-limit
    input (matches existing receipt behavior).
- **Alternatives rejected**:
  - Scrubbing only at final output: a secret could trigger/alter validation
    errors or leak in an error `why`.
  - Echoing raw input values in `why`/hints for debugging: leak channel.
  - Stripping C0/C1 silently: ambiguity and potential normalization collisions;
    reject with structured errors instead (except CRLF→LF newline normalization
    for multiline markdown).
  - Building separate secret collectors for external templates: reuse existing
    CLI/MCP secret discovery for consistency.

---

## ADR-STL-013 — Structured fail-closed error model across loader, template compiler, CLI, and MCP

- **Status**: PROPOSED
- **Context**: Callers and agents need deterministic machine-readable errors to
  self-heal or refuse unsafe configuration. Different layers must not throw raw
  exceptions or leak content.
- **Decision**:
  1. **Result object convention** (no throws for expected validation/load
     failures; throws only for programmer misuse if any):
     - Definition/declaration validation:
       `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE', template?: string|null,
       errors:[{field, code, why, hint}]}` where `field` is a declaration path
       such as `fields[0].name`, `blocks[1].markdown`, `minimal_example`, and
       entry codes include `UNKNOWN_FIELD`, `MISSING_FIELD`, `INVALID_TYPE`,
       `INVALID_LENGTH`, `INVALID_CONTENT`, `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`,
       `DUPLICATE_FIELD`, `RESERVED_FIELD_NAME`, `INVALID_PLACEHOLDER_SYNTAX`,
       `UNKNOWN_PLACEHOLDER`, `PLACEHOLDER_NOT_ALLOWED`, `INVALID_WHEN_FIELD`,
       `UNKNOWN_BLOCK_TYPE`, `FORBIDDEN_BLOCK_TYPE`, `INVALID_OPTION`,
       `INVALID_EXAMPLE`, `FORBIDDEN_KEY`.
     - Strict JSON parse failure (direct parser):
       `{ok:false, code, field, why}` with parser-internal `code` in
       `{INVALID_JSON, DUPLICATE_KEY, FORBIDDEN_KEY, MAX_DEPTH,
       INVALID_UNICODE}`. The loader wraps parser failures as loader error
       entries with loader `.code='INVALID_JSON'` (or `FORBIDDEN_KEY` when the
       forbidden-key rule fired), sanitized `field` path, and the parser code in
       `.detail_code`.
     - External template input compile:
       `{ok:false, code:'MISSING_REQUIRED_EVIDENCE'|'INVALID_TEMPLATE_INPUT'|
       'TEMPLATE_COMPILE_ERROR', template, missing:[{field,why,hint}],
       errors:[{field,code,why,hint}]}` matching built-in envelope conventions;
       `ok:true` includes `template, schema_version, source:'external',
       request, blocks, elements, card` as applicable.
     - Loader result:
       `{ok:true, templates, sources:{file_count,dir_count}}` or
       `{ok:false, code, errors:[{code, source, basename?, field?,
       detail_code?, why, hint}]}` where top-level `code` is the first error
       entry's category code (first error entry for parser/loader errors;
       definition errors emit all declaration error entries of the failing
       file, each with loader `.code='INVALID_EXTERNAL_TEMPLATE'`, sanitized
       `field`, and `.detail_code` carrying the specific declaration entry
       code). Locked loader codes: `TEMPLATE_PATH_UNSAFE`,
       `TEMPLATE_IO_ERROR`, `TEMPLATE_FILE_TOO_LARGE`,
       `TEMPLATE_DIR_TOO_MANY_ENTRIES`, `TEMPLATE_DIR_TOO_MANY_FILES`,
       `TEMPLATE_DIR_EMPTY`, `INVALID_JSON`, `FORBIDDEN_KEY`,
       `INVALID_EXTERNAL_TEMPLATE`, `TEMPLATE_NAME_CONFLICT`;
       `EXTERNAL_TEMPLATE_LOAD_ERROR` is only the MCP thrown-error wrapper
       `.code`.
     - Catalog construction direct misuse (duplicate/collision when called
       outside loader) throws `TemplateRegistryError` with
       `.code='TEMPLATE_NAME_CONFLICT'` and structured `.errors` additive.
  2. **CLI mapping** (`src/decision-send.mjs`):
     - loader failure in `--list-templates`/`--schema`/`--template` modes:
       stdout receives one JSON object of the loader result (always JSON, even
       without `--json`, matching unknown-template/missing-evidence precedent);
       stderr receives one scrubbed single-line
       `agent-lark-send: external template load failed (<code>).`; exit `2`;
       no credentials/network loaded.
     - external compile failures use existing template failure handling: stdout
       JSON result, stderr single-line scrubbed diagnostic, exit `2`.
     - explicit loader flags used outside allowed template modes: `UsageError`,
       exit `2`, stderr message, no file reads.
     - `--list-templates` success: stdout 2-space pretty JSON
       `{ok:true, templates:[...]}`; exit `0`; no credentials/network.
     - `--schema` unknown template: existing `UNKNOWN_TEMPLATE` envelope with
       sorted `available_templates`, stdout JSON, exit `2`.
  3. **MCP mapping** (`src/mcp-server.mjs`):
     - `createMcpServer()` loads external sources synchronously at construction;
       if load fails it throws `ExternalTemplateLoadError` (exported class with
       `.name='ExternalTemplateLoadError'`, `.code='EXTERNAL_TEMPLATE_LOAD_ERROR'`,
       `.cause_code=<loader code>`, `.errors=<scrubbed error entries>`,
       single-line scrubbed `.message`). The server object is not created.
     - `runMcpStdio()` catches construction errors, writes one scrubbed
       single-line diagnostic to `stderr` only (never stdout JSON-RPC framing),
       and returns `1`; `bin/agent-lark-mcp.mjs` exits non-zero. Since tools are
       never served, no partial external set is exposed.
     - In-server tool calls resolve catalog; unknown template keeps existing
       `UNKNOWN_TEMPLATE` + sorted `available_templates`; external compile errors
       flow through existing tool error envelope/sanitization (`isError:true`,
       `ok:false`, scrubbed); existing tool input schemas unchanged (no new
       arbitrary path args); existing 9 tool names unchanged.
  4. **Never throw raw OS/JSON errors to callers** in expected paths; wrap and
     scrub. Unexpected internal exceptions still use existing MCP
     `INTERNAL_ERROR` / CLI catch paths with scrubbing.
- **Consequences**:
  - Agents can branch on stable codes/codes arrays; CLI tests can assert exit
    codes/stdout JSON; MCP startup failures are explicit and never serve a
    partial catalog.
  - Existing CLI/MCP error conventions remain compatible.
- **Alternatives rejected**:
  - Throwing raw `ENOENT`/`EACCES`/`SyntaxError`: leaks absolute paths and
    inconsistent shapes.
  - Serving MCP with an error flag instead of failing startup: partial/empty
    configuration could silently fall back to built-ins only, hiding misconfig;
    fail-closed startup is explicit.
  - Accepting per-tool path/error-message details from model args: security
    boundary and scratch surface.

---

## ADR-STL-014 — Phase 0 is a pure six-file spec anchor; implementation slices preserve backward compatibility and packaging

- **Status**: PROPOSED
- **Context**: LoopX flow requires Gate 1 human approval before implementation;
  the prior capsule established strict Phase 0 boundaries and evidence capture.
- **Decision**:
  1. **Phase 0 scope**: only the six files
     `specs/features/scene-templates-and-external-loader/{00-context.md,
     01-decisions.md,02-design.md,03-tasks.md,04-contract.md,05-evidence.md}`
     are added on `feat/scene-templates-external-loader-spec` branched from
     `origin/main` `89f670bf621644acbc282c9d232226fd5a532462` (`v0.6.1`). Zero
     changes to `src/`, `bin/`, `test/`, `skills/`, `examples/`, `docs/`,
     `README.md`, `CHANGELOG.md`, `package.json`, `package-lock.json`, or
     `~/.loopx/registry.global.json`. Contract remains `DRAFT`; Gate 1/Gate 2
     are not self-approved; LoopX goal binding is
     `PENDING-GATE1-REGISTRATION`; no merge/release/registry write.
  2. **Backward compatibility in slices**:
     - `pr-review` compile output, blocks, card, schema, reference JSON, and
       defaults stay unchanged (regression tests assert behavior; only global
       built-in list/available-template expectations intentionally gain the two
       new built-ins).
     - Raw `agent_hitl_v1` requests, store/lifecycle/receipt tools, callback
       protocol, Card 2.0 renderer, table renderer, reply/image/reaction
       behavior are untouched.
     - Existing 9 MCP tools retain names and input schemas; only
       `list_decision_templates` adds an additive `source` field and gains
       entries.
     - No new runtime dependency (`package.json` dependency set unchanged);
       template/loader implementation uses Node built-ins only; no package
       version bump inside the feature slices.
  3. **Packaging & hygiene**: `specs/` remains excluded from the npm tarball
     (`package.json.files` unchanged); `npm pack --dry-run --json` must show zero
     `specs/` entries; leak scan remains 0 findings; docs/Skill updates are
     limited to implementation slices and respect drift tests.
  4. **Slice gates** (detailed in `03-tasks.md`/`04-contract.md`): each slice
     requires RED tests before implementation, then full
     `npm test`, `npm run check:leaks`, `npm pack --dry-run --json` (0 specs),
     `loopx-flow doctor`, `loopx-flow pre-review --l0-only --json` (0
     violations), and registry SHA-256 unchanged; implementation begins only
     after human Gate 1 approval.
- **Consequences**:
  - Phase 0 can be reviewed/merged as documentation only without side effects.
  - Slices are independently reviewable and preserve existing integrations.
- **Alternatives rejected**:
  - Implementing any template/loader code in Phase 0: violates spec-anchor gate.
  - Changing package metadata/dependencies during Phase 0: unnecessary and
    blocks auditability.
  - Altering `pr-review` list-dependent assertions silently: updates must be
    explicit and reviewed.

---

## ADR-STL-015 — Documentation, Skill progressive disclosure, and drift locks for new templates and external loader

- **Status**: PROPOSED
- **Context**: Agents rely on the Skill index to choose the right reference and
  flag; runtime schema/reference drift already broke usability risk in previous
  feature work, so `test/skill-drift.test.mjs` locks JSON references to runtime
  schema.
- **Decision**:
  1. Slice 1 adds generated reference JSON files
     `skills/agent-lark-ui/references/contract-change.json` and
     `tech-decision.json` (deep-equal to each template's `getSchema()`), and
     updates `skills/agent-lark-ui/SKILL.md` route table + entrypoint/guardrail
     text for the new templates and `--list-templates`, keeping the Skill file
     within the 35–50 line bound enforced by `test/skill-drift.test.mjs`.
  2. Slice 2 updates `SKILL.md`, `README.md`, `docs/protocol.md`, and
     `CHANGELOG.md` with external loader usage/flags/env, declarative JSON
     format summary, required `minimal_example`, safe block subset, collision
     policy (`TEMPLATE_NAME_CONFLICT`), and security guarantees/failure modes.
  3. `test/skill-drift.test.mjs` drift-locks all template references
     (`pr-review.json`, `contract-change.json`, `tech-decision.json`), blocks
     schema, and required Skill route/flag tokens; tests validate that reference
     JSON files parse and equal runtime `getSchema()`.
  4. `src/index.mjs` exports all public new templates/constants/functions/loader
     APIs with distinct names; `package.json` `exports` unchanged (root export
     covers public API; internal modules remain importable for tests via relative
     paths as existing tests do).
  5. Examples `examples/contract-change-request.json` and
     `examples/tech-decision-request.json` are added in Slice 1 and covered by
     `test/examples.test.mjs`/template tests; external loader tests use temp
     dirs/fixtures in tests rather than shipping arbitrary templates.
- **Consequences**:
  - Agents discover and use new templates/flags from the minimal Skill index;
    schemas cannot drift from references.
  - Documentation covers failure modes and security boundaries expected by
    operators.
- **Alternatives rejected**:
  - Updating README only without Skill reference drift locks: drift returns.
  - Embedding full schemas in SKILL.md: violates minimal progressive
    disclosure and line bound.
  - Exporting internal loader helpers with conflicting names (`getSchema`):
    causes ambiguous root exports; use explicit distinct names.
