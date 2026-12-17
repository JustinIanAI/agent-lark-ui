# 04 — Feature Contract

- **Contract-Status**: DRAFT (pending human Gate 1 approval; NOT self-approved)
- **Feature**: `scene-templates-and-external-loader`
- **Feature Branch**: `feat/scene-templates-external-loader-spec` (Phase 0 spec
  PR); implementation branches derived from approved Gate 1 contract per LoopX
  workflow
- **LoopX Goal**: `PENDING-GATE1-REGISTRATION`
- **Base Commit**: `89f670bf621644acbc282c9d232226fd5a532462` (`origin/main`,
  `v0.6.1`)
- **Protocol Versions**: `agent_hitl_v1` (legacy alias `orca_hitl_v1`
  unchanged); Card schema `2.0`; safe blocks IR v1; external template schema
  v1 (`template_schema_version: "1.0"`)
- **Spec Anchors**: `specs/features/scene-templates-and-external-loader/00-context.md`,
  `01-decisions.md` (ADR-STL-001..015), `02-design.md`, `03-tasks.md`,
  `05-evidence.md`
- **Revision**: Phase 0 initial draft (2026-12-17)
- **Freeze Rule**: This contract is DRAFT and non-binding for implementation
  until a human reviewer approves Gate 1. After approval, any change to
  requirements, acceptance criteria, public error codes/shapes, limits,
  security invariants, scope, or allowed write scope requires an explicit
  contract revision and fresh approval. Implementation must not self-approve
  Gate 1, write to `~/.loopx/registry.global.json`, merge, or release.

## 1. Summary & Technical Requirement

Deliver two independently reviewable slices on top of `agent-lark-ui` v0.6.1:

1. **Slice 1 — Built-in PRD v2 scene templates**: add single-source built-in
   templates `contract-change` (Gate 1 contract/spec anchor approval) and
   `tech-decision` (architecture/technical option trade-off approval), each
   matching `pr-review` conventions: required-evidence self-healing, safe
   `blocks[]` rendering, default `kind:"approval"` and `allow_input:false`,
   protocol validation, Card 2.0 assembly, JSON Schema + minimal example,
   registry/CLI/MCP discovery, drift-locked Skill references, and docs/examples.
2. **Slice 2 — Safe external declarative template loader (zero-code
   extension)**: load declarative JSON v1 templates from explicit operator
   file/directory/env sources, enforce strict JSON and filesystem security
   (no JS execution/eval/import, no prototype pollution, no symlink/path
   escape/special files, bounded size/depth/count), compile only into the
   existing `DecisionRequest` schema and allowlisted `src/blocks.mjs` `blocks[]`
   IR via the existing validation/render pipeline, reject name collisions
   (`TEMPLATE_NAME_CONFLICT`; built-ins never shadowed) in isolated catalogs,
   and apply secret scrubbing and C0/C1 normalization across values, rendered
   outputs, errors, schema/examples, CLI, and MCP.

This is a **Technical Requirement** contract (zero user stories). Implementation
is gated by this document and the ADRs in `01-decisions.md`; all work is TDD as
specified in `03-tasks.md`.

## 2. Structured Requirements (`REQ-STL-*`)

### REQ-STL-001 — Built-in `contract-change` template (Slice 1)

Provide `src/templates/contract-change.mjs` as the single source of truth for
the Gate 1 contract/approval template, following `pr-review.mjs` conventions.

- Exports/constants: `CONTRACT_CHANGE_TEMPLATE = "contract-change"`,
  `CONTRACT_CHANGE_SCHEMA_VERSION = "1.0"`, frozen
  `DEFAULT_CONTRACT_CHANGE_OPTIONS` (3 options: `approve_contract` label
  `✅ 批准契约` style `primary`; `revise_contract` label `✏️ 退回修订` style
  `default`; `reject_contract` label `❌ 拒绝契约` style `danger`),
  `CONTRACT_CHANGE_JSON_SCHEMA`, `CONTRACT_CHANGE_MINIMAL_EXAMPLE`,
  `contractChangeTemplate`, validation/assert/compile helpers (including
  `validateContractChangeInput`, `compileContractChangeInput`,
  `getContractChangeSchema`; assert helper may be named
  `assertValidContractChangeInput`).
- Required evidence (missing/blank/wrong-type/over-limit/invalid control
  produces `MISSING_REQUIRED_EVIDENCE` with `missing[]` entries
  `{field, why, hint}` pointing at the exact field): `request_id`
  (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), `source_bot` or `source_agent`
  (1–64, `source_agent` aliases to `source_bot`), `contract` object with
  required `project` (1–120, `^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$`), `feature`
  (1–64, `^[a-z0-9][a-z0-9._-]{0,63}$`), `title` (1–300 single-line),
  `revision` (`^[0-9a-fA-F]{7,64}$`), `locked_decisions` (1–4000 multiline),
  `scope_impact` (1–2000 multiline).
- Optional fields: `contract.path` (1–400 single-line), `contract.url`
  (safe http(s) URL ≤2000), `breaking_changes` (dense string array ≤20 items
  each 1–1000), `risks` (same ≤20 × 1–1000), `rollback_notes` (1–2000
  multiline), `evidence_markdown` (1–20000), `images`/`tables` (validated via
  protocol), `options` (2–4 protocol options, overrides defaults), `goal_id`,
  `item_id`, `urgency`, `expires_at`, `allow_input` (default `false`; explicit
  `true` honored). Unknown top-level/nested keys and sparse arrays fail with
  structured errors; optional failures use `INVALID_TEMPLATE_INPUT`.
- Mapping: `kind:"approval"`; `subject_id = contract:<project>:<feature>`;
  `subject_revision = contract.revision`; `summary = locked_decisions`;
  `title = truncateText("<project>/<feature>: <title>", 200)`; optional common
  fields passed through; input passes `validateDecisionRequest`.
- Blocks deterministic order: summary; `范围与影响` info callout; conditional
  `破坏性变更`/`风险提示` warning callouts with bullet lines; conditional
  `回滚预案` info callout; conditional `查看完整证据` collapsible
  (`expanded:false`, chunked via `MAX_BLOCK_MARKDOWN - 256` surrogate-safe);
  image blocks; protocol table blocks; final `actions` block with normalized
  request. All blocks pass `validateBlocks`/`renderBlocksToElements`; card
  schema `2.0`, config `{wide_screen_mode:true, update_multi:true}`, header
  title `[Contract Change · <source_bot>] <title>` ≤200,
  `headerTemplateFor(request)` tone.
- Schema/metadata: draft 2020-12 schema mirrors field rules with
  `additionalProperties:false`, required list, `anyOf` source_bot/source_agent,
  description; `getSchema()` deep-clones schema and minimal example;
  `minimal_example` compiles `ok:true`. Inputs are never mutated; validation
  failure shape matches `pr-review` conventions (with both `missing` and
  `errors` when both exist).

### REQ-STL-002 — Built-in `tech-decision` template (Slice 1)

Provide `src/templates/tech-decision.mjs` as the single source of truth for
architecture/trade-off decision approval.

- Exports/constants: `TECH_DECISION_TEMPLATE = "tech-decision"`,
  `TECH_DECISION_SCHEMA_VERSION = "1.0"`, frozen
  `DEFAULT_TECH_DECISION_OPTIONS` (3 options: `approve_decision`
  `✅ 采纳推荐方案` `primary`; `revise_decision` `✏️ 补充论证` `default`;
  `reject_decision` `❌ 否决重选` `danger`), `TECH_DECISION_JSON_SCHEMA`,
  `TECH_DECISION_MINIMAL_EXAMPLE`, `techDecisionTemplate`, validation/assert/
  compile helpers (`validateTechDecisionInput`, `compileTechDecisionInput`,
  `getTechDecisionSchema`; assert helper may be named
  `assertValidTechDecisionInput`).
- Required evidence: `request_id` (same pattern), `source_bot`/`source_agent`
  (1–64), `decision` object with required `id` (1–128,
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300), optional
  `revision` (1–128 same safe pattern) and `url` (safe http(s) ≤2000);
  `problem_statement` (1–4000 multiline); `alternatives` dense array 2–8
  objects with exact keys `name` (1–120 trimmed, unique case-sensitive),
  required non-empty `pros`/`cons` (dense arrays 1–10 items each 1–500), and
  optional `summary` (1–1000), `cost` (1–500), `risk` (1–500);
  `recommended_option` (1–120, must exactly match a trimmed alternative name;
  mismatch is a self-healing missing entry on `recommended_option`);
  `recommendation_rationale` (1–4000 multiline); `reversibility` (1–2000
  multiline).
