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
  - Shared sanitization lives in `src/templates/sanitize.mjs` and is used by
    all built-in and external templates; `pr-review.mjs` public API, error
    shapes, ordinary-input output and reference schema remain backward
    compatible while gaining the same secret/control sanitization.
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
     shared `TemplateValidationError` (imported/reused from
     `src/templates/pr-review.mjs`, not a new error class), `contractChangeTemplate`,
     `validateContractChangeInput`, `assertValidContractChangeInput`,
     `compileContractChangeInput`, `CONTRACT_CHANGE_JSON_SCHEMA`,
     `CONTRACT_CHANGE_MINIMAL_EXAMPLE`, `getContractChangeSchema`.
     Both `assertValidContractChangeInput` and
     `assertValidTechDecisionInput` are exported and throw
     `TemplateValidationError` (with `.result` set to the structured failure
     result) exactly like `assertValidTemplateInput`. `validate(input,
     context?)`/`compile(input, context?)`/`getSchema(context?)` accept the
     optional `{secrets}` context defined in ADR-STL-012.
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
       `MISSING_REQUIRED_EVIDENCE` entry on `recommended_option`; duplicate
       trimmed alternative names fail `INVALID_TEMPLATE_INPUT` with error
       `{field:'alternatives[i].name', code:'DUPLICATE_ALTERNATIVE_NAME',
       why, hint}` (locked code);
     - source alias precedence matches `pr-review`: if `source_bot` is an own
       input property it is used; `source_agent` is consulted only when
       `source_bot` is absent; both/aliases are never merged;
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
     instructions document the new built-ins/external discovery while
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
       `approval`), exactly the `DECISION_KINDS` accepted by
       `validateDecisionRequest()`.
     - `title_template`, `summary_template`: required template strings (see
       placeholder grammar) producing the DecisionRequest title (≤ 200) and
       summary (≤ 4000). Every raw template string is bounded to
       `MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20000` UTF-16 code units and at
       most `MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64` placeholders.
     - `fields`: required dense array of 1–32 field definitions, allowed keys
       `name`, `type`, `required`, `max_length`, `single_line`, `description`,
       `hint`:
       - `name` required matching `^[a-z][a-z0-9_]{0,39}$`; unique; must not be
         a reserved name. `RESERVED_FIELD_NAMES` is the exact locked set
         `{__proto__, constructor, prototype, request_id, source_bot,
         source_agent, goal_id, item_id, kind, title, summary,
         detail_markdown, urgency, expires_at, allow_input, options, images,
         tables, subject_id, subject_revision}`; the first three are globally
         forbidden keys and the rest are protocol/common input fields;
         violation is `RESERVED_FIELD_NAME`;
       - `type` required enum `string|string_list`; `string_list` enforces at
         most `MAX_EXTERNAL_LIST_ITEMS = 20` items (`max_items` is fixed to 20
         in v1, not author-configurable);
       - `required` optional boolean (default `false`);
       - `max_length` optional integer: for `string` default 2000, range
         1–20000; for `string_list` item limit default 200, range 1–2000;
       - `single_line` optional boolean (default `false`) for `string`; list
         items are always single-line; setting `single_line` on `string_list`
         fails `INVALID_CONTENT` (not ignored);
       - `description` optional 0–200 chars; `hint` optional 0–300 chars.
     - `options`: static `agent_hitl_v1` option objects aligned exactly with
       `validateDecisionRequest()`/`src/hitl-card.mjs`, with per-kind rules:
       - `kind:'approval'`: `options` is optional. Omitted means the compiler
         omits `options` from the candidate request so
         `validateDecisionRequest()` injects the two
         `DEFAULT_APPROVAL_OPTIONS`; when present it must be a dense array of
         2–4 options (protocol `MAX_APPROVAL_OPTIONS = 4`, approval minimum 2).
       - `kind:'single_choice'` or `'action_trigger'`: `options` is REQUIRED
         and must be a dense array of 1–10 options (protocol `MAX_OPTIONS =
         10`); omission fails `INVALID_OPTION` on `options`.
       - Allowed static fields are exactly `id`, `label`, `style`,
         `description`, `button_label` (protocol option fields minus
         `payload`); `payload` and unknown option keys fail `INVALID_OPTION`.
         No placeholders are allowed in any option string. All options pass
         through the protocol option rules at declaration load; any protocol
         rejection fails `INVALID_OPTION`.
       - `allow_input` is a runtime input field, not a declaration option: it
         is optional boolean, defaults to `false`, is passed to
         `validateDecisionRequest()` for every kind, and the compiler always
         emits an explicit boolean. `src/hitl-card.mjs` renders the remark form
         only for `kind:'approval' && allow_input !== false`; no new
         `allow_input` behavior is introduced for other kinds.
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
       returned by `getSchema()` as a sanitized defensive copy.
     - **Exact key policy (all objects)**: `FORBIDDEN_KEYS = ['__proto__',
       'constructor', 'prototype']` are rejected at every object depth in
       strict JSON, direct definition validation, `minimal_example`, schema
       generation inputs, external compile input (including nested values), and
       all template payloads, before unknown-key checks; violation code
       `FORBIDDEN_KEY`. Unknown keys at any object level fail closed with
       `UNKNOWN_FIELD` (no raw key text echoed). Prototypes are never read or
       mutated.
     - Parsed/null-prototype values are never copied with generic spreads or
       `deepClone`; only explicitly allowlisted own fields are copied into
       fresh plain objects after validation.
  2. **Placeholder grammar v1**: exact `{{field_name}}` where `field_name`
     matches a declared field name (`^[a-z][a-z0-9_]{0,39}$`). No whitespace,
     expressions, filters, dot paths, indexing, conditionals, loops, or function
     calls. Any `{{` in a template string that does not form a complete valid
     placeholder is `INVALID_PLACEHOLDER_SYNTAX`; any placeholder naming an
     undeclared field is `UNKNOWN_PLACEHOLDER`; placeholders in static/
     structural fields or `when_field` are `PLACEHOLDER_NOT_ALLOWED`. A stray
     `}}` outside a placeholder is also `INVALID_PLACEHOLDER_SYNTAX`. Literal
     text may contain single `{` or `}`; literal `{{`/`}}` escapes are not
     supported in v1 (writers must avoid them; fail closed rather than partial
     parsing).
  3. Placeholder interpolation is allowed only in leaf text fields explicitly
     listed above (`title_template`, `summary_template`,
     `subject.*_template`, block `markdown`/`title`/`alt`). Block `type`,
     `tone`, `expanded`, `img_key`, `when_field`, field definitions, and
     options are static literals; no placeholder can alter structure, enum
     values, option ids, image keys, or field names.
  4. Input evidence fields for external templates are flat top-level keys only:
     the exact common implicit allowlist (`request_id`, `source_bot`,
     `source_agent`, `goal_id`, `item_id`, `urgency`, `expires_at`,
     `allow_input`) plus declared `fields`. External templates never accept
     `options`, `images`, `tables`, `kind`, `title`, `summary`, other protocol
     request fields, nested objects, or unknown keys as runtime input in v1;
     compiler emits protocol `images: []`, `tables: []` (normalized by
     protocol). Any forbidden key anywhere in the input fails `FORBIDDEN_KEY`;
     any unknown top-level key fails `UNKNOWN_FIELD` with `field:'$'` and no
     echo of the key; any non-string/list value for a declared field fails
     `INVALID_TYPE`.
  5. Optional-field semantics: absent/blank/empty `string` or `string_list`
     substitutes the empty string `""`; `string_list` renders as `- item`
     bullet lines joined with `\n` (each item max_length, at most 20 items);
     block-level `when_field` omits the block when the referenced field is
     absent/blank/empty. A block that becomes blank/invalid after substitution
     fails closed with a structured compile error (never silently dropped
     unless `when_field` omitted it). Rendered output is bounded before join by
     saturated length arithmetic (ADR-STL-008).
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
  1. **Declaration load pipeline** (once per template, with loader `secrets`):
     1. strict JSON parse (ADR-STL-009) producing null-prototype containers;
     2. reject forbidden keys (`__proto__`, `constructor`, `prototype`) at
        every object depth, then validate declaration shape/types/bounds/
        static strings/placeholders/`when_field`/blocks/options/subject
        against allowlists, rejecting unknown keys and control characters;
        static declaration strings are scrubbed with loader secrets + built-in
        redaction (ADR-STL-012) into a frozen sanitized declaration view
        before length/control/protocol validation; diagnostics use the same
        sanitization;
     3. parse every template string into an immutable token array
        `[{kind:'literal', text} | {kind:'field', name}]` in a linear scan;
        enforce raw string ≤ `MAX_EXTERNAL_TEMPLATE_STRING_CHARS` (20000) and
        placeholder count ≤ `MAX_EXTERNAL_PLACEHOLDERS_PER_STRING` (64);
        scrub literal segments with loader secrets and normalize multiline
        CRLF/CR→LF before validation; validate placeholder names against
        declared fields and allowed leaf positions; reject malformed/stray
        `{{`/`}}`; reject placeholder strings in structural/static positions;
     4. build a frozen template object with `name`, `version`, sanitized
        `description`, `source:'external'`, `validate(input, context?)`,
        `compile(input, context?)`, `getSchema(context?)`; only the sanitized
        declaration view is stored (raw loader secrets are never retained);
     5. validate `minimal_example` by recursively scrubbing/normalizing its
        strings with loader secrets, rejecting forbidden keys, and compiling
        the scrubbed copy with `{secrets}`; it must yield `ok:true`, and the
        scrubbed copy is stored for schema output; otherwise fail load closed
        with loader error `INVALID_EXTERNAL_TEMPLATE` + detail code
        `INVALID_EXAMPLE` (single generic reason naming the failing compile
        code, never raw values).
  2. **Input compile pipeline** (per call; order matters):
     1. require plain/null-prototype input object (not array/class instance);
        recursively reject own `FORBIDDEN_KEYS` at every depth (`FORBIDDEN_KEY`)
        and verify own string keys only; validate top-level allowlist (common
        implicit keys + declared fields); unknown top-level keys return
        `UNKNOWN_FIELD` at `field:'$'` without echoing key text; non-string/
        non-list values for declared fields are `INVALID_TYPE`; never read
        inherited properties;
     2. enforce the raw input budget **before any scrubbing/trimming**:
        sum the UTF-16 code-unit lengths of all accepted common string values,
        declared string values, and declared list item strings (only values
        that are actually strings; malformed types fail type validation without
        stringification); if total > `MAX_EXTERNAL_INPUT_CHARS` (262144),
        return `INVALID_TEMPLATE_INPUT` error `INVALID_LENGTH` field `$` before
        allocating scrubbed copies; this total budget is re-checked after
        scrubbing;
     3. sanitize **before any validation** using the shared free-text helper
        (configured secrets first, then built-in Bearer/assignment/unsafe-URL
        scan including sensitive fragment tokens, final configured re-scrub;
        clean URLs preserved; invalid/non-http(s) URL-named fields fall back to
        this full free-text pipeline; see ADR-STL-012)
        for every string input (common
        `request_id`/`source_bot`/`source_agent`/`goal_id`/`item_id`/
        `expires_at`, declared strings, list items); then validate common
        patterns/lengths and declared fields on the sanitized strings:
        normalize multiline CRLF/CR → LF; reject remaining disallowed C0/C1;
        single-line/list items reject all C0/C1 including CR/LF/tab; trim;
        enforce `required`, `max_length`, and `MAX_EXTERNAL_LIST_ITEMS = 20`;
        collect missing required entries and optional errors separately;
     4. if any required missing → return
        `{ok:false, code:'MISSING_REQUIRED_EVIDENCE', template,
        missing, errors?}`; else if any errors → `{ok:false,
        code:'INVALID_TEMPLATE_INPUT', template, missing:[], errors}`; all
        diagnostic text is scrubbed and single-line normalized;
     5. render template strings (`title_template`, `summary_template`,
        `subject.*_template`) with a **pre-join length budget**: prepared
        values are already sanitized/bounded; before constructing any piece
        array or joined string, compute saturated piece lengths
        (`literal.length`; string value `.length`; `string_list` rendered
        length = empty `0`, otherwise `sum(item.length + 2) + (count - 1)`
        without allocating `- item` strings) and saturating sums capped at
        `limit + 1`; reject with structured `INVALID_TEMPLATE_INPUT`
        `INVALID_LENGTH` on the template path **before allocation** if the
        predicted leaf length exceeds its target limit (title 200, summary
        4000, subject each 200) or the cumulative rendered budget
        (`MAX_EXTERNAL_RENDERED_CHARS = 262144` across title, summary,
        subject fields, and every block leaf) would be exceeded; only after
        the budget passes, build the output with a single-pass token append
        (`pieces.push` + `join('')`), then sanitize combined output with
        active `context.secrets` + built-in redaction, normalize/validate
        controls and blank/non-blank rules, and re-check both per-leaf and
        cumulative rendered budgets **after scrubbing** (fail closed if
        scrubbing grew output past a cap); no silent truncation, no recursive
        expansion, values never re-scanned for placeholders;
     6. assemble candidate DecisionRequest from explicit allowlisted own fields
        only into a fresh plain object: `request_id`, `source_bot`, `kind`
        (declaration kind), `title`, `summary`, `subject_id`/
        `subject_revision` only when rendered non-empty, sanitized static
        `options` **only when the declaration provides them** (for
        `approval` omitted/null input means omit so protocol injects
        `DEFAULT_APPROVAL_OPTIONS`; for `single_choice`/`action_trigger`
        options are required by declaration validation), common optional
        `goal_id`/`item_id`/`urgency`/`expires_at`, and explicit
        `allow_input` boolean defaulting to `false`; never spread/copy
        untrusted objects; run `validateDecisionRequest(candidate)`, map
        errors to missing/errors envelopes, and use normalized `request`
        (which carries protocol-normalized options/defaults/`images:[]`/
        `tables:[]`) for actions;
     7. build blocks from the sanitized declaration view in declaration order,
        skipping `when_field`-gated blocks when the referenced prepared field
        is absent/blank/empty; each template leaf uses the same pre-join
        budget + single-pass render + post-scrub validation, with leaf limits
        markdown ≤ 20000, callout/collapsible title ≤ 200, image alt ≤ 200;
        apply the cumulative `MAX_EXTERNAL_RENDERED_CHARS` budget across block
        leaves too; append `{type:'actions', request}`; fail closed if block
        count > `MAX_BLOCKS`;
     8. call `validateBlocks(blocks)` and `renderBlocksToElements(blocks)`
        (fail closed on any blocks error; map to structured template errors
        referencing `blocks[i].<field>`); construct card with `schema:'2.0'`,
        shared config, header title
        `truncateText("[<template name> · <source_bot>] <request.title>", 200)`
        and `headerTemplateFor(request)`; apply the shared outward payload
        sanitizer (active secrets + C0/C1 normalization) to the complete
        result, then re-check leaf/card bounds and fail closed with
        `TEMPLATE_COMPILE_ERROR` if sanitization ever violates them;
     9. return `{ok:true, template, schema_version:'1.0', source:'external',
        request, blocks, elements, card}`; `validate(input, context?)` runs
        steps 1–5/6 validation only and returns `{ok:true, template,
        schema_version:'1.0', source:'external'}` on success.
  3. **Interpolation implementation**: tokenize at load; at compile, first
     compute the saturated budget for every token piece/list rendering and
     cumulative output budget, then build `pieces[]` in one pass by iterating
     immutable tokens and pushing literal text or the prebuilt sanitized field
     value, followed by `pieces.join('')` once. Never call
     `String.prototype.replace(pattern, value)` with an untrusted replacement
     string (which interprets `$&`, `$1`, `$'`), never use regex to substitute,
     never re-scan rendered/interpolated output for `{{...}}`, and never
     expand placeholder values recursively. Values containing `{{other}}`
     remain literal text. All scanning is linear; no user regex; repeated
     placeholders are capped at 64 per template string and total rendered
     characters are capped.
  4. **Escaping/content model**: output is only the allowlisted block IR and
     card elements produced by `renderBlocksToElements()`; no raw HTML, script,
     raw Card JSON, or structure-injection surface exists because interpolated
     values can only populate validated leaf text fields and block structure/
     enums/keys are static. Multiline `markdown`/`summary` values are Card 2.0
     markdown content (same content model as built-in templates) after secret
     scrubbing and C0/C1 normalization. Single-line outputs (`title`, subject,
     list items, callout/collapsible titles) reject controls including newlines
     so they cannot break card structure or single-line diagnostics.
  5. **Generated schema**: `getSchema(context?)` returns defensive deep copies
     of `{template, schema_version:'1.0', json_schema, minimal_example}` built
     deterministically from the sanitized declaration view and scrubbed with
     `context?.secrets`: draft 2020-12 object schema with `$schema`, `title`,
     sanitized `description`, `additionalProperties:false`, common input
     properties + declared field properties (`string` with
     `minLength:1/maxLength`, `string_list` arrays with `minItems` and
     `maxItems: MAX_EXTERNAL_LIST_ITEMS = 20`, items `maxLength`), `required`,
     `anyOf` source_bot/source_agent, and per-kind `kind`/`options`/`allow_input`
     semantics (`allow_input` boolean default `false`; `options` omitted only
     for approval default); `minimal_example` is the stored sanitized copy;
     all returned strings pass the outward payload sanitizer; caller mutation
     of returned values never affects the template; `schema_version` is the
     external format version `'1.0'`.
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
     - forbidden keys `__proto__`, `constructor`, `prototype` at every object
       level (`FORBIDDEN_KEY`); `FORBIDDEN_KEYS` is the exact locked list
       `['__proto__', 'constructor', 'prototype']` matched by exact own-key
       equality at every object depth;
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
     and template names are allowlisted regex/enums. Before any unknown-key or
     type check, direct validators recursively scan every supplied object
     (declaration, `fields[]`, `subject`, `blocks[]`, `options[]`, `payloads`,
     `minimal_example`, compile input, and any nested value up to depth 32)
     with `Object.getOwnPropertyNames` for exact `FORBIDDEN_KEYS` and reject
     `FORBIDDEN_KEY`; unknown keys at any object level fail `UNKNOWN_FIELD`
     with the containing object path (never echoing raw unknown key text).
     `RESERVED_FIELD_NAMES` (locked in ADR-STL-007) is enforced for declared
     field names with `RESERVED_FIELD_NAME`. Never spread or deep-clone
     untrusted objects generically into runtime behavior; only allowlisted own
     fields are copied into fresh plain objects.
  5. `Object.prototype` must remain untouched after parsing/validation/compile
     tests containing `__proto__`, `constructor`, `prototype` payloads at every
     level, including declared fields, options, blocks, payloads, input values
     and committed examples/schema outputs.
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
  boundary. `agent-lark-ui` is a local single-user CLI / stdio MCP tool, and
  external templates must work natively on both macOS (primary local host) and
  Linux. Risks include symlink/path traversal to unintended files, FIFO/
  device blocking, oversized files, huge directories, non-regular files,
  partial registration from mixed invalid dirs, and environment-variable
  surprises in unrelated CLI modes. Same-UID concurrent attacker
  parent-directory swap-and-restore races on macOS (Node.js lacks `openat(2)`
  fd-relative bindings) are explicitly out of scope rather than handled by
  disabling macOS.