- Optional: `constraints`/`risks` (dense arrays ≤20 items each 1–1000),
  `evidence_markdown` (1–20000), `images`, `tables` (protocol), `options`
  (2–4 protocol options), `goal_id`, `item_id`, `urgency`, `expires_at`,
  `allow_input` (default `false`). Unknown/nested unknown keys, sparse arrays,
  duplicate alternative names, wrong types, over-limit/control-invalid items
  produce structured errors; optional failures `INVALID_TEMPLATE_INPUT`.
- Mapping: `kind:"approval"`; `subject_id = tech-decision:<decision.id>`;
  `subject_revision` included only when `decision.revision` provided;
  `summary = problem_statement`; `title = truncateText("<decision.id>: <title>", 200)`;
  passes `validateDecisionRequest`.
- Blocks deterministic order: summary (with optional revision/url);
  `推荐方案` success callout (`**<recommended_option>**` + rationale);
  `方案对比` table with columns `option` (`方案`), conditional `summary`
  (`概述`) when any alternative has summary, `pros` (`优点`) bullet lines,
  `cons` (`缺点`) bullet lines, conditional `risk_cost` (`风险 / 成本`) when
  any alternative has risk/cost; `可逆性与约束` info callout with reversibility
  and optional `约束：` bullets; conditional `风险提示` warning callout;
  conditional `查看完整证据` collapsible; image blocks; protocol tables; final
  `actions` block. All blocks pass `validateBlocks`/`renderBlocksToElements`;
  table overflow/over-limit output fails closed with structured error (no raw
  `BlocksValidationError` escape/truncation). Card schema/config/header title
  `[Tech Decision · <source_bot>] <title>` ≤200 and
  `headerTemplateFor(request)`.
- Schema/metadata: draft 2020-12 schema mirrors rules with nested constraints
  (`alternatives.items`, `pros`/`cons` min/max), `additionalProperties:false`,
  required list, `anyOf` source_bot/source_agent; `getSchema()` deep-clones;
  `minimal_example` compiles `ok:true`; deterministic/non-mutating.

### REQ-STL-003 — Built-in registry exposure & ordering (Slice 1)

- `src/templates/index.mjs` registers all three built-ins and exports frozen
  `BUILTIN_TEMPLATE_NAMES = ["contract-change", "pr-review", "tech-decision"]`.
- `listTemplates()` returns sorted names including the three built-ins and any
  programmatic custom registrations; `getTemplate(name)` returns cloned/frozen
  template; `compileTemplate(name, input)` dispatches to the registered
  template (custom context/options additive allowed).
- `pr-review` module behavior, schema, reference JSON, blocks, and defaults
  are unchanged.
- Duplicate `registerTemplate(name, ...)` continues to throw
  `TemplateRegistryError` with existing message/name/instance behavior and
  adds `.code = "TEMPLATE_NAME_CONFLICT"` (additive). Invalid definitions keep
  existing rejection behavior.

### REQ-STL-004 — Built-in CLI discovery, schema & template modes (Slice 1)

- Add `--list-templates` boolean discovery mode to `src/decision-send.mjs`:
  standalone only (mutually exclusive with `--request`, `--template`,
  `--schema`, `--blocks-schema`, `--invalidate`, `--cancel`, `--apply`,
  `--fail`, `--status`), prints 2-space pretty JSON
  `{ok:true, templates:[{name,version,description,source}]}` sorted by name,
  exit `0`, loads no credentials/config/network.
- `--template <name> --schema` works for `pr-review`, `contract-change`, and
  `tech-decision`, printing pretty JSON equal to `getSchema()`, exit `0`.
- `--template <name> --request <json>` compile/dry-run/send supports both new
  templates; `--dry-run --json` includes `ok:true,dry_run:true,template,
  blocks,card` and existing fields; missing/invalid evidence uses existing
  failure JSON + exit `2`; live send uses existing transport/store behavior.
- Unknown template modes keep `UNKNOWN_TEMPLATE` envelope with sorted
  `available_templates` (updated to include the two new built-ins); existing
  usage errors/flags/lifecycle/receipt/`--blocks-schema` behavior unchanged.
- Help text documents `--list-templates` and both built-in templates without
  breaking existing help tests.

### REQ-STL-005 — Built-in MCP surface (Slice 1)

- Existing 9 MCP tool names remain exactly:
  `list_decision_templates`, `get_decision_template_schema`,
  `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
  `cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`,
  `get_decision_status`; input schemas for all tools remain unchanged.
- `list_decision_templates` returns sorted entries
  `{name, version, description, source}` where `source` is
  `builtin` | `custom` (and later `external` for Slice 2 loaded externals);
  existing `pr-review` entry fields remain present.
- `get_decision_template_schema` and `send_decision_card` template resolution
  work for all three built-ins; unknown template errors keep shape and list
  sorted available template names; missing-evidence/send behavior unchanged.

### REQ-STL-006 — Skill drift locks & progressive disclosure (Slice 1)

- Add generated reference files
  `skills/agent-lark-ui/references/contract-change.json` and
  `tech-decision.json` equal to
  `JSON.stringify(getSchema(), null, 2) + "\n"`, drift-tested against runtime
  `getSchema()` alongside existing `pr-review.json` and `blocks-schema.json`.
- `skills/agent-lark-ui/SKILL.md` remains 35–50 lines and includes concise
  routes/rows for `contract-change` and `tech-decision`, references paths,
  `--template contract-change --schema`, `--template tech-decision --schema`,
  `--list-templates`, and existing release-critical tokens (`references/
  pr-review.json`, `blocks-schema.json`, `--template pr-review --schema`,
  `--blocks-schema`, `agent_hitl_v1`, `MISSING_REQUIRED_EVIDENCE`, `allow_input`,
  `false`). Slice 2 adds external loader tokens without exceeding 50 lines.

### REQ-STL-007 — Examples, documentation & changelog sync (Slice 1 + Slice 2)

- Add `examples/contract-change-request.json` and
  `examples/tech-decision-request.json`; each parses and compiles `ok:true`
  via its template (verified by tests).
- Update `README.md` to document built-in scene templates, discovery
  (`--list-templates`/`--template <name> --schema`), defaults
  (`allow_input:false`), self-healing evidence errors, and (Slice 2) external
  loader flags/env/format/security/collision behavior/examples.
- Update `docs/protocol.md` for scene template compilation into
  `DecisionRequest`/blocks/Card `2.0` and external template boundaries (no raw
  card bypass) without breaking existing headings/contracts.
- Update `CHANGELOG.md` for both slices per repo convention. Do not change
  dependency declarations, versions, or `package.json` `files`.

### REQ-STL-008 — External declarative template format v1 (Slice 2)

External templates are pure declarative JSON (no scripts/code/functions),
versioned by `template_schema_version:"1.0"`, one definition object per file:

- Top-level keys: `template_schema_version` (must equal `"1.0"`, else detail
  `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`), `template` (matches
  `^[a-z0-9][a-z0-9-]{0,63}$`), `version`
  (`^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$`), `description` (1–200 single-line),
  optional `kind` in `approval|single_choice|action_trigger` (default
  `approval`), `title_template` (template string; compiled non-blank
  single-line ≤200), `summary_template` (template string; compiled non-blank
  ≤4000 multiline), `fields` (dense array 1–32), optional `options` (dense
  array 2–4 static protocol options, no placeholders/payload), optional
  `subject` object with optional `id_template`/`revision_template` (no other
  keys), `blocks` (dense array 1–32), required `minimal_example` object.
- Unknown top-level/field/block/option/subject keys rejected; strict JSON
  parser already rejects `__proto__`/`constructor`/`prototype`; direct
  validator paths reject them too.
- Field definitions: allowed keys `name` (`^[a-z][a-z0-9_]{0,39}$`, unique,
  not reserved common input names `request_id`, `source_bot`, `source_agent`,
  `goal_id`, `item_id`, `urgency`, `expires_at`, `allow_input`), `type`
  (`string|string_list`), optional `required` boolean default false,
  `max_length` (string default 2000 range 1–20000; string_list per-item default
  200 range 1–2000), `single_line` boolean default false (allowed only for
  `string`; reject for `string_list`), optional `description` (0–200),
  `hint` (0–300).
- Input fields for external templates are flat: implicit common inputs
  (`request_id`, `source_bot`, `source_agent` alias, `goal_id`, `item_id`,
  `urgency`, `expires_at`, `allow_input` default false) plus declared fields.
  Declared fields are `string` or dense `string_list` only; no nested input
  objects, `images`, `tables`, or dynamic `options`. Unknown input keys fail
  `INVALID_TEMPLATE_INPUT` (aggregated without echoing the unknown key).
- Placeholder grammar: `{{field_name}}` only (no spaces, no expressions);
  field name must be declared; stray/malformed `{{`/`}}` →
  `INVALID_PLACEHOLDER_SYNTAX`; undeclared → `UNKNOWN_PLACEHOLDER`;
  placeholders allowed only in template-string leaf fields
  (`title_template`, `summary_template`, `subject.*_template`, summary
  `markdown`, callout `title`/`markdown`, collapsible `title`/`markdown`,
  image `alt`); any placeholder elsewhere → `PLACEHOLDER_NOT_ALLOWED`.
  Single braces outside delimiters are literal.
- Declarative block types: `summary` (required template-string `markdown`);
  `callout` (optional static `tone` in `info|warning|danger|success` default
  `info`, optional template-string `title` single-line ≤200, required
  `markdown`); `collapsible` (template-string `title` ≤200, static optional
  `expanded` boolean default false, template-string `markdown`; nested blocks
  forbidden); `divider` (no fields); `image` (static literal `img_key`
  matching `^img_[A-Za-z0-9._-]{1,252}$` without `..`, optional template-string
  `alt` ≤200). `actions` forbidden (`FORBIDDEN_BLOCK_TYPE`); `table`/unknown
  types rejected for v1. All blocks support optional `when_field` naming a
  declared field (no placeholders/unknown → `INVALID_WHEN_FIELD`); compiler
  omits a block when its `when_field` value is absent, blank, or empty list.
- `options` static validation uses existing protocol option rules (2–4 unique
  ids/labels/styles, optional description/button_label, no placeholders, no
  `payload`); omitted options use protocol/default template approval options.
- `minimal_example` must be a plain JSON object, scrubbed/normalized and
  compile-checked `ok:true` at template build; failure rejects the file
  (`INVALID_EXAMPLE` detail); returned example is the sanitized copy.

### REQ-STL-009 — Strict JSON parser & UTF-8 boundary (Slice 2)

- Zero-dependency `src/templates/strict-json.mjs` exporting
  `parseStrictJson(text, { maxDepth = 32 } = {})`; returns
  `{ok:true, value}` or `{ok:false, code, field, why}` without throwing for
  malformed input; parser-internal codes `INVALID_JSON`, `DUPLICATE_KEY`,
  `FORBIDDEN_KEY`, `MAX_DEPTH`, `INVALID_UNICODE`.
- Rejects: malformed syntax, empty/whitespace-only, trailing data, comments,
  trailing commas, single quotes, unquoted keys, leading zeros, `+` numbers,
  `NaN`/`Infinity`, non-finite overflow, invalid escapes, unescaped controls,
  `\x`/short `\u`; duplicate keys at any object level (`DUPLICATE_KEY`);
  forbidden object keys `__proto__`, `constructor`, `prototype` at any level
  (`FORBIDDEN_KEY`); depth > `maxDepth` (`MAX_DEPTH`, bounded recursion);
  unpaired/high-low invalid UTF-16 surrogates in escapes or raw input
  (`INVALID_UNICODE`). Valid surrogate pairs decode correctly.
- Output uses only JSON primitives, dense arrays, and null-prototype objects
  (`Object.getPrototypeOf(obj) === null`); never invokes getters/proxies/
  revivers; `Object.prototype` remains untouched after adversarial payloads.
- Error `field` paths use safe-charset segments only or omit unsafe/secret-like
  key text; diagnostics never echo arbitrary key names/values.
- Loader file read decodes bytes with fatal UTF-8 (`TextDecoder('utf-8',
  {fatal:true})`): invalid UTF-8 and leading UTF-8 BOM are `INVALID_JSON`.
  Loader wraps parser failures as loader code `INVALID_JSON` (or
  `FORBIDDEN_KEY` for forbidden-key) with sanitized `field` and parser code in
  `detail_code`.

### REQ-STL-010 — Safe external filesystem loader (Slice 2)

- `src/templates/external-loader.mjs` exports `loadExternalTemplates` and
  locked limits/env/constants: `AGENT_LARK_TEMPLATES_ENV =
  "AGENT_LARK_TEMPLATES_DIR"`, `MAX_TEMPLATE_FILE_BYTES = 262144`,
  `MAX_TEMPLATE_JSON_DEPTH = 32`, `MAX_TEMPLATE_DIR_ENTRIES = 1024`,
  `MAX_TEMPLATE_FILES = 64`, `MAX_EXTERNAL_FIELDS = 32`,
  `MAX_EXTERNAL_BLOCKS = 32`, filename regex
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$`, max diagnostic basename 80.
- Explicit file loading: non-empty string without NUL/C0 controls; resolve
  path; final component must not be symlink (`lstat`); open with
  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` where available; `fstat` must report
  regular file; reject size > cap (`TEMPLATE_FILE_TOO_LARGE`); bounded
  accumulated read (≤ cap + 1 bytes; growth beyond cap rejected); close fd in
  `finally`; one definition object per file.
- Directory loading: non-empty string without NUL/C0; reject final-component
  symlink; canonical root `realpathSync(resolve(dir))` must be directory;
  stream/bounded iterate direct entries only (no recursion), stop after
  `MAX_TEMPLATE_DIR_ENTRIES` entries (`TEMPLATE_DIR_TOO_MANY_ENTRIES`); no
  delimiter splitting; entries whose basename does not match `.json` pattern
  ignored (including dotfiles/dirs/non-json); matching-name symlink or
  non-regular file (directory/FIFO/socket/device) fails closed
  (`TEMPLATE_PATH_UNSAFE`); each candidate must `lstat` regular non-symlink and
  canonical `realpathSync(entry)` must equal canonical root + separator +
  basename (no `..`/escape); candidate count > 64 →
  `TEMPLATE_DIR_TOO_MANY_FILES`; zero matching → `TEMPLATE_DIR_EMPTY`;
  deterministic sorted basename order (code-unit lexicographic).
- Source resolution & precedence: explicit file and/or dir options/flags
  override env entirely; when both explicit sources given, process file first
  then directory sorted entries; otherwise env `AGENT_LARK_TEMPLATES_DIR`
  (undefined or empty string = no sources; non-empty string = one dir; NUL/C0 →
  `TEMPLATE_PATH_UNSAFE` source `env`). Non-string explicit option values →
  structured `TEMPLATE_PATH_UNSAFE`. No absolute paths, env values, file
  contents, or raw keys in results/errors; only sanitized `basename` (basename
  only, safe charset/truncated ≤80/scrubbed) and `source` kind.
- Atomic all-or-nothing: process sources/candidates deterministically in order,
  fail fast on first fatal error (a failing definition returns that file's
  declaration error entries together); any error returns
  `{ok:false, code:<first error category>, errors:[...]}` and zero templates.
  Success returns `{ok:true, templates:[frozen templates sorted by name],
  sources:{file_count,dir_count}}`; no global registry/definition/secret
  mutation; loader itself does not register templates globally.
- OS errors map to `TEMPLATE_PATH_UNSAFE`/`TEMPLATE_IO_ERROR`/
  `TEMPLATE_FILE_TOO_LARGE` etc. without raw paths or throws; expected
  malformed inputs return structured errors.

### REQ-STL-011 — Safe external interpolation & compile pipeline (Slice 2)

- Template strings are tokenized at declaration time into literal/field tokens;
  compilation joins pieces in a single pass (no `String.prototype.replace`
  with untrusted replacement strings, no second-pass scanning). Input values
  are never re-scanned for placeholders; values containing `{{...}}`, `$&`,
  `$'`, `$1`, backslashes remain literal.
- Substitution rules: absent/empty optional `string` → `""`; absent/empty
  optional `string_list` → `""`; present `string_list` renders items as
  `- item` lines joined `\n`; `when_field` omits block when field absent, blank
  after trim, or empty list; present values used trimmed/normalized; compiled
  titles/leaf strings are trimmed and validated; compiled markdown allows
  multiline CRLF/CR→LF then disallowed-control rejection; compiled single-line
  outputs reject all C0/C1; output bounds: title ≤200, summary ≤4000, subject
  id/revision ≤200, markdown leaf ≤20000, callout/collapsible title ≤200,
  image alt ≤200; output blank/over-limit/control violation returns structured
  `INVALID_TEMPLATE_INPUT` with field path (e.g. `title_template`,
  `summary_template`, `subject.id_template`, `blocks[i].markdown`) and never
  truncates.