- **Decision**:
  1. **Limits (locked constants)**:
     `MAX_TEMPLATE_FILE_BYTES = 262144` (256 KiB);
     `MAX_TEMPLATE_JSON_DEPTH = 32`;
     `MAX_TEMPLATE_DIR_ENTRIES = 1024`;
     `MAX_TEMPLATE_FILES = 64`;
     `MAX_EXTERNAL_FIELDS = 32`; `MAX_EXTERNAL_BLOCKS = 32`;
     `MAX_EXTERNAL_LIST_ITEMS = 20`;
     `MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20000`;
     `MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64`;
     `MAX_EXTERNAL_INPUT_CHARS = 262144`;
     `MAX_EXTERNAL_RENDERED_CHARS = 262144`;
     `MAX_DIAGNOSTIC_CHARS = 300`;
     `TEMPLATE_BASENAME_DIAG_MAX = 80`;
     template filename pattern `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$` (no
     dotfiles/hidden/unicode/path separators; exact lowercase `.json`).
     The loader is **cross-platform and must work natively on both macOS and
     Linux** (no Linux-only platform gate and no `/proc/self/fd` dependency).
     `fs.constants.O_NOFOLLOW` and `fs.constants.O_NONBLOCK` are required for
     every explicit file and directory-candidate open (both are available on
     macOS and Linux); if unavailable on an unsupported platform, fail closed
     `TEMPLATE_PATH_UNSAFE` rather than dropping flags. With zero configured
     sources the loader returns `{ok:true,templates:[],sources:{file_count:0,
     dir_count:0}}` without touching any path.
     **Honest local single-user threat model**: `agent-lark-ui` is a local
     single-user CLI / stdio MCP tool. The loader defends against misconfigured
     path traversal (`..`), symlinks pointing outside the configured root,
     symlink loops, non-regular files (FIFO/device/socket/directory), oversized
     files, prototype pollution, arbitrary code execution, and secret leakage.
     Same-UID concurrent attacker parent-directory swap-and-restore races on
     macOS (where Node.js lacks `openat(2)` fd-relative bindings) are explicitly
     documented as **out-of-scope residual risk**, rather than claiming an
     impossible guarantee or disabling macOS; the cross-platform open contract
     below applies identically on macOS and Linux.
  2. **Cross-platform path binding and single-fd open (locked)**:
     - path values must be non-empty strings without NUL/C0 controls
       (`TEMPLATE_PATH_UNSAFE`); reject any `..` path segment and any resolved
       path escape outside the canonical configured root (`path.relative`
       containment check) with `TEMPLATE_PATH_UNSAFE`; resolve to absolute form
       with `path.resolve`;
     - canonicalize the configured root with `realpathSync`: for a directory
       source reject a symlink final component via `lstatSync` and use
       `canonicalRoot = realpathSync(resolvedDir)`; for an explicit file reject
       a symlink final leaf via `lstatSync` and use
       `canonicalRoot = realpathSync(path.dirname(resolvedFile))` with leaf
       `resolvedPath = path.join(canonicalRoot, basename)`; canonicalizing
       system ancestors such as macOS `/var → /private/var` is allowed;
     - `lstatSync` checks reject symlinks along relative path segments from the
       canonical root (including the leaf/candidate basename): any symlink
       component or symlink loop fails closed `TEMPLATE_PATH_UNSAFE`; relative
       segments must resolve inside `canonicalRoot`, and matching directory
       entries use single basename components only (no separators, no escape);
     - open the leaf/candidate file **exactly once** with
       `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`; map
       `ELOOP`/`ENOTDIR`/`EISDIR` to `TEMPLATE_PATH_UNSAFE`, `ENOENT`/`EACCES`
       to `TEMPLATE_IO_ERROR`. `st = fs.fstatSync(fd)` must satisfy
       `st.isFile()`; reject `st.size > MAX_TEMPLATE_FILE_BYTES`
       (`TEMPLATE_FILE_TOO_LARGE`); capture `st.dev`/`st.ino`;
     - **read exclusively from the opened fd**: loop `fs.readSync(fd, buffer,
       0, 65536, null)` in 64 KiB chunks accumulating at most
       `MAX_TEMPLATE_FILE_BYTES + 1` bytes; if total bytes exceed the cap
       (file grew) reject `TEMPLATE_FILE_TOO_LARGE`; re-`fstat` the same fd
       after reading and require it is still a regular file with the same
       `dev`/`ino`; close the fd in `finally`; never call `readFileSync(path)`
       or reopen the leaf by path;
     - **Residual risk (documented, out of scope)**: Node.js does not expose
       `openat(2)`/fd-relative directory bindings on macOS; a same-UID
       concurrent attacker racing a parent-directory rename/swap-and-restore
       between the `lstatSync`/path checks and the single `openSync`/read is
       outside the local single-user threat model and is not claimed impossible
       or caught by a fallback. The loader still fails closed on all
       observable symlink/non-regular/traversal/size conditions; Linux uses the
       same cross-platform contract.
     - one file contains exactly one template definition (object).
  3. **Directory loading** (`--templates-dir` or MCP `templatesDir`):
     - validate path, reject `..`/escape, reject a symlink final root component
       via `lstatSync`; canonicalize root with
       `canonicalRoot = realpathSync(resolvedDir)`; verify root is a real
       directory (`lstatSync(canonicalRoot).isDirectory()`), open it once with
       `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and verify `fstatSync(fd)
       .isDirectory()`;
     - enumerate direct entries under `canonicalRoot` (`readdirSync(
       canonicalRoot, {withFileTypes:true})`), count every direct entry and
       fail closed after `MAX_TEMPLATE_DIR_ENTRIES` (1024) entries
       (`TEMPLATE_DIR_TOO_MANY_ENTRIES`); matching names >
       `MAX_TEMPLATE_FILES` (64) → `TEMPLATE_DIR_TOO_MANY_FILES`; zero
       matching → `TEMPLATE_DIR_EMPTY`;
     - no recursion: only direct entries; entries whose basename does not match
       the `.json` filename pattern are ignored (ordinary files/dirs/dotfiles);
       for each matching candidate construct `entryPath =
       path.join(canonicalRoot, basename)`, verify `path.dirname(entryPath) ===
       canonicalRoot` (path-escape check) and `lstatSync(entryPath)` reject a
       symlink/non-regular entry (directory/FIFO/socket/device) with
       `TEMPLATE_PATH_UNSAFE`; do not trust Dirent type; open the candidate
       once with `fs.openSync(entryPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`,
       verify `fstatSync(fd).isFile()`, apply the same size/bounded-fd-read/
       re-fstat rules as explicit files, and close in `finally`;
     - directory is processed in deterministic sorted basename code-unit order;
     - **Residual risk (same as explicit file)**: on macOS where Node.js lacks
       `openat(2)` fd-relative bindings, a same-UID concurrent attacker
       parent-directory swap-and-restore race during candidate validation/open
       is out-of-scope residual risk and is documented rather than claiming an
       impossible guarantee; symlink candidates and observable swaps fail closed
       `TEMPLATE_PATH_UNSAFE` via `lstatSync`/`O_NOFOLLOW`/`fstat.isFile()`.
       macOS and Linux share this exact contract; there is no Linux-only gate or
       fail-closed macOS disablement.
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
  - Paths outside the explicitly selected canonical root cannot be reached via
    `..`, path escape, or symlink entries; symlink loops, special files,
    oversized files, and observable swaps fail closed (`TEMPLATE_PATH_UNSAFE`/
    `TEMPLATE_FILE_TOO_LARGE`) without blocking.
  - macOS and Linux both load external templates natively using the same
    canonical-root/`lstatSync`/`O_NOFOLLOW|O_NONBLOCK`/fd-only-read contract;
    no `/proc/self/fd` or Linux-only gate exists. Same-UID concurrent
    parent-directory swap-and-restore on macOS remains documented out-of-scope
    residual risk (no impossible guarantee claimed).
  - Mixed valid/invalid directories never partially register templates.
  - Environment configuration never surprises non-template CLI modes.
- **Alternatives rejected**:
  - `fs.readFileSync()` + `JSON.parse()`: follows symlinks, can block on FIFOs,
    has no size cap, reopens/reads by path, and loader errors leak absolute
    paths.
  - Linux-only `/proc/self/fd` component fd-walk with fail-closed macOS: makes
    external templates unusable on the primary macOS host; rejected in favor
    of the cross-platform open contract plus honest local threat-model scope.
  - macOS pathname open without `realpathSync`/lstat/`O_NOFOLLOW|O_NONBLOCK`/fd-
    only read or silent admission of concurrent same-UID parent swaps: overclaims
    guarantees or leaves leaf-symlink/FIFO/reopen hazards; rejected.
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

## ADR-STL-012 — Domain-separated secret scrubbing, C0/C1 normalization, and safe diagnostics are applied before validation and at every output page

- **Status**: PROPOSED
- **Context**: Template inputs, external template files, and error messages can
  contain credentials or control characters. Existing `v0.6.1` work established
  scrub-before-length/control validation at service/store layers using
  `scrubConfiguredSecrets` and `redactSensitiveText`. External templates add
  interpolation and file diagnostics, which must not become leak channels.
  Two hazards must be avoided: existing `redactSensitiveText` replaces every
  `https?://\S+` URL (so blanket application destroys valid `pr.url`/
  `diff_url`/`$schema` values and ordinary schema/example outputs), and running
  built-in regexes before configured-secret matching can split a configured
  secret (including one containing spaces) into unredacted fragments.