- Compiled external templates only produce allowlisted `DecisionRequest`
  fields (`request_id`, `source_bot`, `kind`, `title`, `summary`, optional
  `subject_id`/`subject_revision`, static/default `options`, optional
  `goal_id`/`item_id`/`urgency`/`expires_at`, `allow_input` default `false`)
  and allowlisted block objects (`summary`, `callout`, `collapsible`,
  `divider`, `image`, plus compiler-appended final `actions`). No raw block,
  raw Card JSON, HTML, script, arbitrary option payload, or nested block passes
  through. Static `img_key` validated against the safe image-key rule; no
  external `table`/`actions` declaration support in v1.
- Compile pipeline order: input plain-object/own-property checks + reject
  forbidden/unknown keys → scratch secrets → scrub input values → normalize/
  validate controls/lengths/required fields → build rendered strings with
  single-pass join + scrub rendered outputs → validate outputs →
  `validateDecisionRequest` → build canonical blocks → `validateBlocks` →
  `renderBlocksToElements` → Card `2.0` assembly (`schema`, config, header
  title `[<template> · <source_bot>] <title>` ≤200,
  `headerTemplateFor(request)`, rendered body elements). Result includes
  `ok:true, template, schema_version:"1.0", source:"external", request,
  blocks, elements, card`; `validate(input, context)` returns success metadata
  without building blocks/card; no input/definition mutation; deterministic.
- Generated `getSchema()` returns deep copy of draft 2020-12 schema (strict
  object, common + declared properties/limits/descriptions, required list,
  `anyOf` source_bot/source_agent) and scrubbed `minimal_example` deep copy;
  mutating returned values does not alter the template.

### REQ-STL-012 — External input validation, self-healing & error envelopes (Slice 2)

- External compile/validate failures match built-in envelopes:
  `{ok:false, code:"MISSING_REQUIRED_EVIDENCE"|"INVALID_TEMPLATE_INPUT"|
  "TEMPLATE_COMPILE_ERROR", template, missing:[{field,why,hint}],
  errors:[{field,code,why,hint}]}` (arrays present as applicable).
- Required field missing/null → missing entry `is required`; non-string type →
  missing `must be a string`; blank after trim → missing `must not be blank`;
  scrubbed/trimmed length over limit → missing `must be at most N characters`;
  required `string_list` absent/null → `is required`, non-array → `must be an
  array of strings`, empty → `must contain at least one item`, over item limit
  → `must contain at most N items`. Hints use declaration `hint` when provided
  (scrubbed/single-line ≤300) or generic self-healing hint naming the field.
  Optional malformed values → `errors[]` (`INVALID_TYPE`, `INVALID_LENGTH`,
  `INVALID_CONTENT`, `SPARSE_ARRAY`); optional absent/null/empty list treated
  as absent; required/optional sparse arrays and item type/blank/control/length
  failures structured. Missing takes precedence envelope-wise; errors carried
  with missing when both exist; otherwise errors produce
  `INVALID_TEMPLATE_INPUT`.
- Unknown top-level input keys → aggregated error `{field:"$",
  code:"UNKNOWN_FIELD", ...}` without echoing unknown key names/values; common
  implicit input fields use the same protocol rules as built-ins; alias
  `source_agent` → `source_bot`; `allow_input` defaults `false`. Nested objects
  supplied for declared fields fail type validation (flat inputs only).
- Protocol validation errors from assembled candidate map to missing/errors
  envelopes with safe field names and generic hints; no raw protocol
  internal messages/paths leak. `TEMPLATE_COMPILE_ERROR` reserved for
  unexpected internal failures after structured validation; never throws raw
  `BlocksValidationError`/OS/JSON errors to callers.

### REQ-STL-013 — External blocks/card safety & bounds (Slice 2)

- External compiled blocks count (declared emitted blocks + actions) bounded by
  `MAX_BLOCKS = 64`; declared count 1–32; every block validated via
  `validateBlocks` and rendered via `renderBlocksToElements`; renderer output
  is the only source of card elements. `actions` is compiler-owned and always
  last with the normalized request from `validateDecisionRequest`.
- Table/protocol images are not externally declarable in v1; external compile
  tests assert no extra/unknown block properties/raw card/HTML reach output;
  image `img_key` static safe pattern; callout tones allowlisted; collapsible
  nested blocks never constructed; block output bounds enforced before
  validation; invalid output returns structured `INVALID_TEMPLATE_INPUT`
  (no partial/card output, no truncation). `generate schema` includes only
  declared input fields/common inputs, never internal `actions`/raw block keys.

### REQ-STL-014 — CLI external template flags, env & mode guards (Slice 2)

- Add CLI flags `--template-file <path>` and `--templates-dir <dir>` (missing
  flag value/usage errors per existing parser conventions), allowed only with
  `--template` compile/send, `--schema`, or `--list-templates`. Combining with
  raw `--request` without template, lifecycle/receipt modes (`--invalidate`,
  `--cancel`, `--apply`, `--fail`, `--status`), `--blocks-schema`, or help is
  a `UsageError` exit `2` with no filesystem reads.
- Source resolution: explicit flags override env completely (env
  `AGENT_LARK_TEMPLATES_DIR` ignored when either flag present); both explicit
  flags combine file then sorted dir entries; env used only in template modes
  when neither explicit flag supplied; env empty ignored; env invalid value
  fails as loader error. Non-template modes (`--request` raw, `--status`,
  lifecycle/receipt, `--blocks-schema`, help) never read env/files.
- CLI template modes build a per-invocation catalog from built-ins + loaded
  externals; `--list-templates` descriptors include external entries
  `{name,version,description,source:"external"}` sorted with built-ins; schema/
  compile/unknown-template resolution uses that catalog; global registry stays
  unmutated.

### REQ-STL-015 — CLI external output, exit codes & diagnostics (Slice 2)

- Loader failure in any template mode (`--list-templates`, `--schema`,
  `--template` compile/send): stdout receives compact JSON of the loader
  failure result (always JSON regardless of `--json`), stderr receives one
  scrubbed single-line diagnostic
  `agent-lark-send: external template load failed (<code>).`, exit `2`; no
  credentials/config/network loaded before failure.
- `--list-templates` success: pretty JSON `{ok:true, templates:[...]}` sorted;
  exit `0`; `--schema` success: pretty JSON schema; exit `0`; external compile
  missing-evidence/invalid-input/unknown-template errors use existing failure
  JSON stdout, scrubbed single-line stderr, exit `2`; live send/dry-run existing
  output/flags preserved; unknown template `available_templates` sorted
  deduplicated catalog names.
- CLI template modes pass active secret values collected from `io.env` (existing
  secret env keys, no config network load) to loader diagnostics and external
  compile contexts; stdout/stderr/JSON never contain active secret values,
  absolute paths, env values, or file contents.

### REQ-STL-016 — MCP external configuration & tool integration (Slice 2)

- `createMcpServer(options)` accepts programmatic `templateFile`/
  `templatesDir` options (and existing server env); if neither explicit option
  given, reads `AGENT_LARK_TEMPLATES_DIR` from `serverOptions.env ??
  process.env` at construction. Explicit options override env entirely;
  empty env no externals. Each server holds an isolated catalog (no global
  registry mutation); multiple servers with different externals do not affect
  each other.
- `list_decision_templates` returns sorted descriptors including external
  `source:"external"` alongside builtins/custom; `get_decision_template_schema`
  works for external templates; `send_decision_card` compiles external
  templates using active secrets from the server env and flows through existing
  result/registration/error envelopes (dry-run previews `blocks`/`card`,
  live send uses normalized request/card); unknown template errors list sorted
  available catalog names; external compile failures pass existing tool error
  envelope/sanitization (`isError`/`ok:false`, missing/errors preserved,
  scrubbed).
- Existing 9 tool names and all input schemas remain unchanged; no new MCP
  tools or per-tool path arguments are added; external sources only from
  startup options/env.

### REQ-STL-017 — MCP fail-closed external startup (Slice 2)

- On configured external loader failure, `createMcpServer` throws exported
  `ExternalTemplateLoadError` with `.name = "ExternalTemplateLoadError"`,
  `.code = "EXTERNAL_TEMPLATE_LOAD_ERROR"`, `.cause_code` equal to loader
  category code, `.errors` scrubbed structured loader error entries,
  `.message` single-line scrubbed `external template load failed
  (<cause_code>)`; no absolute path/env/content/raw secret in thrown error;
  server object is not created and no partial catalog is exposed.
- `runMcpStdio` catches construction errors, writes one scrubbed single-line
  diagnostic to stderr only (zero stdout JSON-RPC bytes), and returns `1`;
  `bin/agent-lark-mcp.mjs` exits with that non-zero code. Success path and
  existing stdio protocol behavior remain unchanged.
- Startup diagnostics are scrubbed with server env secrets/configured redaction;
  expected loader errors are never thrown raw.

### REQ-STL-018 — Collision policy, catalog isolation & precedence (Slice 2)

- External template names never shadow built-ins or registered custom templates:
  loader/catalog collision (name in `BUILTIN_TEMPLATE_NAMES`, names already in
  base registry, or duplicate names within one load/external array) fails
  closed with code `TEMPLATE_NAME_CONFLICT`, structured error(s), zero
  templates returned; no precedence fallback.
- `createTemplateCatalog({external})` returns a frozen per-invocation/per-server
  overlay containing snapshotted base templates + externals with
  `listTemplates()`, `getTemplate(name)`, `listTemplateDescriptors()`
  `{name,version,description,source}` (`builtin|custom|external`),
  `compileTemplate(name,input,context)`. Direct misuse duplicate/collision
  throws `TemplateRegistryError` with `.code = "TEMPLATE_NAME_CONFLICT"` and
  structured `.errors` additive; global registry `getTemplate`/`listTemplates`
  never includes externals; collisions are never resolved by shadowing.
- Loader detects collisions against current base registry and reserved
  built-ins and intra-load duplicates deterministically in source order before
  returning any templates; built-ins remain always reachable and identical.

### REQ-STL-019 — Secret scrubbing across all external/built-in surfaces (Slice 2 + built-in compile context)

- Active secrets come from existing collectors: CLI `io.env` secret env keys
  (without loading creds/network), MCP `serverOptions.env` active secrets
  (existing `collectSecrets`/`activeSecrets` path), and API `context.secrets`
  array for external `compile/validate`; secrets list is never mutated.
- Input string values (and string_list items) are scrubbed with
  `scrubConfiguredSecrets(value, secrets)` then `redactSensitiveText(...)`
  before normalization, control checks, trimming, length checks, and storage;
  compiled rendered leaf outputs are scrubbed again with active secrets +
  built-in redaction after single-pass join before output validation.
- Diagnostics (`why`/`hint`/loader errors/CLI stderr/MCP thrown errors/tool
  errors), sanitized `basename`, generated schema descriptions/hints, and
  `minimal_example` copies are scrubbed with loader/active secrets and builtin
  redaction; never echo raw input values, raw unknown keys, file contents,
  absolute paths, env values, raw OS errors, or secret-like values. Single-line
  diagnostic text bounded ≤300 chars (scrubbed before truncation/boundary-safe).
- Built-in templates also accept optional existing compile context shape or
  remain compatible with `template.compile(input, context)` invocation (extra
  arg ignored if not needed) without changing `pr-review` outputs when no
  secrets context is passed.

### REQ-STL-020 — C0/C1 control-character normalization & rejection (Slice 2)

- Multiline text inputs/outputs: normalize CRLF (`\r\n`) and lone CR (`\r`) to
  LF (`\n`) first; then reject characters matching
  `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` with structured
  errors (no silent stripping). For external templates, fields with
  `single_line:false` default multiline semantics; `string_list` items are
  single-line; declared `single_line:true` strings are single-line; top-level
  `title_template` output, `subject` outputs, callout/collapsible titles, image
  alts, and all summary/name/description static single-line values reject all
  C0/C1 controls `[\u0000-\u001f\u007f-\u009f]` including CR/LF/tab where
  single-line rule applies; markdown leaf outputs allow tab/LF only after
  normalization and reject other C0/C1. Built-in templates follow existing
  `pr-review` multiline/single-line convention and reject disallowed controls
  with structured errors; malformed/forbidden controls never bypass protocol
  validation or reach cards.
- Loader diagnostic strings are normalized to single-line (control characters
  never emitted) and scrubbed; path values reject NUL/C0 (`TEMPLATE_PATH_UNSAFE`);
  no raw arbitrary control characters in error fields; tests cover C0/C1
  boundaries (U+0000, U+0009, U+000A, U+000D, U+001F, U+007F, U+0085, U+009F)
  across input/output/protocol/card paths.

### REQ-STL-021 — Structured fail-closed error/security invariants (both slices)

- Public result shapes/codes are stable and machine-readable:
  - Definition validation: `{ok:false, code:"INVALID_EXTERNAL_TEMPLATE",
    template:string|null, errors:[{field, code, why, hint}]}`; detail codes:
    `UNKNOWN_FIELD`, `MISSING_FIELD`, `INVALID_TYPE`, `INVALID_LENGTH`,
    `INVALID_CONTENT`, `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`,
    `DUPLICATE_FIELD`, `RESERVED_FIELD_NAME`, `INVALID_PLACEHOLDER_SYNTAX`,
    `UNKNOWN_PLACEHOLDER`, `PLACEHOLDER_NOT_ALLOWED`, `INVALID_WHEN_FIELD`,
    `UNKNOWN_BLOCK_TYPE`, `FORBIDDEN_BLOCK_TYPE`, `INVALID_OPTION`,
    `INVALID_EXAMPLE`, `FORBIDDEN_KEY`.
  - Parser: `{ok:false,code,field,why}` internal codes per REQ-STL-009.
  - Loader failure: `{ok:false, code, errors:[{code, source:"file"|"dir"|"env",
    basename?:string|null, field?, detail_code?, why, hint}]}`; top-level
    `code = errors[0].code`; locked loader codes: `TEMPLATE_PATH_UNSAFE`,
    `TEMPLATE_IO_ERROR`, `TEMPLATE_FILE_TOO_LARGE`,
    `TEMPLATE_DIR_TOO_MANY_ENTRIES`, `TEMPLATE_DIR_TOO_MANY_FILES`,
    `TEMPLATE_DIR_EMPTY`, `INVALID_JSON`, `FORBIDDEN_KEY`,
    `INVALID_EXTERNAL_TEMPLATE`, `TEMPLATE_NAME_CONFLICT`. Definition errors
    wrap each declaration error entry with loader `.code =
    "INVALID_EXTERNAL_TEMPLATE"`, safe `field`, `.detail_code = <declaration
    entry code>`; parser failures wrap with loader `.code =
    "INVALID_JSON"|"FORBIDDEN_KEY"` and `.detail_code = <parser code>`.
  - External compile failure envelopes per REQ-STL-012; `ok:true` includes
    `template, schema_version, source:"external", request, blocks, elements,
    card` (validate ok omits request/blocks/elements/card).
  - Catalog direct misuse collision: `TemplateRegistryError` with
    `.code="TEMPLATE_NAME_CONFLICT"` and structured `.errors`.
  - Expected invalid inputs never throw raw exceptions; `TEMPLATE_COMPILE_ERROR`
    only for unexpected internal failure and is structured/scrubbed.
- Security invariants (must be covered by tests/source audit): no
  eval/`new Function`/dynamic import/`require`/`vm`/child process/user RegExp
  in `strict-json.mjs`, `external-template.mjs`, `external-loader.mjs` or
  template compile path; no prototype pollution; no path traversal/symlink/
  special-file escape; no raw card/blocks/HTML injection; no secret/raw
  path/content leak; bounded resources (file bytes/depth/entries/files/fields/
  blocks/leafs/outputs); linear scans; malformed/fuzz inputs return structured
  errors without hang/crash; deterministic repeated behavior. No raw untrusted
  input keys are echoed in diagnostics.

### REQ-STL-022 — Backward compatibility, packaging & Phase 0 discipline

- `pr-review` compile results, blocks, cards, schema, reference JSON, defaults,
  and existing tests remain unchanged except intentional built-in/available
  template list expectation updates (`pr-review` + two new built-ins) and
  additive `source` descriptor field / `.code` duplicate error.
- `agent_hitl_v1`/legacy protocol, store, receipt, lifecycle, raw `--request`,
  `--blocks-schema`, existing CLI flags/exit behavior, and all existing MCP
  tool names/input schemas remain backward compatible; no store/data migration.
- No new runtime/dev dependencies; no `package.json` version bump or `files`
  change; `npm pack --dry-run --json` contains 0 `specs/` entries. Node built-ins
  only. `loopx-flow` registry file `~/.loopx/registry.global.json` untouched
  (SHA-256 unchanged through Phase 0 PR).