- **Decision**:
  1. **Shared domain-separated sanitization module** (`src/templates/sanitize.mjs`,
     used by all template modules, catalog, CLI and MCP). Secret lists normalize
     to unique non-empty strings; missing/invalid context secrets become `[]`;
     no input is mutated. In every domain, configured-secret scrubbing runs
     **first**:
     - `sanitizeTemplateText(value, secrets)` — **free-text domain** (titles,
       summaries, markdown, descriptions, hints, labels, option text, table/
       image alt, declarations, external input fields, narrative evidence):
       (1) `scrubConfiguredSecrets(value, secrets)` exact + mixed-case
       percent-encoded + query-form `+` variants first; (2) built-in generic
       redaction on the configured-scrubbed value in ≤3 bounded passes: Bearer
       `\bBearer\s+\S+` and assignment
       `(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+`
       (case-insensitive) → `[REDACTED]`; **no blanket `https?://\S+` URL
       redaction**; (3) scan embedded `https?://\S+` tokens: valid http(s) URL
       with no userinfo, no sensitive query-parameter name, and no sensitive
       fragment-parameter name stays byte-identical; token with userinfo,
       query-parameter/fragment-parameter decoded name matching
       `/token|secret|password|passwd|authorization|api[_-]?key|signature/i`
       (case-insensitive; fragment pairs split on `&`), nested unsafe http(s)
       redirect URL parameter value, or unparseable http(s) token is replaced
       wholly with `[REDACTED]`; (4) final `scrubConfiguredSecrets(...,
       secrets)` re-scrub. Clean URLs in narrative text are preserved.
     - `sanitizeTemplateUrl(value, secrets)` — **structured URL domain,
       applied only when the field is schema-confirmed URL-typed
       (`pr-review` `pr.url`/`review.url`, `contract-change` `contract.url`,
       `tech-decision` `decision.url`) or the value parses as a valid
       `http://`/`https://` URL**:
       (1) `scrubConfiguredSecrets(value, secrets)` first then replace inserted
       `[REDACTED]` marker with URL-safe `REDACTED`; (2) parse with URL parser;
       **if invalid/non-http(s), fall back to the full free-text pipeline
       (`sanitizeTemplateText`: configured-first, full built-in Bearer/
       assignment/URL-token scan, final configured re-scrub) and return that
       scrubbed string** so field validation rejects it deterministically
       (never preserve unredacted non-URL text merely because a field/key is
       named `url`/`*_url`); (3) for valid http(s), clear `username`/
       `password`, remove query parameters whose decoded name matches the
       sensitive-name regex above, parse the `#fragment` as `&`-separated
       parameter pairs and remove/drop fragment entries whose decoded name
       matches the same sensitive-name regex (e.g. `access_token`, `id_token`,
       `token`, `signature`; clear `hash` when no fragment entries remain), and
       recursively sanitize any remaining query/fragment parameter value that
       itself parses as an `http(s)://` URL (clear userinfo, sensitive query
       and sensitive fragment params; bounded depth ≤3); (4) unchanged input
       returns original byte-identical; configured-only change returns
       URL-safe scrubbed string; userinfo/query/fragment/nested-URL removal
       returns serialized URL. No Bearer/assignment/blanket URL regex runs on
       valid URL-domain values. Clean `https://github.com/acme/service/pull/7`
       and harmlessly parameterized/fragmented URLs remain byte-identical with
       `secrets:[]` or unrelated secrets.
     - `sanitizeTemplateSchemaLiteral(value, secrets)` — **structural schema/
       literal domain** for `$schema`/`$id` and fixed schema keyword values:
       only `scrubConfiguredSecrets(value, secrets)`, no built-in regex/URL
       rewrite; `https://json-schema.org/draft/2020-12/schema` stays exact.
     - `sanitizeTemplateDiagnostic(value, secrets, max = MAX_DIAGNOSTIC_CHARS)` —
       **diagnostic domain** (diagnostics never carry legitimate URLs):
       (1) `scrubConfiguredSecrets` first; (2) existing built-in
       `redactSensitiveText` (Bearer/assignment/blanket URL) on the
       configured-scrubbed value; (3) configured re-scrub; (4) replace every
       C0/C1 control (`[\u0000-\u001f\u007f-\u009f]`, including CR/LF/tab) with
       one space, trim, truncate safely to ≤ max code units, final configured
       re-scrub and re-apply control normalization;
     - `sanitizeTemplatePayload(value, secrets)` — **domain-aware outward
       payload** bounded recursive deep copy (plain objects/arrays/primitives
       only, depth ≤ 16): keys `$schema`/`$id` use structural schema-literal
       domain; schema-confirmed URL fields use structured URL domain; generic
       keys named `url` or ending `_url` use structured URL domain **only when
       the value is a string parsing as a valid `http://`/`https://` URL**,
       otherwise they fall back to the full free-text pipeline; every other
       string leaf uses free-text domain (so external fields arbitrarily named
       `url`/`*_url` containing `token=literal-secret` etc. get built-in
       redaction); normalizes CRLF/CR to `\n` and replaces remaining disallowed
       C0/C1 (`[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`) with a
       space while preserving allowed `\t`/`\n`; single-line leaves are already
       control-free; never mutates compiled/frozen objects;
     - validators `assertSingleLineClean`, `assertMultilineClean` run on
       already-scrubbed strings; bounds are re-checked after every scrub and
       sanitization step, failing closed on overflow/control violation.
     - All built-in template modules (`src/templates/pr-review.mjs`,
       `contract-change`, `tech-decision`), the external compiler/schema, the
       catalog, CLI and MCP use this shared module; ignoring `context.secrets`
       or applying one blanket sanitizer across domains is non-compliant.
     - **Configured-first ordering guarantee**: configured exact/encoded
       scrubbing always precedes built-in generic regex redaction, with final
       configured re-scrub where specified. E.g. secret
       `prefixSecret token=abc suffixSecret` matches whole first and becomes
       `[REDACTED]` (`REDACTED` in URL-safe form), leaving no
       `prefixSecret`/`suffixSecret` fragment (including encoded variants).
       Contract language never claims "configured secrets win" via later
       matching.
  2. **Active secrets resolution & context**:
     - CLI template modes collect service secrets from `io.env ?? process.env`
       using existing env-secret keys (`LARK_APP_SECRET`, `FEISHU_APP_SECRET`,
       `LARK_APP_ID`, `FEISHU_APP_ID`, `AGENT_WEBHOOK_URL`, plus configured app
       secrets when present) without loading credentials for listing/schema/
       dry-run compilation or making network calls.
     - MCP uses existing `activeSecrets()` collection and passes `{secrets}` to
       load/validate/compile/getSchema/list descriptors.
     - Every template API (`validate(input, context?)`, `compile(input,
       context?)`, `getSchema(context?)`) accepts optional `{secrets}`; missing
       context means `secrets: []` and domain sanitization + C0/C1 policy still
       applies. External load also uses loader `secrets` for declarations and
       examples.
  3. **Scrub-before-validate (all inputs and static declarations)**:
     - Every external input string/list item and common string field passes
       free-text domain sanitization **before** pattern, normalization, trim,
       control, required/blank and length checks; raw input budget is checked
       before scrubbing (ADR-STL-008).
     - External declaration load builds a frozen **sanitized declaration view**
       using loader secrets: `description`, field `description`/`hint`, every
       template literal segment (sanitized then CRLF→LF normalized for
       multiline and control-checked), static option fields (`id`, `label`,
       `style`, `description`, `button_label`), block static literals
       (`img_key`, validated after scrub) and all strings in `minimal_example`
       are domain-sanitized (`url`/`*_url` keys URL domain only if value is a
       valid http(s) URL else full free-text pipeline; `$schema`/`$id`
       structural literal; other strings free-text) before final
       validation/storage; template `name` and `version` remain validated
       identifier literals. Protocol option validation runs on the sanitized
       option view; any post-scrub bound/control/schema failure fails closed at
       load with scrubbed diagnostics.
     - Built-in template inputs use the same domains through `compile`/
       `validate`: `pr-review` `pr.url`/`review.url`, `contract-change`
       `contract.url`, `tech-decision` `decision.url` pass through
       `sanitizeTemplateUrl` before URL validation; all other text inputs pass
       through free-text domain; clean `pr-review` fixture URLs compile
       unchanged; `$schema` remains structural; `pr-review` exports and
       ordinary-input output stay byte-compatible.
  4. **Complete rendered-output coverage**:
     - After pre-join budgeted single-pass interpolation, sanitize title,
       summary, subject id/revision, every block markdown/title/alt, and every
       static card/header/footer string with active secrets using the
       domain-appropriate sanitizer (free-text domain for narrative/card/
       option strings; schema-confirmed URL fields or valid `http(s)://` URL
       values use URL domain, invalid/non-http(s) `url`/`*_url` values use the
       full free-text pipeline; schema-literal domain for `$schema`/`$id`); then
       normalize/check controls,
       blank rules, per-leaf bounds and cumulative `MAX_EXTERNAL_RENDERED_CHARS`,
       failing closed if scrub growth exceeds a bound.
     - Option ids/labels/descriptions/button labels (including protocol
       `DEFAULT_APPROVAL_OPTIONS` and built-in options), `kind`, request
       fields, card header/template text, blocks, elements and table/image/alt
       content are covered by the domain-appropriate sanitizer before results
       are returned or sent. Outward payloads (compile result, dry-run
       blocks/card/elements, live-send request/card, schema, list descriptors,
       loader result, MCP JSON-RPC results and errors, CLI stdout JSON) pass
       through domain-aware `sanitizeTemplatePayload` with active secrets before
       emission/network send; a post-sanitize bounds/card validation failure
       fails closed (`TEMPLATE_COMPILE_ERROR` / MCP `INTERNAL_ERROR` with
       scrubbed message), never emitting raw data.
     - Template schemas (`getSchema`) are generated from the sanitized
       declaration view and passed through domain-aware `sanitizeTemplatePayload`
       with active secrets every call; `minimal_example` and descriptor
       `name`/`version`/`description` are sanitized at load and again outward.
       `$schema` stays exact for clean inputs and schema `minimal_example`
       still compiles `ok:true` after sanitization. Live send never sends an
       unsanitized request/card.
  5. **C0/C1 normalization (locked, no silent stripping of compile inputs)**:
     - multiline text fields (`string` with `single_line:false`, `summary`
       output, block `markdown` leaves): after domain scrubbing normalize
       `\r\n` and bare `\r` to `\n`, then reject remaining controls matching
       `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` (tab and
       newline allowed);
     - single-line fields (`single_line:true`, all `string_list` items, compiled
       `title`, subject renders, callout/collapsible titles, option strings,
       descriptions, hints, request_id/source_bot, URL fields): reject all
       C0/C1 controls including `\t`, `\r`, `\n`
       (`[\u0000-\u001f\u007f-\u009f]`);
     - declaration static strings follow the same target-leaf rules at load;
       multiline static template literals normalize CRLF/CR→LF before
       interpolation; `minimal_example` copy is scrubbed and CRLF→LF
       normalized;
     - diagnostics, `why`/`hint`, CLI/MCP stderr, loader errors and thrown
       messages use `sanitizeTemplateDiagnostic` (configured-first, all C0/C1
       including line breaks replaced with spaces, single-line ≤ 300 after
       scrub); outward JSON payload strings use domain-aware
       `sanitizeTemplatePayload` (CR normalized, disallowed C0/C1 replaced,
       allowed LF/tab preserved; URL/schema domains preserve valid URL syntax).
       No ambiguity/open alternative remains.
  6. **Diagnostics & error hygiene**:
     - error envelopes contain only structured fields/codes, generic
       `why`/`hint` text, declared safe field names, sanitized basenames
       (≤ `TEMPLATE_BASENAME_DIAG_MAX = 80`, safe charset, scrubbed), and
       counts; never raw input values, declaration content, absolute paths, env
       values, secrets, stack traces, or OS messages;
     - unknown input keys are never echoed: report `field:'$'`, code
       `UNKNOWN_FIELD`, generic why; unknown declaration keys report the
       containing object path with `UNKNOWN_FIELD` and no raw key text;
       forbidden keys report `FORBIDDEN_KEY` code/path only;
     - every generated diagnostic (loader/definition/compile/missing hints/
       CLI stderr/MCP stderr and tool error content) is passed through
       `sanitizeTemplateDiagnostic` with active secrets before return/write;
       template names echoed in unknown-template errors are sanitized with
       active secrets and controls too.
  7. **Schema/example safety**: `minimal_example` and generated schema returned
     by `getSchema(context?)` are deep copies; example strings are
     domain-sanitized and normalized with loader secrets at load and
     re-sanitized with active secrets on every call so schema output cannot
     reintroduce a secret from a declaration, label, option, hint or example;
     `$schema` uses structural-literal domain and clean URL fixtures remain
     byte-identical; returned mutable objects never alias template internals.