- Phase 0 PR (this PR) adds only the six capsule files and remains DRAFT with
  human Gate 1 approval required before any Slice 1/Slice 2 implementation,
  LoopX registry write, merge, or release. `PENDING-GATE1-REGISTRATION` remains
  until approved.

## 3. Acceptance Criteria (AC 矩阵 / Feature-level AC)

| AC ID | Criterion | Requirements | Tasks |
|---|---|---|---|
| AC-01 | `contract-change` required evidence, aliases, self-healing `missing[]`, defaults/options, protocol mapping, subject binding, schema/minimal example, validation errors, non-mutation/determinism pass tests | REQ-STL-001 | S1-T1 |
| AC-02 | `contract-change` optional fields/bounds/controls/chunking, block order/content, card assembly, overflow fail-closed, assert/validate helpers pass tests | REQ-STL-001, REQ-STL-021 | S1-T1 |
| AC-03 | `tech-decision` required/alternatives validation, duplicate/mismatch self-healing, defaults/options, protocol mapping, subject conditional revision, schema/minimal example pass tests | REQ-STL-002 | S1-T2 |
| AC-04 | `tech-decision` comparison table/callouts/blocks/card/header/chunking, table overflow fail-closed, controls/non-mutation/determinism pass tests | REQ-STL-002, REQ-STL-021 | S1-T2 |
| AC-05 | Built-in registry exposes frozen `BUILTIN_TEMPLATE_NAMES` sorted list, template retrieval/compile; duplicate protection `TEMPLATE_NAME_CONFLICT` additive; base catalog helpers work | REQ-STL-003, REQ-STL-018 | S1-T3, S2-T4 |
| AC-06 | CLI `--list-templates` pretty JSON sorted descriptors (builtins), no creds/network; `--schema` for all 3 builtins; compile/send/dry-run works; unknown available list sorted; usage/mode errors exit 2; existing modes unchanged | REQ-STL-004, REQ-STL-022 | S1-T3 |
| AC-07 | MCP 9 tool names/input schemas unchanged; descriptors include `source` builtin/custom; built-in schema/compile work; unknown template available list updated; error shapes preserved | REQ-STL-005, REQ-STL-022 | S1-T3 |
| AC-08 | Skill references for both new templates deep-equal runtime schema with newline; `pr-review`/blocks references unchanged; SKILL 35–50 lines with required tokens; examples parse+compile; existing drift tests updated/pass | REQ-STL-006, REQ-STL-007 | S1-T4, S2-T7 |
| AC-09 | Strict JSON parser rejects invalid syntax/trailing/comments/duplicates/depth/forbidden keys/unpaired surrogates, returns null-proto output, no prototype pollution, safe paths, no throws/code exec; loader fatal UTF-8/BOM and parser failure mapping verified | REQ-STL-009 | S2-T1, S2-T3 |
| AC-10 | Declarative v1 validator accepts valid definition and rejects unsupported version/unknown/missing/bad field/option/when/block/placeholder/example/forbidden keys with exact detail codes; options/example scrub/compile behavior verified | REQ-STL-008, REQ-STL-018, REQ-STL-021 | S2-T2, S2-T4 |
| AC-11 | Loader explicit file + sorted dir basic loads, counts/order/sources, empty dir, both combined, minimal-example compile gate, valid templates frozen/sorted, no global mutation | REQ-STL-010 | S2-T3 |
| AC-12 | Loader filesystem safety/limits: symlink final/entries/root, non-regular/FIFO/dir, size cap exact boundary+1, dir entries/files caps, traversal/realpath containment, path control chars, atomic fail-fast zero templates, diagnostics sanitized/no paths/secrets | REQ-STL-010, REQ-STL-021 | S2-T3 |
| AC-13 | External compilation single-pass interpolation (no re-expansion, `$&` literals), string_list/when_field/optional/divider/image/static options/subject behavior, static structural rules, no actions/table/nesting/raw blocks | REQ-STL-008, REQ-STL-011, REQ-STL-013 | S2-T2 |
| AC-14 | External compile emits normalized DecisionRequest/blocks/elements/Card 2.0 passing existing validators; schema/example deep copies/scrub; input/output self-healing error envelopes; protocol/output bound errors structured; malformed input no throws | REQ-STL-011, REQ-STL-012, REQ-STL-021 | S2-T2 |
| AC-15 | Secret scrubbing across compile input/rendered leaves/errors/schema/example/loader diagnostics/CLI stdout/stderr/MCP startup+tools with active CLI/MCP/API secrets and format variants; secret never leaks or alters validation invisibly | REQ-STL-019 | S2-T2, S2-T3, S2-T5, S2-T6, S2-T7 |
| AC-16 | C0/C1 matrix for multiline CRLF/CR→LF, disallowed rejection, single-line/list/title/subject/markdown leaf rules, structured errors no silent stripping, no protocol/card bypass | REQ-STL-020 | S2-T2, S2-T3, S2-T5, S2-T6, S2-T7 |
| AC-17 | CLI external flags/env/precedence/combined order/mode guards/env ignored non-template/no fs reads on forbidden flags; external descriptors in list/schema/compile dry-run/send; per-invocation catalog isolation | REQ-STL-014, REQ-STL-018 | S2-T5 |
| AC-18 | CLI loader failure compact JSON stdout + scrubbed stderr line + exit 2; list/schema success pretty JSON exit 0; compile errors existing envelopes; unknown available includes external; no creds/network on failure | REQ-STL-015, REQ-STL-018, REQ-STL-021 | S2-T5 |
| AC-19 | MCP programmatic/env external config + precedence, isolated per-server catalog, descriptors/schema/compile/dry-run/live send external with active secrets and existing envelopes, 9 tools/input schemas unchanged | REQ-STL-016, REQ-STL-018, REQ-STL-022 | S2-T6 |
| AC-20 | MCP failure throws `ExternalTemplateLoadError` exact fields/scrubbed, no server/partial catalog; `runMcpStdio` stderr only/exit 1 no stdout; no per-tool path args/new tools | REQ-STL-017, REQ-STL-019, REQ-STL-021 | S2-T6 |
| AC-21 | Collision policy: external vs builtin/registered/duplicate-in-load/all-or-nothing `TEMPLATE_NAME_CONFLICT` zero templates; catalog direct misuse throws structured; snapshots/isolation; built-ins never shadowed | REQ-STL-018, REQ-STL-003 | S2-T4 |
| AC-22 | Backward compatibility: `pr-review` behavior/schema/reference unchanged, raw/lifecycle/receipt/store/protocol unchanged, no dependency/version changes, package pack 0 `specs/`, only documented intentional list/descriptor/error-code updates; full existing suite passes | REQ-STL-022 | S1-T1..S1-T5, S2-T8 |
| AC-23 | Security source audit and adversarial payload tests: no eval/Function/import/require/vm/child_process/user RegExp; prototype pollution payloads clean; no raw cards/HTML/unknown block keys; bounded linear handling; no file/pipe hangs | REQ-STL-021, REQ-STL-013 | S2-T1..S2-T7 |
| AC-24 | Error model exactness across definition/parser/loader/compile/CLI/MCP (`missing`/`errors` shapes, detail_code, loader category codes, `ExternalTemplateLoadError`, catalog error, env/usage errors); no raw OS/JSON/Blocks exceptions | REQ-STL-021, REQ-STL-012 | S2-T1..S2-T6, S1-T1, S1-T2 |
| AC-25 | Determinism/idempotence/non-mutation: repeated loads/lists/compiles stable sorted; definitions/inputs/registries/secrets not mutated; schema/example/descriptor deep copies mutation-safe | REQ-STL-021, REQ-STL-011 | S2-T1..S2-T4, S1-T1..S1-T3 |
| AC-26 | Slice 2 docs/Skill sync: README/protocol/CHANGELOG cover external v1 format, flags/env, precedence, limits, security, collision/error codes, examples; SKILL includes external tokens and stays 35–50 lines; references drift pass | REQ-STL-007, REQ-STL-006 | S2-T7 |
| AC-27 | Robustness/fuzz: malformed/over-bound JSON/definitions/inputs/paths return structured errors without crash/hang/leak within caps; placeholder scanner linear; deep nesting bounded; Unicode/surrogate edge cases handled | REQ-STL-021, REQ-STL-009 | S2-T1..S2-T3, S2-T7 |
| AC-28 | Process gates: only Phase 0 capsule in this PR (6 files, zero prod changes, registry hash unchanged); each slice TDD RED→GREEN, full `npm test`, `npm run check:leaks`, pack dry-run, code/security review satisfied; no implementation before Gate 1 approval | REQ-STL-022 | Phase 0 evidence, S1-T5, S2-T8 |

## 4. Scope

### In scope

- Slice 1: `contract-change` and `tech-decision` built-in modules, registry
  exposure, CLI discovery/schema/template modes, MCP descriptors/schema/send
  integration, Skill references + progressive disclosure, examples, README/
  protocol/CHANGELOG updates, tests.
- Slice 2: declarative external template format v1 validation/compilation,
  strict JSON parser, safe filesystem loader, catalog overlay/collision
  isolation, CLI flags/env integration and output/exit mapping, MCP
  construction-time options/env integration and fail-closed startup, secret
  scrubbing, C0/C1 normalization, Skill/docs/CHANGELOG sync, adversarial
  security/robustness tests.
- Phase 0 (this PR): only the six-file feature capsule, DRAFT contract, baseline
  and boundary evidence, and opening a Ready (non-draft) PR for human Gate 1
  review without approving/merging.

### Out of scope (non-goals)

- No changes to `pr-review` template behavior/output/reference; no new
  built-in templates beyond the two specified; no UI/renderer/Card 2.0 changes.
- No change to `agent_hitl_v1`/legacy protocol, store, receipt, CLI
  lifecycle/status flows, or MCP tool count/input schemas (9 tools unchanged).
- No external template JavaScript/TypeScript/DSL evaluation, `eval`/`Function`/
  `import`/`vm`/child process, network fetch, template hot-reload/watching,
  recursive directory traversal, wildcard/glob sources, per-tool MCP path args,
  or remote registry of templates.
- No external template support in v1 for dynamic `options`, `images`/`tables`
  inputs, `table`/`actions`/nested block declarations, field types other than
  `string`/`string_list`, arbitrary `RegExp` patterns, raw Card JSON/HTML/
  scripts, raw block escape hatches, or custom renderers/functions.
- No dependency additions, version bump, publish/release, merge, LoopX registry
  write, or change to `package.json` `files`; no store/data migration.
- No application of the new templates to existing external selection policies
  beyond generic template lookup/schema/compile/send paths.

### Assumptions & constraints

- Human Gate 1 approval precedes any implementation; LoopX goal remains
  `PENDING-GATE1-REGISTRATION` until then.
- Node.js runtime supports built-ins used (`node:fs` flags including
  `O_NOFOLLOW`/`O_NONBLOCK` where platform exposes; fallback to `O_RDONLY` with
  lstat/fstat checks documented), `TextDecoder`, JSON draft 2020-12 schemas,
  ESM modules; repository uses `node --test` via `npm test`.
- Existing `pr-review` helpers/patterns (`truncateText`, validation error
  conventions, blocks/card rendering, scrubbing) are authoritative and will be
  reused without changing `pr-review` behavior.
- External templates are operator-supplied trusted-path configuration, but
  their file contents are untrusted input and validated fail-closed; paths in
  MCP are not model-controlled.
- Filesystem tests run in temporary directories with platform capabilities
  (symlink creation, FIFO tests guarded where unsupported) on macOS/Linux/CI.

## 5. Write Scope Declaration

- **Allowed Write Scope**: `specs/features/scene-templates-and-external-loader/00-context.md`, `specs/features/scene-templates-and-external-loader/01-decisions.md`, `specs/features/scene-templates-and-external-loader/02-design.md`, `specs/features/scene-templates-and-external-loader/03-tasks.md`, `specs/features/scene-templates-and-external-loader/04-contract.md`, `specs/features/scene-templates-and-external-loader/05-evidence.md`, `src/templates/contract-change.mjs`, `src/templates/tech-decision.mjs`, `src/templates/index.mjs`, `src/templates/strict-json.mjs`, `src/templates/external-template.mjs`, `src/templates/external-loader.mjs`, `src/index.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs`, `bin/agent-lark-mcp.mjs`, `skills/agent-lark-ui/SKILL.md`, `skills/agent-lark-ui/references/contract-change.json`, `skills/agent-lark-ui/references/tech-decision.json`, `examples/contract-change-request.json`, `examples/tech-decision-request.json`, `README.md`, `docs/protocol.md`, `CHANGELOG.md`, `test/contract-change-template.test.mjs`, `test/tech-decision-template.test.mjs`, `test/strict-json.test.mjs`, `test/external-template-format.test.mjs`, `test/external-template-compile.test.mjs`, `test/external-loader.test.mjs`, `test/template-registry.test.mjs`, `test/template-catalog.test.mjs`, `test/cli-external-template.test.mjs`, `test/mcp-external-template.test.mjs`, `test/security-external-template.test.mjs`, `test/examples.test.mjs`, `test/cli-template.test.mjs`, `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`

Scope notes (not part of the scope token list): Phase 0 (this PR) must only add
the first six `specs/...` files and must not touch any other path. Slice 1 must
only add/touch the built-in template, registry/CLI/MCP/Skill/examples/docs/test
paths listed; Slice 2 must only add/touch the external loader/strict-json/
external-template/catalog/CLI/MCP/docs/Skill/test paths listed. Files not
listed (including `src/templates/pr-review.mjs`, `src/hitl-*.mjs`,
`package.json`, `package-lock.json`,
`skills/agent-lark-ui/references/pr-review.json`, and
`~/.loopx/registry.global.json`) must remain unchanged in Phase 0; any
implementation-time need to change an unlisted file requires a contract
revision before editing. `bin/agent-lark-mcp.mjs` may change only if exit-code
propagation requires it.

## 6. Interface Contracts

### 6.1 Built-in template objects & compile results

- Each built-in is a frozen object
  `{name, version:"1.0", description, validate(input, context?), compile(input, context?), getSchema()}`.
  `getSchema()` returns deep copy
  `{template, schema_version:"1.0", json_schema, minimal_example}`.
- `validate`/`compile` success: `validate` returns
  `{ok:true, template, schema_version:"1.0", source?}`; `compile` returns
  `{ok:true, template, schema_version:"1.0", request, blocks, elements, card}`
  (`source:"external"` for external templates; built-ins may omit or use
  existing convention).
- Failure: `{ok:false, code:"MISSING_REQUIRED_EVIDENCE"|"INVALID_TEMPLATE_INPUT"|"TEMPLATE_COMPILE_ERROR", template, missing:[{field,why,hint}], errors:[{field,code,why,hint}]}`
  matching `pr-review` envelopes (missing/errors arrays present per existing
  convention).
- Assert helpers throw a `TemplateValidationError`-compatible error carrying
  `.result` on failure and return the validation result on success.
- Card shape:
  `{schema:"2.0", config:{wide_screen_mode:true,update_multi:true}, header:{title:{tag:"plain_text", content:<≤200>}, template:<headerTemplateFor(request)>}, body:{elements:<renderBlocksToElements(blocks)>}}`.

### 6.2 External definition & loader API

- `validateExternalTemplateDefinition(raw, {secrets?}={})` → definition
  validation envelope subject to REQ-STL-008/021 (direct validator returns
  `{ok:false, code:"INVALID_EXTERNAL_TEMPLATE", template, errors:[{field,code,
  why,hint}]}` with detail codes in `.code`).
- `buildExternalTemplate(definition, {secrets?}={})` → frozen external template
  object with `.source = "external"`, `.schema_version = "1.0"` (or
  equivalent documented properties), `validate/compile/getSchema`; scrubbed
  minimal example; throws/returns structured error on failing example compile
  per implementation contract (loader wraps as `INVALID_EXTERNAL_TEMPLATE` +
  `INVALID_EXAMPLE`).
- `loadExternalTemplates({file?, dir?, env?, secrets?}={})` → success
  `{ok:true,templates:[...sorted,frozen],sources:{file_count,dir_count}}` or
  failure `{ok:false,code,errors:[{code,source,basename?,field?,detail_code?,
  why,hint}]}` per REQ-STL-010/021. Never mutates global registry or throws
  expected errors.
- `createTemplateCatalog({external=[]}={})` → frozen catalog
  `{listTemplates(), getTemplate(name), listTemplateDescriptors(),
  compileTemplate(name, input, context?)}` per REQ-STL-018. Descriptors
  `{name, version, description, source}` with source
  `builtin|custom|external`, sorted by name.
- `parseStrictJson(text, {maxDepth=32}={})` → `{ok:true,value}` or
  `{ok:false,code,field,why}` per REQ-STL-009.
- `ExternalTemplateLoadError` exported class per REQ-STL-017.
- Public exports from `src/index.mjs` use distinct names listed in design §9.5
  (no duplicate/ambiguous names; existing exports unchanged).

### 6.3 CLI contract