- **Consequences**:
  - Configured secrets (including spaces/encoded variants) are removed before
    built-in regexes can fragment them; no fragment leak in cards, CLI/MCP
    structured errors, stderr diagnostics, or schema/list outputs.
  - Clean valid URLs (`pr.url`, `diff_url`, schema `$schema`), schema examples,
    and `secrets:[]` ordinary `pr-review` outputs remain compatible; valid URL
    fields strip userinfo, sensitive query tokens, sensitive fragment tokens,
    nested unsafe redirect URLs, and configured secrets. Invalid/non-http(s)
    values in arbitrary external fields named `url`/`*_url` receive full
    configured-first free-text redaction instead of URL-domain bypass.
  - Control-character handling is explicit and testable per field class.
  - Scrub-before-length means redacted secret length does not mask over-limit
    input (matches existing receipt behavior).
- **Alternatives rejected**:
  - Blanket `redactSensitiveText` over every string: redacts all clean URLs
    (breaks `pr.url` validation and `$schema`) and can split configured secrets
    before their matcher; domain separation is required.
  - URL-domain preservation for arbitrary field names or non-URL text: lets an
    external field named `url`/`*_url` bypass built-in assignment redaction when
    its value is invalid/non-http(s); URL domain applies only to schema-confirmed
    URL fields or values parsing as valid `http(s)://` URLs, with full free-text
    fallback otherwise.
  - Keeping only userinfo/query stripping without fragment checks: leaks OAuth
    implicit/redirect tokens carried in `#access_token=...`, `#id_token=...`,
    `#signature=...`; fragment parameters are checked/removed like query params
    and nested redirect URLs are sanitized.
  - Built-in-first order with a later configured scrub: fragments
    configured secrets containing spaces at assignment/bearer boundaries and
    leaks surrounding fragments; configured-first order is required.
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
       Built-in `tech-decision` compile uses `DUPLICATE_ALTERNATIVE_NAME` in
       `INVALID_TEMPLATE_INPUT` `errors[]` at `alternatives[i].name`.
       An external `minimal_example` compile failure is wrapped at load as one
       loader error entry `{code:'INVALID_EXTERNAL_TEMPLATE',
       detail_code:'INVALID_EXAMPLE', field:'minimal_example', why:
       'minimal_example did not compile (<compile code>)', hint:'Fix
       minimal_example so it compiles against this template.'}` with no raw
       values; top-level loader code is `INVALID_EXTERNAL_TEMPLATE`.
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