| Invocation | Behavior |
|---|---|
| `agent-lark-send --list-templates [--template-file p] [--templates-dir d] [--json]` | Pretty JSON `{ok:true,templates:[sorted descriptors]}` stdout, exit 0, no creds/network; disallowed combined modes → UsageError exit 2 |
| `agent-lark-send --template <name> --schema [--template-file p] [--templates-dir d]` | Pretty JSON schema stdout, exit 0; unknown → `UNKNOWN_TEMPLATE` JSON + sorted `available_templates`, exit 2 |
| `agent-lark-send --template <name> --request <json> [--dry-run] [--json] [loader flags/env]` | Existing compile/dry-run/send behavior; dry-run JSON includes `template,blocks,card`; failures existing JSON + scrubbed stderr + exit 2 |
| Loader failure in template modes | Compact JSON loader result stdout; stderr one scrubbed single-line `agent-lark-send: external template load failed (<code>).`; exit 2; no creds/network |
| Explicit loader flags outside template modes | UsageError exit 2, no fs reads; env ignored in non-template modes |
| Existing modes (`--request` raw, `--blocks-schema`, lifecycle, receipt/status) | Unchanged stdout/stderr/exit behavior; env ignored |

- Source precedence: explicit `--template-file` / `--templates-dir` override env
  entirely; when both explicit, file first then sorted directory entries; env
  `AGENT_LARK_TEMPLATES_DIR` only when neither explicit and only template modes.
- Help documents new flags/modes without breaking existing help assertions.

### 6.4 MCP contract

- Tools unchanged (9): `list_decision_templates`,
  `get_decision_template_schema`, `get_ui_blocks_schema`, `send_decision_card`,
  `invalidate_decision_card`, `cancel_decision_card`, `mark_decision_applied`,
  `mark_decision_failed`, `get_decision_status`; input schemas unchanged; no
  path/reload arguments.
- `list_decision_templates` sorted descriptors with `source`; schema/send use
  per-server catalog; compile errors keep existing tool error envelope and
  sanitization; external compile receives active secrets.
- Construction: explicit `templateFile`/`templatesDir` options > env
  `AGENT_LARK_TEMPLATES_DIR` from `serverOptions.env ?? process.env`; failure
  throws `ExternalTemplateLoadError` (`.code = "EXTERNAL_TEMPLATE_LOAD_ERROR"`,
  `.cause_code = loader code`, `.errors`, scrubbed `.message`), no server
  object/partial catalog.
- `runMcpStdio` construction failure: one scrubbed single-line stderr
  diagnostic, zero stdout bytes, return `1`; `bin/agent-lark-mcp.mjs` exits
  non-zero; success path unchanged.

## 7. Verification Plan

### 7.1 Phase 0 verification (this PR; zero production code)

| Check | Command | Expected |
|---|---|---|
| Scope diff (exactly 6 files) | `git diff --name-only origin/main...HEAD` | 6 paths under `specs/features/scene-templates-and-external-loader/` only |
| Baseline test suite | `npm test` | 549 pass / 0 fail (exit 0) |
| Leak scan | `npm run check:leaks` | 0 findings (104 files baseline) |
| Package excludes specs | `npm pack --dry-run --json` | 0 entries containing `specs/` (53 files baseline) |
| LoopX doctor | `/private/tmp/loopx-flow-v124/bin/loopx-flow doctor` | exit 0; record any non-blocking warning |
| LoopX pre-review L0 | `/private/tmp/loopx-flow-v124/bin/loopx-flow pre-review --l0-only --json` | exit 0, `ok:true`, zero violations |
| Contract validator | `node /private/tmp/loopx-flow-v124/lib/contract-spec.js verify --contract specs/features/scene-templates-and-external-loader/04-contract.md --json` | `ok:true`, zero errors |
| Contract hash recorded | `shasum -a 256 specs/features/scene-templates-and-external-loader/04-contract.md` | exact hash present in `05-evidence.md` and PR body |
| Registry untouched | `shasum -a 256 ~/.loopx/registry.global.json` | equals pre-Phase 0 baseline recorded in `05-evidence.md` |
| Working tree | `git status --porcelain` | clean after commit; branch pushed; Ready PR opened against `main` |

### 7.2 Slice verification (post-Gate 1)

- Each task follows RED → GREEN with focused test command output captured in PR
  notes before implementation; full `npm test` all pass (existing 549 + new
  tests; intentional updates only for built-in/available lists, descriptor
  `source`, SKILL tokens, CLI help/usage documented).
- New test suites cover AC-01..AC-28: template modules
  (`contract-change-template`, `tech-decision-template`), registry/catalog,
  strict JSON, external format/compile/loader, CLI/MCP external, security
  consolidated, examples, skill drift, and updated CLI/MCP/Skill tests.
- Security/adversarial verification: design §11 checklist (symlink/path/FIFO,
  size/depth/count limits, prototype pollution, duplicate JSON keys, injection/
  re-expansion, secret scrubbing variants across CLI/MCP/loader/schema,
  C0/C1 matrix, raw card escape, no code-exec source audit, bounded linear
  behavior) plus code/security review.
- Packaging/backward compatibility: `npm run check:leaks` 0 findings,
  `npm pack --dry-run --json` 0 `specs/` entries and package diff limited to
  intended files, `git diff --name-only origin/main...HEAD` matches allowed
  write scope, `package.json`/`package-lock.json` unchanged, full existing
  behavior tests green.
- Slice 1 and Slice 2 each require their own review/verification pass
  (`S1-T5`, `S2-T8`) and gate approval before merge/release per LoopX workflow.
- No production code, dependency/version change, registry write, merge, or
  release occurs in Phase 0 regardless of automated check results.

## 8. Dependency Order (依赖顺序)

1. **Gate 1 (human)**: Review and approve this DRAFT contract + capsule; bind
   LoopX goal (`PENDING-GATE1-REGISTRATION` → approved ID per workflow). Until
   then, zero implementation.
2. **Slice 1**:
   - `S1-T1` (`contract-change`) and `S1-T2` (`tech-decision`) are independent
     and may run in parallel after approval.
   - `S1-T3` (registry/catalog foundation, CLI/MCP discovery/schema/compile)
     depends on `S1-T1` + `S1-T2`.
   - `S1-T4` (Skill references/SKILL/examples/docs) depends on `S1-T1..S1-T3`.
   - `S1-T5` (Slice 1 verification/review gate) depends on `S1-T1..S1-T4`.
3. **Slice 2** (depends on Slice 1 completion or explicit Gate-approved
   sequencing after `S1-T3`):
   - `S2-T1` (strict JSON parser) → `S2-T2` (external format validator/compiler)
     → `S2-T3` (safe loader) → `S2-T4` (catalog/collision integration).
   - `S2-T5` (CLI external) and `S2-T6` (MCP external) depend on `S2-T3` +
     `S2-T4`; may run in parallel.
   - `S2-T7` (security tests/docs/Skill/exports) depends on `S2-T1..S2-T6`.
   - `S2-T8` (Slice 2 verification/security review) depends on `S2-T7`.
4. **Release/merge**: each slice reviewed/merged per LoopX gates; no release or
   LoopX registry update is authorized by this Phase 0 contract.

## 9. Risks, mitigations & open review points

- **Security regressions in external loader** (path/symlink/prototype/secret
  leaks): mitigated by strict JSON parser, bounded no-follow file reads,
  catalog collision checks, explicit scrubbing order, C0/C1 matrices, and
  adversarial AC tests/design §11; reviewers should scrutinize all error paths.
- **Brittle exhaustive tests** (existing tests assert template lists/descriptors
  /9 tools): intentional expectation updates are limited to sorted available
  template names, descriptor `source`, and documented Skill/help tokens; all
  other test changes require justification and review.
- **Platform filesystem differences** (`O_NOFOLLOW`/`O_NONBLOCK`/FIFO on
  macOS/Linux): design specifies availability fallback with lstat/fstat guards
  and platform-guarded FIFO tests; reviewers should verify CI platform matrix.
- **Error message drift vs `pr-review` conventions**: AC-24/S1 tasks lock exact
  envelopes; reviewers should confirm built-in self-healing hints and
  CLI/MCP mappings match existing patterns without leaking values.
- **Template output bounds vs rich evidence**: overflow fails closed with
  structured errors rather than truncating; examples/tests demonstrate valid
  bounds and error hints.
- **Open Gate 1 review points**: confirm external v1 scope (string/string_list
  only, declarative blocks list), Chinese labels for default options, error
  codes, and `--list-templates`/MCP descriptor `source` additive contract before
  implementation.
