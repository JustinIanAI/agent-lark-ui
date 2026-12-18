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
- **Revision**: Phase 0 initial draft (2026-12-17); Round 1 review revision
  (2026-12-17) closing Codex findings P1-1..P2-4 with locked deterministic
  choices (no unresolved alternatives)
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
  `contractChangeTemplate`, exact exported helpers
  `validateContractChangeInput`, `assertValidContractChangeInput`,
  `compileContractChangeInput`, `getContractChangeSchema`; assert helper throws
  shared `TemplateValidationError` from `src/templates/pr-review.mjs` with
  `.result`. All template methods accept optional `{secrets}` context and use
  shared `src/templates/sanitize.mjs` (scrub-before-validate; outward payload
  sanitization).
- Required evidence (missing/blank/wrong-type/over-limit/invalid control after
  scrubbing produces `MISSING_REQUIRED_EVIDENCE` with `missing[]` entries
  `{field, why, hint}` pointing at the exact field): `request_id`
  (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), `source_bot` or `source_agent`
  (1–64; exact locked precedence: `source_bot` own-property presence decides,
  `source_agent` alias used only when `source_bot` absent), `contract` object with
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
  `true` honored). Unknown top-level keys fail `UNKNOWN_FIELD` at `$` without
  raw key echo; nested unknown keys report containing object path without key
  echo; forbidden keys `__proto__`/`constructor`/`prototype` at any depth fail
  `FORBIDDEN_KEY`; sparse arrays fail `SPARSE_ARRAY`; optional failures use
  `INVALID_TEMPLATE_INPUT`. Every free-text input passes free-text domain
  sanitization (configured-first) and `contract.url` passes structured URL
  domain sanitization before validation; all success/error outputs pass
  domain-aware outward sanitization with active secrets + C0/C1 normalization.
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
  `TECH_DECISION_MINIMAL_EXAMPLE`, `techDecisionTemplate`, exact exported
  helpers `validateTechDecisionInput`, `assertValidTechDecisionInput`,
  `compileTechDecisionInput`, `getTechDecisionSchema`; assert helper throws
  shared `TemplateValidationError` with `.result`; optional `{secrets}` context
  and shared sanitization bound to every method. `source_bot` own-property
  presence wins over `source_agent` alias (locked).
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
  `allow_input` (default `false`; explicit `true` honored). Unknown/nested
  unknown keys rejected at containing path without raw key echo; forbidden keys
  fail `FORBIDDEN_KEY` at any depth; sparse arrays rejected; duplicate trimmed
  alternative names fail `INVALID_TEMPLATE_INPUT` with exact error
  `{field:"alternatives[i].name", code:"DUPLICATE_ALTERNATIVE_NAME", why, hint}`
  (not a missing entry); wrong types, over-limit/control-invalid items produce
  structured errors; optional failures `INVALID_TEMPLATE_INPUT`. Free-text
  inputs use free-text domain sanitization and `decision.url` uses structured
  URL domain sanitization before validation (URL domain only for valid
  `http://`/`https://` URLs; invalid/non-http(s) values fall back to full
  free-text pipeline; strips userinfo, sensitive query tokens and sensitive
  `#fragment` params, sanitizes nested http(s) redirect URL params); domain-aware
  outward secret/C0/C1 sanitization applies to inputs, options, labels, blocks,
  card, schema, errors and diagnostics (configured secrets first; URL fields
  strip userinfo/sensitive query/fragment tokens; `$schema` structural literal
  untouched).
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
- `src/templates/sanitize.mjs` provides shared sanitization helpers used by all
  built-in/external templates, catalog, CLI and MCP (REQ-STL-019/020).
- `pr-review` exports, error shapes, ordinary-input compile output, blocks,
  card, schema, reference JSON and defaults remain byte-compatible; its
  methods accept optional `{secrets}` context and apply shared
  domain-separated sanitization (configured-first; explicit `pr.url`/`review.url`
  URL fields use URL domain only for valid http(s) URLs preserving clean
  `https://github.com/acme/service/pull/7` fixture while stripping userinfo/
  sensitive query/sensitive `#fragment`, invalid/non-http(s) values fall back
  to full free-text pipeline; free text preserves clean URLs and redacts
  userinfo/sensitive query/fragment embedded URLs; `$schema` stays
  byte-identical; outputs/errors scrubbed with active secrets; C0/C1
  normalization) per REQ-STL-019/020 without changing normal rendering.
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
- Update `CHANGELOG.md` under the existing `[Unreleased]` section for both
  slices with sanitization/control/TOCTOU/limit behavior. Do not change
  dependency declarations, versions, or `package.json` `files`.

### REQ-STL-008 — External declarative template format v1 (Slice 2)

External templates are pure declarative JSON (no scripts/code/functions),
versioned by `template_schema_version:"1.0"`, one definition object per file:

- Top-level keys: `template_schema_version` (must equal `"1.0"`, else detail
  `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`), `template` (matches
  `^[a-z0-9][a-z0-9-]{0,63}$`), `version`
  (`^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$`), `description` (1–200 single-line;
  sanitized), optional `kind` exact enum `approval|single_choice|action_trigger`
  from `DECISION_KINDS` (default `approval`), `title_template` (template string;
  raw ≤20000 code units, ≤64 placeholders; compiled non-blank single-line ≤200),
  `summary_template` (template string; raw ≤20000/≤64 placeholders; compiled
  non-blank ≤4000 multiline), `fields` (dense array 1–32), `options` (per-kind
  rules below), optional `subject` object with optional
  `id_template`/`revision_template` (no other keys; each raw ≤20000/≤64
  placeholders), `blocks` (dense array 1–32; each template-string leaf raw
  ≤20000/≤64 placeholders), required `minimal_example` object.
- `options` per-kind protocol alignment (exact `validateDecisionRequest()`/
  `src/hitl-card.mjs` rules): `kind:"approval"` accepts omitted `options`
  (compiler omits so protocol injects two `DEFAULT_APPROVAL_OPTIONS`) or dense
  2–4 options (`MAX_APPROVAL_OPTIONS=4`); `kind:"single_choice"`/
  `"action_trigger"` REQUIRES dense 1–10 options (`MAX_OPTIONS=10`), omission
  fails `INVALID_OPTION`. Allowed static option keys exactly `id`, `label`,
  `style`, `description`, `button_label` (`payload`/unknown keys/placeholders
  fail `INVALID_OPTION`); sanitized then validated by protocol rules.
  `allow_input` is runtime input only: optional boolean default `false`,
  emitted explicitly for every kind; card renderer shows remark form only when
  `kind==="approval" && allow_input !== false`.
- **Exact key/forbidden policy (all objects)**: `FORBIDDEN_KEYS =
  ["__proto__","constructor","prototype"]` rejected at every object depth in
  strict JSON, direct definition validation, `minimal_example`, schema inputs,
  compile input and all payloads before unknown-key checks
  (`FORBIDDEN_KEY`); unknown keys at any object level fail `UNKNOWN_FIELD` at
  the containing object path with no raw key text echoed. `RESERVED_FIELD_NAMES`
  is the exact locked set `{__proto__, constructor, prototype, request_id,
  source_bot, source_agent, goal_id, item_id, kind, title, summary,
  detail_markdown, urgency, expires_at, allow_input, options, images, tables,
  subject_id, subject_revision}` (`RESERVED_FIELD_NAME` for field declarations).
- Field definitions: allowed keys `name` (`^[a-z][a-z0-9_]{0,39}$`, unique,
  not in locked `RESERVED_FIELD_NAMES`), `type` (`string|string_list`), optional
  `required` boolean default false, `max_length` (string default 2000 range
  1–20000; string_list per-item default 200 range 1–2000), `single_line`
  boolean default false (allowed only for `string`; setting it on
  `string_list` fails `INVALID_CONTENT`, never ignored), optional
  `description` (0–200), `hint` (0–300); `string_list` max items fixed
  `MAX_EXTERNAL_LIST_ITEMS = 20` (not author-configurable).
- Input fields for external templates are flat: exact implicit common inputs
  (`request_id`, `source_bot`, `source_agent`, `goal_id`, `item_id`, `urgency`,
  `expires_at`, `allow_input` default `false`, explicit emitted boolean;
  `source_bot` own-property wins over `source_agent` alias) plus declared
  fields. Declared fields are `string` or dense `string_list` only (≤20 items);
  no nested input objects, `images`, `tables`, `kind`, `title`, `summary`, or
  dynamic `options`. Unknown top-level input keys fail `INVALID_TEMPLATE_INPUT`
  aggregated `UNKNOWN_FIELD` at `$` without echoing key; forbidden keys at any
  input depth fail `FORBIDDEN_KEY`; malformed types fail `INVALID_TYPE`.
  Raw input string/list-item total ≤ `MAX_EXTERNAL_INPUT_CHARS = 262144`
  UTF-16 code units checked **before any scrubbing/copy allocation** (and
  rechecked after scrub).
- Placeholder grammar: `{{field_name}}` only (no spaces, no expressions);
  field name must be declared; stray/malformed `{{`/`}}` →
  `INVALID_PLACEHOLDER_SYNTAX`; undeclared → `UNKNOWN_PLACEHOLDER`;
  placeholders allowed only in template-string leaf fields
  (`title_template`, `summary_template`, `subject.*_template`, summary
  `markdown`, callout `title`/`markdown`, collapsible `title`/`markdown`,
  image `alt`); any placeholder elsewhere → `PLACEHOLDER_NOT_ALLOWED`.
  Single braces outside delimiters are literal. Every raw template string
  ≤20000 code units and ≤64 placeholders; exceeding either fails
  `INVALID_LENGTH`; single-pass non-recursive substitution only (never
  `String.prototype.replace` with untrusted replacement, never re-scan values).
- Declarative block types: `summary` (required template-string `markdown`);
  `callout` (optional static `tone` in `info|warning|danger|success` default
  `info`, optional template-string `title` single-line ≤200, required
  `markdown`); `collapsible` (template-string `title` ≤200, static optional
  `expanded` boolean default false, template-string `markdown`; nested blocks
  forbidden); `divider` (no fields); `image` (static literal `img_key`
  matching `^img_[A-Za-z0-9._-]{1,252}$` without `..`, optional template-string
  `alt` ≤200). `actions` forbidden (`FORBIDDEN_BLOCK_TYPE`); `table` and
  unrecognized types fail `UNKNOWN_BLOCK_TYPE` (locked, no alternate code);
  nested `blocks` key fails `UNKNOWN_FIELD` at the collapsible path without
  key echo. All blocks support optional `when_field` naming a declared field
  (no placeholders/unknown → `INVALID_WHEN_FIELD`); compiler omits a block
  when its `when_field` value is absent, blank, or empty list.
- Static declaration view: with loader `secrets`, `description`, field
  `description`/`hint`, template literal segments (CRLF/CR→LF for multiline),
  option strings, block static literals and all `minimal_example` strings are
  sanitized with the domain-separated sanitizer (configured-secret scrub FIRST,
  final configured re-scrub; free-text domain additionally runs built-in
  Bearer/assignment and scans embedded `https?://\S+` tokens redacting
  userinfo/sensitive query/sensitive `#fragment`/nested unsafe redirect URL/
  unparseable tokens wholly `[REDACTED]` while preserving clean harmless URLs;
  explicit URL fields and generic `url`/`*_url` keys use URL domain ONLY when
  the value parses as valid `http://`/`https://` URL — strips userinfo,
  sensitive query and sensitive `#fragment` parameters, recursively sanitizes
  nested http(s) redirect params depth ≤3 — otherwise full free-text fallback;
  `$schema`/`$id` configured-only structural literal) **before** final
  bounds/control/protocol validation; stored frozen view contains no raw
  loader secrets. Regression: arbitrary external field named `url` with
  non-URL value `token=literal-secret` becomes `[REDACTED]` and never appears
  in the stored example/schema/declaration view.
- `minimal_example` must be a plain JSON object, forbidden-key scanned,
  scrubbed/normalized and compile-checked `ok:true` at template build;
  failure rejects the file atomically with exact loader error
  `{code:"INVALID_EXTERNAL_TEMPLATE", detail_code:"INVALID_EXAMPLE",
  field:"minimal_example", why:"minimal_example did not compile (<compile
  code>)", hint:"Fix minimal_example so it compiles against this template."}`
  (no raw values; `<compile code>` fixed enum); returned example is the
  sanitized copy.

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
- Error `field` paths use a key segment only when it matches
  `^[A-Za-z0-9_.:-]{1,64}$`; any other key renders as fixed `[?]` preserving
  array indices (`$[2].[?]`); diagnostics never echo arbitrary/secret-like key
  text or values. Exact `FORBIDDEN_KEYS = ["__proto__","constructor",
  "prototype"]` matched by own-key equality at every object depth.
- Loader file read decodes bytes with fatal UTF-8 (`TextDecoder('utf-8',
  {fatal:true})`): invalid UTF-8 and leading UTF-8 BOM are `INVALID_JSON`.
  Loader wraps parser failures as loader code `INVALID_JSON` (or
  `FORBIDDEN_KEY` for forbidden-key) with sanitized `field` and parser code in
  `detail_code`.

### REQ-STL-010 — Safe cross-platform external filesystem loader (Slice 2)

- `src/templates/external-loader.mjs` exports `loadExternalTemplates` and
  locked limits/env/constants: `AGENT_LARK_TEMPLATES_ENV =
  "AGENT_LARK_TEMPLATES_DIR"`, `MAX_TEMPLATE_FILE_BYTES = 262144`,
  `MAX_TEMPLATE_JSON_DEPTH = 32`, `MAX_TEMPLATE_DIR_ENTRIES = 1024`,
  `MAX_TEMPLATE_FILES = 64`, `MAX_EXTERNAL_FIELDS = 32`,
  `MAX_EXTERNAL_BLOCKS = 32`, `MAX_EXTERNAL_LIST_ITEMS = 20`,
  `MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20000`,
  `MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64`,
  `MAX_EXTERNAL_INPUT_CHARS = 262144`, `MAX_EXTERNAL_RENDERED_CHARS = 262144`,
  `MAX_DIAGNOSTIC_CHARS = 300`, `FORBIDDEN_KEYS`, filename regex
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$`, max diagnostic basename 80.
  External declarative JSON templates work natively on **both macOS (primary
  local host) and Linux**: there is NO Linux-only platform gate, NO
  `/proc/self/fd` dependency, NO `O_CLOEXEC`/`O_DIRECTORY` requirement, and NO
  non-Linux fail-closed envelope. The loader requires
  `fs.constants.O_NOFOLLOW` and `fs.constants.O_NONBLOCK`; if either is
  unavailable on an unsupported platform it fails closed `TEMPLATE_PATH_UNSAFE`
  rather than dropping flags. With zero configured sources,
  `loadExternalTemplates` returns `{ok:true,templates:[],sources:{file_count:0,
  dir_count:0}}` without touching any path.
- **Honest local single-user threat model (locked)**: `agent-lark-ui` is a
  local single-user CLI / stdio MCP tool. The loader defends against
  misconfigured path traversal (`..`), symlinks pointing outside the configured
  root (leaf/intermediate/entry/candidate), symlink loops, non-regular files
  (directory/FIFO/socket/device), oversized files, prototype pollution,
  arbitrary code execution, and secret leakage. Same-UID concurrent attacker
  parent-directory swap-and-restore races on macOS (where Node.js lacks
  `openat(2)` bindings) are explicitly documented as out-of-scope residual risk
  — the contract does not claim this impossible and does not disable macOS;
  loader tests assert observable fail-closed conditions, not an impossible
  atomic guarantee.
- **Cross-platform path binding (works identically on macOS and Linux)**:
  reject non-string/empty/NUL/C0 path values and any `..` path segment or path
  escape (via `path.relative` containment) with `TEMPLATE_PATH_UNSAFE`;
  `resolved = path.resolve(value)`. Canonicalize the configured root with
  `realpathSync`: for a directory source reject a final root symlink
  (`lstatSync`), then `canonicalRoot = realpathSync(resolvedDir)`; for an
  explicit file reject a final leaf symlink (`lstatSync`), then
  `canonicalRoot = realpathSync(path.dirname(resolved))` and
  `resolvedPath = path.join(canonicalRoot, path.basename(resolved))` with
  containment check (`path.dirname(resolvedPath) === canonicalRoot`). System
  ancestor canonicalization (e.g. macOS `/var` -> `/private/var`) is allowed;
  user-supplied symlinks along relative path segments from the canonical root
  are rejected via `lstatSync` (`TEMPLATE_PATH_UNSAFE`; symlink loops also
  `TEMPLATE_PATH_UNSAFE`).
- **Explicit file loading (single-open, fd-only read, never reopen by path)**:
  validate/lstat/containment as above, then open the leaf exactly once with
  `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` (`ELOOP`/
  `ENOTDIR`/`EISDIR` -> `TEMPLATE_PATH_UNSAFE`; `ENOENT`/`EACCES` ->
  `TEMPLATE_IO_ERROR`). Verify via `fstatSync(fd)` that `isFile()` is true and
  `size <= MAX_TEMPLATE_FILE_BYTES` (else `TEMPLATE_PATH_UNSAFE`/
  `TEMPLATE_FILE_TOO_LARGE`), capture `dev`/`ino`, read **strictly from that
  opened fd** in bounded 64 KiB chunks accumulating ≤ cap + 1 bytes (growth
  beyond cap -> `TEMPLATE_FILE_TOO_LARGE`; never `readFileSync(path)` or any
  reopen by path), re-`fstatSync` the same fd (still regular, same `dev`/`ino`/
  size), and close the fd in `finally`. One definition object per file.
- **Directory loading (canonical root, direct entries, no recursion)**:
  validate root path and reject final root symlink via `lstatSync`,
  `canonicalRoot = realpathSync(resolvedDir)`, verify directory; enumerate
  direct entries only via `readdirSync(canonicalRoot, {withFileTypes:true})`
  (no recursive walk), counting every entry and failing after
  `MAX_TEMPLATE_DIR_ENTRIES` entries (`TEMPLATE_DIR_TOO_MANY_ENTRIES`);
  non-matching names (dotfiles/dirs/non-json) ignored. Matching candidates >
  `MAX_TEMPLATE_FILES` (64) -> `TEMPLATE_DIR_TOO_MANY_FILES`; zero matching ->
  `TEMPLATE_DIR_EMPTY`. Deterministic sorted basename (code-unit order). Each
  matching candidate: single safe basename, filename regex, containment check
  (`path.dirname(path.join(canonicalRoot, basename)) === canonicalRoot`),
  `lstatSync` symlink rejection, then open once with
  `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`, verify
  `fstatSync(fd).isFile()` and size cap (non-regular directory/FIFO/socket/
  device -> `TEMPLATE_PATH_UNSAFE`), bounded 64 KiB fd-only read/re-`fstat`/
  close in `finally`; never trust Dirent type or reopen by path.
- **Residual risk & platform invariant**: on macOS (no `openat(2)` bindings in
  Node.js) a same-UID concurrent attacker who can rename/swap and restore the
  parent directory between canonicalization and open could theoretically
  redirect an open; this is explicitly out-of-scope residual risk for a local
  single-user tool, documented in ADR-STL-010/design §9.3/§11, not claimed
  impossible and not a reason to disable macOS. Observable symlink/FIFO/
  traversal/oversize/swap conditions still fail closed. On Linux the same
  contract applies identically (canonical root + `lstatSync` checks + single
  `O_NOFOLLOW|O_NONBLOCK` open + fd-only read); no `/proc/self/fd` or
  component fd-walk is required. Positive loader tests run natively on macOS
  and Linux.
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

### REQ-STL-011 — Safe external interpolation & compile pipeline (Slice 2)

- Template strings are tokenized at declaration time into immutable
  literal/field tokens; compilation is single-pass, non-recursive and never
  re-scans values or rendered output. Never use `String.prototype.replace`
  with untrusted replacement strings; values containing `{{...}}`, `$&`, `$'`,
  `$1`, backslashes remain literal. Raw template strings ≤20000 code units and
  ≤64 placeholders each; list items ≤20.
- **Pre-join budget and post-scrub re-check (locked)**: before allocating any
  pieces array, expanded `- item` strings, or joined output, compute saturated
  predicted length (literal `.length`; string value `.length`; list rendered
  length `0` when empty else `sum(item.length + 2) + (count - 1)`; saturating
  add capped at target+1 and remaining global budget); reject
  `INVALID_TEMPLATE_INPUT` `INVALID_LENGTH` at the template path with zero
  output allocation when predicted length exceeds per-leaf cap or cumulative
  `MAX_EXTERNAL_RENDERED_CHARS = 262144` across title/summary/subject/all
  block leaves. Only after budget passes build pieces once and join; scrub
  combined output with the shared free-text sanitizer (configured secrets
  first, then built-in scan, final configured re-scrub; see REQ-STL-019),
  normalize/validate controls/blank;
  re-check leaf cap and cumulative rendered budget after scrubbing (growth
  beyond cap fails closed `INVALID_LENGTH`); no truncation.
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
  `summary_template`, `subject.id_template`, `blocks[i].markdown`). Input
  strings/list items are scrubbed before validation; raw input total ≤262144
  code units checked before scrub allocation and rechecked after scrub.
- Compiled external templates only produce allowlisted `DecisionRequest`
  fields (`request_id`, `source_bot`, `kind`, `title`, `summary`, optional
  `subject_id`/`subject_revision`, static/default `options`, optional
  `goal_id`/`item_id`/`urgency`/`expires_at`, explicit `allow_input` boolean
  default `false`) and allowlisted block objects (`summary`, `callout`,
  `collapsible`, `divider`, `image`, plus compiler-appended final `actions`).
  Per-kind options: approval omitted → candidate omits `options` so protocol
  injects `DEFAULT_APPROVAL_OPTIONS`; approval explicit 2–4; single_choice/
  action_trigger require explicit 1–10; all sanitized/validated via protocol.
  No raw block, raw Card JSON, HTML, script, arbitrary option `payload`, or
  nested block passes through. Static `img_key` validated against safe
  image-key rule; no external `table`/`actions` declaration support in v1.
- Compile pipeline order: input plain/null-prototype/own-property checks +
  recursive forbidden-key scan + unknown-key rejection → raw input total budget
  → scrub common/declared input strings/list items before any validation →
  normalize/validate controls/lengths/required fields → budgeted single-pass
  render + post-scrub validation → assemble sanitized candidate (per-kind
  options, explicit `allow_input`) → `validateDecisionRequest` → build
  canonical blocks with shared rendered budget → `validateBlocks` →
  `renderBlocksToElements` → Card `2.0` assembly (`schema`, config, header
  title `[<template> · <source_bot>] <title>` ≤200, `headerTemplateFor`) →
  outward `sanitizeTemplatePayload` with active secrets + C0/C1 normalization
  → revalidate bounds/card fail-closed (`TEMPLATE_COMPILE_ERROR`). Result
  includes `ok:true, template, schema_version:"1.0", source:"external",
  request, blocks, elements, card`; `validate(input, context?)` returns success
  metadata without building blocks/card; no input/definition mutation;
  deterministic.
- Generated `getSchema(context?)` returns deep copy of draft 2020-12 schema
  from the sanitized declaration view (strict object, common + declared
  properties/limits/descriptions, `string_list` `maxItems:20`, `allow_input`
  default false, required list, `anyOf` source_bot/source_agent), sanitized
  with active context secrets + domain-aware outward payload sanitizer each
  call (JSON Schema `$schema`/`$id` structural literals receive configured
  secret scrub only and stay byte-identical for clean inputs; explicit URL
  fields/valid http(s) `url`/`*_url` values use URL-domain sanitizer (strip
  userinfo/sensitive query/sensitive `#fragment`, nested redirect sanitized),
  non-URL `url`/`*_url` values and all other free text use full free-text
  sanitizer);
  scrubbed `minimal_example` deep copy; mutating returned values does not alter
  the template.

### REQ-STL-012 — External input validation, self-healing & error envelopes (Slice 2)

- External compile/validate failures match built-in envelopes:
  `{ok:false, code:"MISSING_REQUIRED_EVIDENCE"|"INVALID_TEMPLATE_INPUT"|
  "TEMPLATE_COMPILE_ERROR", template, missing:[{field,why,hint}],
  errors:[{field,code,why,hint}]}` (arrays present as applicable).
- Required field missing/null → missing entry `is required`; non-string type →
  missing `must be a string`; blank after trim → missing `must not be blank`;
  scrubbed/trimmed length over limit → missing `must be at most N characters`;
  required `string_list` absent/null → `is required`, non-array → `must be an
  array of strings`, empty → `must contain at least one item`, over fixed limit
  20 → `must contain at most 20 items`; optional over 20 → `INVALID_LENGTH`.
  All string/list values are scrubbed with the shared free-text sanitizer
  (configured secrets first, then built-in scan, final configured re-scrub;
  see REQ-STL-019) **before** trim,
  control, length, blank and pattern checks; raw total input budget ≤262144
  checked before scrub allocation and rechecked after scrub. Hints use
  declaration `hint` when provided (scrubbed/single-line ≤300) or generic hint.
  Optional malformed values → `errors[]` (`INVALID_TYPE`, `INVALID_LENGTH`,
  `INVALID_CONTENT`, `SPARSE_ARRAY`); optional absent/null/empty list treated
  as absent; required/optional sparse arrays and item type/blank/control/length
  failures structured. Missing takes precedence envelope-wise; errors carried
  with missing when both exist; otherwise errors produce
  `INVALID_TEMPLATE_INPUT`.
- Unknown top-level input keys → one aggregated error `{field:"$",
  code:"UNKNOWN_FIELD", ...}` without echoing key names/values; forbidden keys
  at any input depth → `FORBIDDEN_KEY` before unknown-key checks; common
  implicit input fields use exact protocol rules; `source_bot` own-property
  presence wins over `source_agent` alias; `allow_input` optional boolean
  default `false` emitted explicitly; malformed nested objects/arrays beyond
  declared list type fail `INVALID_TYPE` (flat inputs only).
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

- Add CLI flags `--template-file <path>` and `--templates-dir <dir>`: repeated
  occurrences of either value flag use the **last occurrence** (matching
  existing value-flag parser behavior); missing value (next token starts with
  `--` or end of argv) or empty value throws `UsageError` exit `2`; allowed
  only with `--template` compile/send, `--schema`, or `--list-templates`.
  Combining with raw `--request` without template, lifecycle/receipt modes
  (`--invalidate`, `--cancel`, `--apply`, `--fail`, `--status`),
  `--blocks-schema`, or help is a `UsageError` exit `2` with no filesystem
  reads.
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
- CLI template modes pass active secrets collected from `io.env` (existing
  secret env keys, no config/network load) to loader diagnostics and every
  template `validate`/`compile`/`getSchema` context (including `pr-review`,
  `contract-change`, `tech-decision`, externals). Every stdout/sent payload—
  loader results, `--list-templates` descriptors, `--schema`, compile/dry-run
  success including `blocks`/`card`/`elements`, live-send request/card, and all
  error envelopes—passes domain-aware `sanitizeTemplatePayload(payload, secrets)`
  (configured secrets first; URL/`*_url` keys URL domain; `$schema`/`$id`
  structural literal; other strings free-text domain; CRLF/CR→LF, disallowed
  C0/C1→space, bounds rechecked fail-closed) before emission/send; every
  stderr diagnostic passes `sanitizeTemplateDiagnostic` (configured-first,
  single-line ≤300, all C0/C1→space). Stdout/
  stderr/JSON never contain active secrets, absolute paths, env values, raw
  unknown keys, or file contents.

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
  works for external templates; `send_decision_card` compiles external and all
  built-in templates (`pr-review` included) with `{secrets: activeSecrets()}`
  and flows through existing result/registration/error envelopes (dry-run
  previews sanitized `blocks`/`card`; live send sends only sanitized normalized
  request/card); unknown template errors list sorted available catalog names.
  Every successful and error tool result (descriptors, schema, dry-run, live
  send, missing/errors, unknown template, stderr startup) passes domain-aware
  `sanitizeTemplatePayload`/`sanitizeTemplateDiagnostic` with active secrets +
  C0/C1 normalization (configured-first; clean harmless URLs and `$schema`
  preserved; explicit URL fields/valid http(s) `url`/`*_url` values strip
  userinfo/sensitive query/sensitive `#fragment` tokens and sanitize nested
  redirect params; non-URL `url`/`*_url` values full free-text fallback);
  post-sanitize
  bounds/card failure is fail-closed
  `INTERNAL_ERROR`; unknown template names echoed only after scrubbing.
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

### REQ-STL-019 — Domain-separated secret scrubbing across ALL template surfaces (Slice 1 shared + Slice 2)

- Shared module `src/templates/sanitize.mjs` (used by `pr-review`,
  `contract-change`, `tech-decision`, external compiler/schema, catalog, CLI
  and MCP). Secrets lists normalize to unique non-empty strings; missing/
  invalid context secrets become `[]`; inputs are never mutated. All domains
  below run **configured-secret scrubbing FIRST** so built-in patterns can
  never fragment a configured secret into an unredacted remainder:
  - `sanitizeTemplateText(value, secrets)` — **free-text domain** for
    narrative/user-authored strings (titles, summaries, markdown, descriptions,
    hints, labels, option text, table/image alts, free-text evidence, external
    fields): (1) `scrubConfiguredSecrets(value, secrets)` (existing exact +
    mixed-case percent-encoded + query-form `+` variants); (2) built-in generic
    redaction on the configured-scrubbed value in ≤3 bounded passes: Bearer
    `\bBearer\s+\S+` and assignment
    `(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*\S+`
    (case-insensitive) → `[REDACTED]`; **no blanket `https?://\S+` URL
    redaction**; (3) scan embedded `https?://\S+` tokens: a valid http(s) URL
    with no username/password, no sensitive query-parameter name, no sensitive
    `#fragment` parameter name, no nested unsafe http(s) redirect parameter
    value, and parseable stays byte-identical; a token with userinfo, or a
    query parameter whose decoded name matches
    `/token|secret|password|passwd|authorization|api[_-]?key|signature/i`
    (case-insensitive), or a `#fragment` entry (parsed as `&`-separated
    name/value pairs) whose decoded name matches the same regex (e.g.
    `#access_token=`, `#id_token=`, `#signature=`), or a remaining query/
    fragment parameter value that itself parses as a valid http(s) redirect
    URL requiring sanitization, or an unparseable http(s) token is replaced
    wholly with `[REDACTED]`; (4) final `scrubConfiguredSecrets(..., secrets)`
    re-scrub. Clean harmless URLs (including non-sensitive `#section`) in free
    text are preserved.
  - `sanitizeTemplateUrl(value, secrets)` — **structured URL domain** ONLY for
    explicit schema-confirmed URL fields (`pr-review` `pr.url`/`review.url`,
    `contract-change` `contract.url`, `tech-decision` `decision.url`) or
    string values that parse as a valid `http://`/`https://` URL: (1)
    `scrubConfiguredSecrets(value, secrets)` first, then replace any inserted
    `[REDACTED]` marker with URL-safe literal `REDACTED`; (2) parse with the
    URL parser; if invalid or non-http(s), delegate to the full free-text
    `sanitizeTemplateText(value, secrets)` pipeline (configured-first then full
    built-in secret patterns) so field validation rejects it deterministically
    and no leak survives — this closes arbitrary external fields named `url`/
    `*_url` whose value is not a URL (e.g. `token=literal-secret` →
    `[REDACTED]`); (3) for valid http(s), clear `username`/`password`, remove
    every query parameter whose decoded name matches the sensitive-name regex
    above, parse `#fragment` as `&`-separated name/value pairs and remove
    fragment entries whose decoded name matches the sensitive-name regex
    (clear `hash` when empty), and recursively sanitize remaining query/
    fragment parameter values that parse as valid http(s) redirect URLs with
    the same userinfo/query/fragment rules (depth ≤3); (4) if no change
    occurred return the original string byte-identical; if only
    configured-secret matching changed it return the URL-safe scrubbed string;
    if userinfo/sensitive query/fragment parameters were removed return the
    serialized URL. No Bearer/assignment regex or blanket URL redaction runs on
    valid structured URL-domain values. Clean
    `https://github.com/acme/service/pull/7` and harmlessly parameterized/
    fragmented URLs remain byte-identical with `secrets:[]` or unrelated
    secrets; active secrets anywhere in a URL are removed and userinfo/
    sensitive query/fragment tokens stripped while keeping a valid http(s) URL.
  - `sanitizeTemplateSchemaLiteral(value, secrets)` — **structural schema/
    literal domain** for JSON Schema `$schema`/`$id` and fixed schema keyword
    values: only `scrubConfiguredSecrets(value, secrets)`; no built-in regex,
    no URL rewriting/re-serialization. `$schema` value
    `https://json-schema.org/draft/2020-12/schema` stays byte-identical for
    clean inputs and unrelated secrets.
  - `sanitizeTemplatePayload(value, secrets)` — **domain-aware outward
    payload** bounded recursive deep copy (plain objects/arrays/primitives,
    depth ≤16): keys `$schema`/`$id` use structural schema-literal domain;
    explicit schema-confirmed URL fields and generic keys named `url` or ending
    `_url` use structured URL domain ONLY when the string value parses as a
    valid `http://`/`https://` URL, otherwise fall back to the full free-text
    pipeline; every other string leaf uses free-text domain; then normalize
    CRLF/CR→LF and replace disallowed C0/C1
    (`[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`) with space while
    preserving valid `\t`/`\n`; never mutates source/frozen objects; clean
    harmless URLs and clean schema literals remain unchanged.
  - `sanitizeTemplateDiagnostic(value, secrets, max=300)` — **diagnostic
    domain** (diagnostics never carry legitimate URLs): (1)
    `scrubConfiguredSecrets` first; (2) existing built-in
    `redactSensitiveText` (Bearer/assignment/blanket URL) on the
    configured-scrubbed value; (3) configured re-scrub; (4) replace every
    C0/C1 (`[\u0000-\u001f\u007f-\u009f]`, including CR/LF/tab) with one
    space, trim, truncate safely to ≤300 code units, final configured
    re-scrub and re-apply C0/C1 replacement. Always single-line.
  - `assertSingleLineClean` / `assertMultilineClean` run on already-scrubbed
    strings; bounds are re-checked after every scrub step and fail closed.
- **Ordering guarantee**: for every domain, configured exact/encoded scrubbing
  precedes built-in generic regex redaction, with a final configured re-scrub
  where specified. Regression case: configured secret containing spaces and
  overlapping a built-in assignment, e.g.
  `prefixSecret token=abc suffixSecret`, is matched whole first and emits
  `[REDACTED]` (in URL domain `REDACTED` where applicable); no unredacted
  `prefixSecret`/`suffixSecret` remainder survives, including encoded variants.
  The contract never claims "configured secrets win" via later matching; the
  guarantee comes from configured-first order.
- Active secrets from existing collectors: CLI `io.env` secret env keys
  (without credentials config/network load), MCP `serverOptions.env`/
  `activeSecrets()` existing path, and API `context.secrets`; every template
  method (`validate`/`compile`/`getSchema`) accepts optional `{secrets}` for
  all built-in and external templates. Secrets list never mutated; ignoring
  `context.secrets` or skipping domain separation is non-compliant.
- **Scrub-before-validate (all inputs/static declarations)**: external input
  strings, list items and common string fields use free-text sanitizer before
  pattern, normalization, trim, required/blank, control and length checks. At
  external declaration load with loader secrets, a frozen sanitized
  declaration view is built by scrubbing `description`, field
  `description`/`hint`, every template literal segment (CRLF/CR→LF for
  multiline), static option strings (`id`, `label`, `style`, `description`,
  `button_label`), static block literals (`img_key` validated after scrub),
  and all `minimal_example` strings (explicit URL fields and keys under
  `url`/`*_url` use URL domain ONLY for valid http(s) URL values, otherwise
  full free-text fallback; `$schema`/`$id` structural literal; other strings
  free-text) before final bounds/control/protocol validation; post-scrub
  failures fail closed; arbitrary external field named `url` with non-URL
  value `token=literal-secret` is redacted `[REDACTED]`.
  Built-in template inputs use the same domains: `pr-review`
  `pr.url`/`review.url`, `contract-change` `contract.url`, `tech-decision`
  `decision.url` pass through `sanitizeTemplateUrl` before URL validation;
  other free-text inputs pass through `sanitizeTemplateText`; clean existing
  `pr-review` fixtures compile unchanged and valid URLs are not redacted.
- **Complete rendered-output coverage**: after budgeted single-pass
  interpolation, scrub title, summary, subject id/revision, every block
  markdown/title/alt, card header/footer strings, and all option strings
  (including protocol `DEFAULT_APPROVAL_OPTIONS` and built-in options) with
  the domain-appropriate sanitizer (free-text for narrative/card/option
  strings; URL domain only for explicit URL fields or `url`/`*_url` values
  parsing as valid http(s) URLs, otherwise full free-text fallback; strips
  userinfo/sensitive query/sensitive fragment and recursively sanitizes
  nested http(s) redirect params; schema-literal for `$schema`/`$id`) using
  active secrets; configured exact secrets are always
  removed before built-in patterns; normalize/validate controls/blank,
  recheck per-leaf/cumulative bounds fail-closed. All outward payloads
  (compile result, dry-run `blocks`/`card`/`elements`, live-send
  request/card, `getSchema` schema + minimal_example + descriptions, list
  descriptors, loader results, CLI stdout JSON, MCP JSON-RPC results, all error
  envelopes) pass domain-aware `sanitizeTemplatePayload` with active secrets
  before emission/network send; post-sanitize bounds/card violation fails
  closed (`TEMPLATE_COMPILE_ERROR`/`INTERNAL_ERROR`), never emitting raw data.
  Schemas/examples/descriptors are sanitized at load and again with active
  secrets on every call; returned objects are deep copies. `getSchema()`
  `$schema` and compiled valid URLs remain unchanged with clean inputs;
  schema `minimal_example` still compiles `ok:true` after sanitization.
- Diagnostics: every `why`/`hint`, missing hint, loader/definition/compile
  error, CLI/MCP stderr, MCP thrown error/message passes
  `sanitizeTemplateDiagnostic` with active secrets; never echo raw input
  values, arbitrary unknown keys, file contents, absolute paths, env values,
  OS messages, stack traces, or secrets. Unknown input keys report `field:"$"`
  `UNKNOWN_FIELD`; unknown declaration keys report containing object path with
  `UNKNOWN_FIELD`; forbidden keys report `FORBIDDEN_KEY`; qualified field
  names are safe declared identifiers only. Template names in unknown-template
  errors are scrubbed/normalized. `minimal_example` scrubbed copy and schema
  contain no secret from declarations/labels/options/hints/examples.
- Tests must include mutually compatible cases: existing `pr-review` URL
  fixture (`pr.url`), `contract.url`/`decision.url`, every `getSchema()`
  `.json_schema.$schema === "https://json-schema.org/draft/2020-12/schema"`,
  schema minimal-example compile, `secrets:[]` ordinary output byte-equality,
  structured URL userinfo/sensitive query/sensitive `#fragment` stripping
  (structured + free text), nested http(s) redirect URL parameter
  sanitization (depth ≤3), arbitrary non-URL `url`/`*_url` field full
  free-text fallback (`token=literal-secret`→`[REDACTED]`), configured secret
  containing spaces overlapping built-in assignment/bearer regexes and encoded
  variants, and clean harmless URLs (including harmless `#section`) in free
  text preserved while dangerous URL tokens redact.

### REQ-STL-020 — C0/C1 control-character normalization & rejection (Slice 2)

- Multiline text inputs/outputs: after scrubbing normalize CRLF (`\r\n`) and
  lone CR (`\r`) to LF (`\n`) first; then reject characters matching
  `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` with structured
  errors (no silent stripping). External fields with `single_line:false`
  default multiline semantics; `string_list` items, `single_line:true`
  strings, top-level `title_template` output, subject outputs,
  callout/collapsible titles, image alts, option strings, descriptions, hints
  and all single-line static values reject all C0/C1 controls
  `[\u0000-\u001f\u007f-\u009f]` including CR/LF/tab; markdown leaf outputs
  allow tab/LF only after normalization and reject other C0/C1. Built-in
  templates follow the same matrix (multiline CRLF/CR→LF allowed tab/LF only;
  single-line/list reject all C0/C1) with structured errors; malformed/
  forbidden controls never bypass protocol validation or reach cards.
- Diagnostics (`why`/`hint`/loader errors/CLI/MCP stderr/tool errors/thrown
  messages) use `sanitizeTemplateDiagnostic`: configured-secret scrub FIRST,
  then existing built-in `redactSensitiveText` (diagnostics never carry
  legitimate URLs), final configured re-scrub; then replace ALL C0/C1
  including CR/LF/tab with one space, trim, truncate ≤300 code units,
  re-scrub/re-normalize — always single-line. Outward JSON payload strings use
  domain-aware `sanitizeTemplatePayload`: explicit URL fields and `url`/`*_url`
  valid http(s) values strip userinfo/sensitive query/sensitive `#fragment`
  tokens (nested redirect params sanitized) via URL-domain sanitizer without
  blanket URL redaction, while non-URL values in arbitrary `url`/`*_url`
  fields fall back to full free-text pipeline; `$schema`/`$id` structural
  literals receive configured-secret scrub only; free text preserves clean
  URLs and redacts dangerous embedded URL tokens;
  CRLF/CR→LF normalization and disallowed C0/C1→space while preserving allowed
  tab/LF; single-line fields are already control-free. Path values reject
  NUL/C0 (`TEMPLATE_PATH_UNSAFE`). Tests cover U+0000, U+0009, U+000A, U+000D,
  U+001F, U+007F, U+0085, U+009F across
  input/output/protocol/card/diagnostic/outward-payload paths.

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
  in `sanitize.mjs`, `strict-json.mjs`, `external-template.mjs`,
  `external-loader.mjs` or template compile path; no prototype pollution; no
  path traversal/symlink-loop/special-file escape; cross-platform loader
  (macOS + Linux) canonicalizes root via `realpathSync`, rejects `..`/path
  escape/user symlinks along relative segments via `lstatSync`, opens leaf and
  candidates once with `fs.openSync(resolvedPath, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`,
  verifies `fstatSync(fd).isFile()` + size cap, reads strictly from the opened
  fd bounded 64 KiB chunks with re-`fstat`, closes in `finally`, and never
  `readFileSync(path)`/reopens by path; no Linux-only platform gate, no
  `/proc/self/fd` dependency, no `O_CLOEXEC`/`O_DIRECTORY` requirement; no
  non-Linux fail-closed envelope; same-UID concurrent parent-directory
  swap-and-restore on macOS documented as out-of-scope residual risk (not
  claimed impossible, macOS fully supported); no raw card/blocks/HTML
  injection; no secret/raw path/content leak; configured secrets are scrubbed
  before built-in generic regexes in every domain; structured URL preservation
  only for explicit URL fields or valid http(s) URL values with userinfo/
  sensitive query/sensitive `#fragment` stripping and nested redirect param
  sanitization, full free-text fallback otherwise, `$schema` structural values
  not blanket-redacted; bounded resources (file bytes/depth/entries/files/
  fields/blocks/leafs/outputs); linear scans; malformed/fuzz inputs return
  structured errors without hang/crash; deterministic repeated behavior. No raw
  untrusted input keys are echoed in diagnostics.
- Loader validates `O_NOFOLLOW`/`O_NONBLOCK` availability; if unavailable on an
  unsupported platform, fails closed `TEMPLATE_PATH_UNSAFE` per REQ-STL-010
  rather than dropping flags (never on macOS/Linux where both exist).

### REQ-STL-022 — Backward compatibility, packaging & Phase 0 discipline

- `pr-review` compile results, blocks, cards, schema, reference JSON, defaults,
  and existing tests remain compatible except intentional built-in/available
  template list expectation updates (`pr-review` + two new built-ins),
  additive `source` descriptor field / `.code` duplicate error, and the shared
  domain-separated sanitization policy: clean inputs (including valid
  `pr.url`/`review.url`, encoded block URLs, schema `$schema`, reference JSON,
  ordinary outputs with `secrets:[]` or unrelated secrets) remain
  byte-identical, while configured secrets/unsafe credentials or query/fragment
  tokens are scrubbed before validation/output per REQ-STL-019, and
  invalid/non-http(s) `url`/`*_url` values fall back to full free-text
  sanitization. `pr-review` exports and `TemplateValidationError` remain
  unchanged.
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
| AC-01 | `contract-change` required evidence, source alias precedence, self-healing `missing[]`, defaults/options, protocol mapping, subject binding, schema/minimal example, validation errors, non-mutation/determinism, assert helper/shared error pass tests | REQ-STL-001, REQ-STL-021 | S1-T0, S1-T1 |
| AC-02 | `contract-change` optional fields/bounds/controls/CRLF→LF/chunking, block order/content, card assembly, overflow fail-closed, scrub-before-validate and full output/payload sanitization with active secrets pass tests | REQ-STL-001, REQ-STL-019, REQ-STL-020, REQ-STL-021 | S1-T0, S1-T1 |
| AC-03 | `tech-decision` required/alternatives validation, duplicate-name exact `DUPLICATE_ALTERNATIVE_NAME` error and mismatch self-healing, defaults/options, protocol mapping, subject conditional revision, schema/minimal example pass tests | REQ-STL-002 | S1-T0, S1-T2 |
| AC-04 | `tech-decision` comparison table/callouts/blocks/card/header/chunking, table overflow fail-closed, controls/CRLF→LF/non-mutation/determinism, scrub-before-validate/output/payload sanitization pass tests | REQ-STL-002, REQ-STL-019, REQ-STL-020, REQ-STL-021 | S1-T0, S1-T2 |
| AC-05 | Domain-separated sanitizer module + `pr-review` compatibility wiring: exports/ordinary output/schema/reference JSON byte-identical with `secrets:[]` or unrelated secrets; valid `pr.url` fixture preserved; `getSchema().json_schema.$schema` exact and schema minimal example compiles; configured-first order (spaces secret overlapping built-in), URL userinfo/sensitive query/sensitive `#fragment` stripping (structured + free text), nested redirect param sanitization and non-URL `url`/`*_url` full free-text fallback pass tests; registry exposes frozen `BUILTIN_TEMPLATE_NAMES` sorted list, retrieval/compile; duplicate protection `TEMPLATE_NAME_CONFLICT` additive; base catalog helpers work | REQ-STL-003, REQ-STL-018, REQ-STL-019 | S1-T0, S1-T3, S2-T4 |
| AC-06 | CLI `--list-templates` pretty JSON sorted descriptors (builtins), no creds/network; `--schema` for all 3 builtins; compile/send/dry-run works including `pr-review` active-secret sanitization; unknown available list sorted; usage/mode errors exit 2; existing modes unchanged | REQ-STL-004, REQ-STL-015, REQ-STL-019, REQ-STL-022 | S1-T0, S1-T3 |
| AC-07 | MCP 9 tool names/input schemas unchanged; descriptors include `source` builtin/custom; built-in schema/compile including `pr-review` sanitize all outputs/errors with active secrets; unknown template available list updated; error shapes preserved | REQ-STL-005, REQ-STL-016, REQ-STL-019, REQ-STL-022 | S1-T0, S1-T3 |
| AC-08 | Skill references for both new templates deep-equal runtime schema with newline; `pr-review`/blocks references unchanged (including `$schema` and clean URL fixtures); SKILL 35–50 lines with required tokens; examples parse+compile; existing drift tests updated/pass | REQ-STL-006, REQ-STL-007 | S1-T4, S2-T7 |
| AC-09 | Strict JSON parser rejects invalid syntax/trailing/comments/duplicates/depth/forbidden keys/unpaired surrogates, returns null-proto output, no prototype pollution, safe paths, no throws/code exec; loader fatal UTF-8/BOM and parser failure mapping verified | REQ-STL-009 | S2-T1, S2-T3 |
| AC-10 | Declarative v1 validator accepts valid definition and rejects unsupported version/unknown/missing/bad field/option/when/block/placeholder/example/forbidden/reserved keys with exact detail codes; per-kind options/allow_input, raw template/placeholder limits, domain-separated static declaration scrubbing (configured-first; clean harmless URLs/schema literals preserved; sensitive fragment/nested redirect stripped; arbitrary non-URL `url`/`*_url` value `token=literal-secret` redacted and never leaked in stored example/schema/declaration view) and exact `INVALID_EXAMPLE` behavior verified | REQ-STL-008, REQ-STL-018, REQ-STL-021 | S2-T2, S2-T4 |
| AC-11 | Cross-platform loader (macOS primary + Linux natively, no Linux-only gate/`/proc/self/fd`/non-Linux fail-closed envelope): explicit file + sorted dir basic loads, counts/order/sources, empty dir, both combined, minimal-example compile gate, valid templates frozen/sorted, no global mutation; zero sources returns empty success without path access; `O_NOFOLLOW`/`O_NONBLOCK` required, no `O_CLOEXEC`/`O_DIRECTORY` requirement | REQ-STL-010 | S2-T3 |
| AC-12 | Loader filesystem safety/limits (cross-platform macOS + Linux): canonical root via `realpathSync` + `lstatSync` rejects leaf/intermediate/entry/candidate symlinks, symlink loops, `..`/path escape, non-string/NUL/C0; leaf/candidate single `fs.openSync(resolvedPath, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)`, `fstatSync(fd).isFile()`+size cap, fd-only 64 KiB bounded read/re-`fstat`/close, no `readFileSync(path)`/reopen; FIFO/device/socket/directory named `*.json`, size cap boundary+1, dir entry+file caps, UTF-8/BOM/parser mapping, atomic fail-fast zero templates; directory enumeration direct entries via canonical root sorted basenames; observable fail-closed swap attempts; honest local single-user threat model documents macOS same-UID parent swap-and-restore as out-of-scope residual risk (no impossible atomic guarantee test); diagnostics sanitized/no paths/secrets | REQ-STL-010, REQ-STL-019, REQ-STL-021 | S2-T3 |
| AC-13 | External compilation single-pass non-recursive interpolation (no re-expansion, `$&` literals, no amplification), pre-join saturated budgets/raw template/placeholder/list-max-20/input/render caps fail-closed, string_list/when_field/optional/divider/image/static options/subject behavior, static structural rules, no actions/table/nesting/raw blocks | REQ-STL-008, REQ-STL-011, REQ-STL-013, REQ-STL-021 | S2-T2 |
| AC-14 | External compile emits normalized DecisionRequest/blocks/elements/Card 2.0 passing existing validators with per-kind options/allow_input rules aligned to `validateDecisionRequest`/`hitl-card`; schema/example deep copies/domain-aware scrub; `$schema` exact and minimal example still compiles; input/output self-healing error envelopes; forbidden/reserved keys rejected at all depths; protocol/output bound errors structured; malformed input no throws | REQ-STL-011, REQ-STL-012, REQ-STL-008, REQ-STL-019, REQ-STL-021 | S2-T2 |
| AC-15 | Domain-separated secret scrubbing across static descriptors/schema/example/options/literals/compile inputs and all rendered leaves/errors/loader diagnostics/CLI stdout+stderr/MCP startup+tools/dry-run+live-send/card/default options for external and built-in including `pr-review` with active CLI/MCP/API secrets and format variants: configured secrets (including spaces/encoded variants) scrubbed FIRST before built-in regexes (no fragment leak); clean `pr.url`/`diff_url`/`contract.url`/`decision.url`/`$schema`/schema examples/shareable URLs preserved; URL-domain fields/valid http(s) values strip userinfo/sensitive query/sensitive `#fragment` tokens/configured secrets cleanly and recursively sanitize nested http(s) redirect params; arbitrary non-URL values in `url`/`*_url` fields fall back to full free-text pipeline; free-text/diagnostic built-in redaction limited to declared free text/diagnostics; scrub-before-validate; secret never leaks or alters valid clean validation invisibly | REQ-STL-019 | S1-T0, S1-T1, S1-T2, S1-T3, S2-T2, S2-T3, S2-T5, S2-T6, S2-T7 |
| AC-16 | Locked C0/C1 matrix: multiline CRLF/CR→LF then disallowed rejection, single-line/list/title/subject/markdown/static rules, outward payload domain-aware preserve tab/LF replace disallowed, diagnostics single-line all C0/C1→space ≤300, structured errors no silent stripping, no protocol/card bypass; covers built-in/pr-review/external/CLI/MCP | REQ-STL-020 | S1-T0, S1-T1, S1-T2, S1-T3, S2-T2, S2-T3, S2-T5, S2-T6, S2-T7 |
| AC-17 | CLI external flags/env/precedence/combined order/repeated-flag last-wins/missing or empty value UsageError/mode guards/env ignored non-template/no fs reads on forbidden flags; external descriptors in list/schema/compile dry-run/send; per-invocation catalog isolation | REQ-STL-014, REQ-STL-018 | S2-T5 |
| AC-18 | CLI loader failure compact JSON stdout + scrubbed stderr line + exit 2 on macOS and Linux (positive external CLI loading works natively on both; no non-Linux fail-closed envelope); list/schema success pretty JSON exit 0; compile errors existing envelopes; unknown available includes external; all template payloads/errors/diagnostics domain-sanitized configured-first for active secrets; no creds/network on failure | REQ-STL-015, REQ-STL-018, REQ-STL-019, REQ-STL-020, REQ-STL-021 | S2-T5 |
| AC-19 | MCP programmatic/env external config + precedence, isolated per-server catalog, descriptors/schema/compile/dry-run/live send external and built-in (`pr-review`) domain-sanitized configured-first with active secrets under existing envelopes, 9 tools/input schemas unchanged | REQ-STL-016, REQ-STL-018, REQ-STL-019, REQ-STL-022 | S2-T6 |
| AC-20 | MCP failure throws `ExternalTemplateLoadError` exact fields/scrubbed, no server/partial catalog; `runMcpStdio` stderr only/exit 1 no stdout; no per-tool path args/new tools; `bin/agent-lark-mcp.mjs` unchanged verified | REQ-STL-017, REQ-STL-019, REQ-STL-021 | S2-T6 |
| AC-21 | Collision policy: external vs builtin/registered/duplicate-in-load/all-or-nothing `TEMPLATE_NAME_CONFLICT` zero templates; catalog direct misuse throws structured; snapshots/isolation; built-ins never shadowed | REQ-STL-018, REQ-STL-003 | S2-T4 |
| AC-22 | Backward compatibility: `pr-review` exports/ordinary behavior/schema/reference/valid URLs/`$schema` byte-compatible with shared domain sanitization (secrets:[] byte-equality), raw/lifecycle/receipt/store/protocol unchanged, no dependency/version changes, package pack 0 `specs/`, only documented intentional list/descriptor/error-code updates; full existing suite passes | REQ-STL-022 | S1-T0, S1-T1..S1-T5, S2-T8 |
| AC-23 | Security source audit and adversarial payload tests: no eval/Function/import/require/vm/child_process/user RegExp; sanitizer domain separation, configured-first overlap regression, fragment/nested-redirect/non-URL fallback tests; loader source audit proves `realpathSync` root canonicalization + `lstatSync` symlink checks + single `O_RDONLY|O_NOFOLLOW|O_NONBLOCK` open + `fstatSync` isFile/size + fd-only bounded read/re-`fstat`/close, no `readFileSync(path)`/reopen, no Linux-only platform gate/`/proc/self/fd`/`O_CLOEXEC`/`O_DIRECTORY`; honest threat model residual risk documented, no impossible race claim; prototype pollution clean at all levels; no raw cards/HTML/unknown block keys; bounded linear handling/no amplification; no file/pipe hangs | REQ-STL-021, REQ-STL-013, REQ-STL-019, REQ-STL-010 | S2-T1..S2-T7, S1-T0 |
| AC-24 | Error model exactness across definition/parser/loader/compile/CLI/MCP (`missing`/`errors` shapes, detail_code, loader category codes, `ExternalTemplateLoadError`, catalog error, env/usage errors, forbidden/unknown/reserved keys, duplicate alternative, minimal example wrapper); no raw OS/JSON/Blocks exceptions; all diagnostics sanitized | REQ-STL-021, REQ-STL-012 | S2-T1..S2-T6, S1-T1, S1-T2 |
| AC-25 | Determinism/idempotence/non-mutation: repeated loads/lists/compiles stable sorted; definitions/inputs/registries/secrets not mutated; schema/example/descriptor deep copies mutation-safe | REQ-STL-021, REQ-STL-011 | S2-T1..S2-T4, S1-T0..S1-T3 |
| AC-26 | Slice 2 docs/Skill sync: README/protocol/CHANGELOG (`[Unreleased]`) cover external v1 format, flags/env, precedence, limits, security sanitization/TOCTOU, collision/error codes, examples; SKILL includes external tokens and stays 35–50 lines; references drift pass | REQ-STL-007, REQ-STL-006 | S2-T7 |
| AC-27 | Robustness/fuzz: malformed/over-bound JSON/definitions/inputs/paths return structured errors without crash/hang/leak within caps; placeholder scanner linear; deep nesting bounded; Unicode/surrogate edge cases handled | REQ-STL-021, REQ-STL-009 | S2-T1..S2-T3, S2-T7 |
| AC-28 | Process gates: only Phase 0 capsule in this PR (6 files, zero prod changes, registry hash unchanged); Slice 2 starts only after Slice 1 S1-T1..S1-T5 complete with green verification; each slice TDD RED→GREEN, full `npm test`, `npm run check:leaks`, pack dry-run, code/security review satisfied; no implementation before Gate 1 approval | REQ-STL-022 | Phase 0 evidence, S1-T0..S1-T5, S2-T8 |

## 4. Scope

### In scope

- Slice 1: shared template sanitization module `src/templates/sanitize.mjs`,
  `pr-review` compatibility wiring (shared sanitizer/optional context; exports,
  ordinary output, schema and reference JSON unchanged), `contract-change` and
  `tech-decision` built-in modules, registry exposure, CLI discovery/schema/
  template modes, MCP descriptors/schema/send integration, Skill references +
  progressive disclosure, examples, README/protocol/CHANGELOG updates, tests.
- Slice 2: declarative external template format v1 validation/compilation,
  strict JSON parser, descriptor-based safe filesystem loader, catalog overlay/
  collision isolation, CLI flags/env integration and output/exit mapping, MCP
  construction-time options/env integration and fail-closed startup, complete
  secret scrubbing, C0/C1 normalization, Skill/docs/CHANGELOG sync, adversarial
  security/robustness tests (including shared sanitizer extensions/tests).
- Phase 0 (this PR): only the six-file feature capsule, DRAFT contract, baseline
  and boundary evidence, and opening a Ready (non-draft) PR for human Gate 1
  review without approving/merging.

### Out of scope (non-goals)

- No behavior changes to `pr-review` compile results, blocks, cards, schema,
  reference JSON or defaults beyond shared secret/control sanitization applied
  before validation/emission and optional `{secrets}` context; its module is
  wired only to the shared sanitizer (no template redesign). No new built-in
  templates beyond the two specified; no UI/renderer/Card 2.0 changes.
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
- External declarative JSON templates load natively on **both macOS (primary
  local host) and Linux** in Node.js (`node:fs` built-ins, `TextDecoder`, JSON
  draft 2020-12 schemas, ESM modules; repository uses `node --test` via
  `npm test`). Cross-platform open contract: canonicalize configured root via
  `realpathSync`, reject `..`/path escape/user symlinks along relative
  segments via `lstatSync`, open leaf/candidate once with
  `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`, verify via
  `fstatSync(fd)` (`isFile()`, `size <= MAX_TEMPLATE_FILE_BYTES`), read strictly
  from that opened fd bounded (never reopen by path). `O_NOFOLLOW`/`O_NONBLOCK`
  are required; no Linux-only gate, no `/proc/self/fd` dependency, no
  `O_CLOEXEC`/`O_DIRECTORY` requirement, no non-Linux fail-closed envelope.
  Honest local single-user threat model (locked in ADR-STL-010/design §9.3/
  §11): defends path traversal, symlinks escaping configured root, symlink
  loops, non-regular files (FIFO/device/socket), oversized files, prototype
  pollution, code execution, secret leakage; same-UID concurrent attacker
  parent-directory swap-and-restore on macOS (Node lacks `openat(2)` bindings)
  is explicitly out-of-scope residual risk — not claimed impossible and does
  not disable macOS.
- Existing `pr-review` helpers/patterns (validation error conventions, blocks/
  card rendering, scrubbing) are authoritative; `TemplateValidationError` and
  domain-separated sanitization are exported/reused so all templates follow one
  policy while `pr-review` exports/ordinary output/reference schema/valid URL
  fixtures/`$schema` remain byte-compatible.
- External templates are operator-supplied trusted-path configuration, but
  their file contents are untrusted input and validated fail-closed; user
  symlinks along relative segments from the canonical root are rejected;
  system ancestor canonicalization (e.g. macOS `/var` -> `/private/var`) is
  allowed; paths in MCP are not model-controlled.
- Filesystem tests: positive loader tests (explicit file, sorted dir,
  traversal/symlink/FIFO/oversize fail-closed, single-open/fd-only read source
  audit) run natively on both macOS (primary host) and Linux in temporary
  directories; parser/validator/compiler/sanitizer tests run cross-platform.
  Slice 2 acceptance evidence records both platforms (no Linux-only runner
  requirement); tests assert observable fail-closed conditions and do not
  assert an impossible atomic guarantee against same-UID parent swap on macOS.

## 5. Write Scope Declaration

- **Allowed Write Scope**: `specs/features/scene-templates-and-external-loader/00-context.md`, `specs/features/scene-templates-and-external-loader/01-decisions.md`, `specs/features/scene-templates-and-external-loader/02-design.md`, `specs/features/scene-templates-and-external-loader/03-tasks.md`, `specs/features/scene-templates-and-external-loader/04-contract.md`, `specs/features/scene-templates-and-external-loader/05-evidence.md`, `src/templates/sanitize.mjs`, `src/templates/pr-review.mjs`, `src/templates/contract-change.mjs`, `src/templates/tech-decision.mjs`, `src/templates/index.mjs`, `src/templates/strict-json.mjs`, `src/templates/external-template.mjs`, `src/templates/external-loader.mjs`, `src/index.mjs`, `src/decision-send.mjs`, `src/mcp-server.mjs`, `bin/agent-lark-mcp.mjs`, `skills/agent-lark-ui/SKILL.md`, `skills/agent-lark-ui/references/contract-change.json`, `skills/agent-lark-ui/references/tech-decision.json`, `examples/contract-change-request.json`, `examples/tech-decision-request.json`, `README.md`, `docs/protocol.md`, `CHANGELOG.md`, `test/template-sanitization.test.mjs`, `test/contract-change-template.test.mjs`, `test/tech-decision-template.test.mjs`, `test/strict-json.test.mjs`, `test/external-template-format.test.mjs`, `test/external-template-compile.test.mjs`, `test/external-loader.test.mjs`, `test/template-registry.test.mjs`, `test/template-catalog.test.mjs`, `test/cli-external-template.test.mjs`, `test/mcp-external-template.test.mjs`, `test/security-external-template.test.mjs`, `test/examples.test.mjs`, `test/cli-template.test.mjs`, `test/mcp-server.test.mjs`, `test/skill-drift.test.mjs`

Scope notes (not part of the scope token list): Phase 0 (this PR) must only add
the first six `specs/...` files and must not touch any other path. Slice 1 must
only add/touch the shared sanitizer/pr-review compatibility, built-in template,
registry/CLI/MCP/Skill/examples/docs/test paths listed; `pr-review.mjs` is
changed only for shared sanitizer/optional-context wiring (S1-T0) and receives
no Slice 2 edits; Slice 2 must only add/touch the external loader/strict-json/
external-template/catalog/CLI/MCP/docs/Skill/test paths listed plus shared
sanitizer extensions/tests if required. Files not listed (including
`src/hitl-*.mjs`, `package.json`, `package-lock.json`,
`skills/agent-lark-ui/references/pr-review.json`, and
`~/.loopx/registry.global.json`) must remain unchanged throughout. Any
implementation-time need to change an unlisted file requires a contract
revision before editing. `bin/agent-lark-mcp.mjs` is verify-only and must
remain unchanged; S2-T6 verifies its existing non-zero exit propagation and
adds no edit.

## 6. Interface Contracts

### 6.1 Built-in template objects & compile results

- Each built-in is a frozen object
  `{name, version:"1.0", description, validate(input, context?), compile(input, context?), getSchema(context?)}`.
  `context` is optional `{secrets?: string[]}`; invalid/non-array secrets
  normalize to `[]`, and no context/secrets are retained. `getSchema(context?)`
  returns a deep copy
  `{template, schema_version:"1.0", json_schema, minimal_example}` sanitized
  with active secrets.
- `validate`/`compile` success: `validate` returns
  `{ok:true, template, schema_version:"1.0"}` (built-ins omit `source` per
  existing convention); `compile` returns
  `{ok:true, template, schema_version:"1.0", request, blocks, elements, card}`
  (external `compile` adds `source:"external"`; built-ins omit `source`). All
  outputs pass domain-aware sanitization before return per REQ-STL-019.
- Failure: `{ok:false, code:"MISSING_REQUIRED_EVIDENCE"|"INVALID_TEMPLATE_INPUT"|"TEMPLATE_COMPILE_ERROR", template, missing:[{field,why,hint}], errors:[{field,code,why,hint}]}`
  matching `pr-review` envelopes (missing/errors arrays present per existing
  convention; `TEMPLATE_COMPILE_ERROR` is structured/scrubbed per REQ-STL-021).
- Assert helpers `assertValidContractChangeInput` and
  `assertValidTechDecisionInput` are exact public exports and throw the same
  shared `TemplateValidationError` class imported from `pr-review` carrying
  `.result` on failure, returning the validation result on success.
  `TemplateValidationError` remains exported from `pr-review` and is reused by
  all built-ins.
- Card shape:
  `{schema:"2.0", config:{wide_screen_mode:true,update_multi:true}, header:{title:{tag:"plain_text", content:<≤200>}, template:<headerTemplateFor(request)>}, body:{elements:<renderBlocksToElements(blocks)>}}`.

### 6.2 External definition & loader API

- `validateExternalTemplateDefinition(raw, {secrets?}={})` → definition
  validation envelope subject to REQ-STL-008/021 (direct validator returns
  `{ok:false, code:"INVALID_EXTERNAL_TEMPLATE", template, errors:[{field,code,
  why,hint}]}` with detail codes in `.code`).
- `buildExternalTemplate(definition, {secrets?}={})` → validates/builds the
  sanitized declaration view and returns a frozen external template object
  `{name, version, description, source:"external", template_schema_version:"1.0",
  validate(input, context?), compile(input, context?), getSchema(context?)}`
  with scrubbed prebuilt schema/example and no retained secrets. Building
  requires the scrubbed `minimal_example` to compile; on compile failure it
  throws shared `TemplateValidationError` whose `.result` is
  `{ok:false, code:"INVALID_EXTERNAL_TEMPLATE", template, errors:[{field:"minimal_example",
  code:"INVALID_EXAMPLE", why:"minimal_example did not compile (<compile code>)",
  hint:"Fix minimal_example so it compiles against this template."}]}` (no raw
  values). The loader catches this and wraps the entry with loader fields
  `{code:"INVALID_EXTERNAL_TEMPLATE", source, basename, field:"minimal_example",
  detail_code:"INVALID_EXAMPLE", why, hint}` per REQ-STL-010/021.
- `loadExternalTemplates({file?, dir?, env?, secrets?}={})` → success
  `{ok:true,templates:[...sorted,frozen],sources:{file_count,dir_count}}` or
  failure `{ok:false,code,errors:[{code,source,basename?,field?,detail_code?,
  why,hint}]}` per REQ-STL-010/021; works natively on macOS and Linux with
  cross-platform canonical-root/`lstatSync`/single `O_RDONLY|O_NOFOLLOW|
  O_NONBLOCK` open/`fstatSync`/fd-only read contract (no `/proc/self/fd`, no
  non-Linux fail-closed envelope); zero configured sources returns empty
  success without path access. Never mutates global registry or throws
  expected errors.
- `createTemplateCatalog({external=[]}={})` → frozen catalog
  `{listTemplates(), getTemplate(name), listTemplateDescriptors(context?),
  compileTemplate(name, input, context?)}` per REQ-STL-018. Descriptors
  `{name, version, description, source}` with source
  `builtin|custom|external`, sorted by name, sanitized with context secrets.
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
  Repeated `--template-file` or `--templates-dir` take the LAST occurrence
  (matching the existing value-flag parser); a missing value (end of argv or
  next token starting `--`) or empty value is a `UsageError` exit 2 with no
  fs reads.
- All CLI template output payloads (list/schema/dry-run/send result/errors/
  loader failure JSON) are domain-aware sanitized for every template (built-in
  including `pr-review`, and external) with active configured secrets before
  stdout (configured-first; clean harmless URLs and `$schema` preserved;
  explicit URL fields/valid http(s) `url`/`*_url` values strip userinfo/
  sensitive query/sensitive `#fragment` tokens and sanitize nested redirect
  params; non-URL `url`/`*_url` values fall back to full free-text); every
  stderr diagnostic is
  single-line sanitized per REQ-STL-019/020.
- Help documents new flags/modes without breaking existing help assertions.

### 6.4 MCP contract

- Tools unchanged (9): `list_decision_templates`,
  `get_decision_template_schema`, `get_ui_blocks_schema`, `send_decision_card`,
  `invalidate_decision_card`, `cancel_decision_card`, `mark_decision_applied`,
  `mark_decision_failed`, `get_decision_status`; input schemas unchanged; no
  path/reload arguments.
- `list_decision_templates` emits sorted descriptors with `source`, sanitized
  with active secrets; `get_decision_template_schema`, `compile`/dry-run/live
  send results and all tool error payloads are domain-aware sanitized per
  REQ-STL-019 across ALL templates (built-ins including `pr-review`, and
  external) with active secrets before returning (configured-first; clean
  harmless URLs and `$schema` preserved; explicit URL fields/valid http(s)
  `url`/`*_url` values strip userinfo/sensitive query/sensitive `#fragment`
  tokens and sanitize nested redirect params; non-URL `url`/`*_url` values
  fall back to full free-text); schema/send use per-server catalog and
  compile errors keep the existing tool error envelope (fail-closed
  `TEMPLATE_COMPILE_ERROR` if post-sanitize bounds fail). No raw secret or
  control bypass reaches MCP output.
- Construction: explicit `templateFile`/`templatesDir` options > env
  `AGENT_LARK_TEMPLATES_DIR` from `serverOptions.env ?? process.env`; failure
  throws `ExternalTemplateLoadError` (`.code = "EXTERNAL_TEMPLATE_LOAD_ERROR"`,
  `.cause_code = loader code`, `.errors`, scrubbed `.message`), no server
  object/partial catalog.
- `runMcpStdio` construction failure: one scrubbed single-line stderr
  diagnostic, zero stdout bytes, return `1`; `bin/agent-lark-mcp.mjs` is
  verify-only and unchanged — tests confirm it already exits non-zero on
  `runMcpStdio` returning `1`; success path unchanged.

## 7. Verification Plan

### 7.1 Phase 0 verification (this PR; zero production code)

| Check | Command | Expected |
|---|---|---|
| Scope diff (exactly 6 files) | `git diff --name-only origin/main...HEAD` | 6 paths under `specs/features/scene-templates-and-external-loader/` only |
| Baseline test suite | `npm test` | 549 pass / 0 fail (exit 0) |
| Leak scan | `npm run check:leaks` | 0 findings (110 files scanned/tracked baseline) |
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
- Security/adversarial verification: design §11 checklist (cross-platform
  macOS + Linux loader: canonical-root/`lstatSync` symlink/path escape,
  symlink loops, FIFO/non-regular/directory, size/depth/count limits,
  single-open/`fstat`/fd-only read source audit, observable fail-closed swap
  attempts; honest local single-user threat model with macOS same-UID parent
  swap-and-restore documented as out-of-scope residual risk and no impossible
  guarantee test; URL userinfo/sensitive query/sensitive `#fragment` stripping,
  nested redirect param sanitization, non-URL `url`/`*_url` full free-text
  fallback; prototype pollution, duplicate JSON keys, injection/re-expansion,
  configured-first secret scrubbing variants with `$schema` domain preservation
  and configured-secret overlap regression across CLI/MCP/loader/schema, C0/C1
  matrix, raw card escape, no code-exec source audit, bounded linear behavior)
  plus code/security review. Positive external loader tests and Slice 2
  acceptance evidence run natively on macOS (primary host) and Linux (no
  Linux-only runner requirement; no non-Linux fail-closed envelope).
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
   - `S1-T0` (shared sanitizer module + `pr-review` optional-context wiring)
     runs first; `S1-T1` (`contract-change`) and `S1-T2` (`tech-decision`)
     depend on `S1-T0` and may run in parallel after approval.
   - `S1-T3` (registry/catalog foundation, CLI/MCP discovery/schema/compile)
     depends on `S1-T0` + `S1-T1` + `S1-T2`.
   - `S1-T4` (Skill references/SKILL/examples/docs) depends on `S1-T0..S1-T3`.
   - `S1-T5` (Slice 1 verification/review gate) depends on `S1-T0..S1-T4`.
3. **Slice 2** (starts ONLY after Slice 1 `S1-T1..S1-T5` are complete with
   full Slice 1 verification green; no earlier parallel-start exception):
   - `S2-T1` (strict JSON parser) → `S2-T2` (external format validator/compiler)
     → `S2-T3` (safe loader) → `S2-T4` (catalog/collision integration).
   - `S2-T5` (CLI external) and `S2-T6` (MCP external) depend on `S2-T3` +
     `S2-T4`; may run in parallel.
   - `S2-T7` (security tests/docs/Skill/exports) depends on `S2-T1..S2-T6`.
   - `S2-T8` (Slice 2 verification/security review) depends on `S2-T7`.
4. **Release/merge**: each slice reviewed/merged per LoopX gates; no release or
   LoopX registry update is authorized by this Phase 0 contract.

## 9. Risks, mitigations & Gate 1 approval points

- **Security regressions in external loader** (path traversal/symlink escape/
  symlink loops/non-regular/size/prototype/secret leaks/amplification):
  mitigated by strict JSON parser, cross-platform canonical root via
  `realpathSync` + `lstatSync` symlink rejection along relative segments,
  single `fs.openSync(resolvedPath, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` leaf/
  candidate open with `fstatSync` isFile/size and fd-only bounded reads
  without reopen-by-path, pre-join saturated size budgets, catalog collision
  checks, configured-first domain-separated sanitization (URL domain only for
  explicit/valid http(s) URLs with userinfo/sensitive query/sensitive
  `#fragment` stripping + nested redirect sanitization, full free-text
  fallback for non-URL values), C0/C1 matrices, and adversarial AC tests/
  design §11; reviewers should scrutinize all error paths.
- **Brittle exhaustive tests** (existing tests assert template lists/descriptors
  /9 tools): intentional expectation updates are limited to sorted available
  template names, descriptor `source`, domain-sanitizer compatibility tests and
  documented Skill/help tokens; all other test changes require justification
  and review.
- **Platform support contract** (external loader is cross-platform macOS +
  Linux): declarative JSON templates must work natively on both macOS (primary
  local host) and Linux; no Linux-only gate, no `/proc/self/fd` dependency, no
  `O_CLOEXEC`/`O_DIRECTORY` requirement, no non-Linux fail-closed envelope.
  Honest local single-user threat model: same-UID concurrent attacker
  parent-directory swap-and-restore on macOS (Node lacks `openat(2)` bindings)
  is explicitly out-of-scope residual risk, documented rather than claimed
  impossible; macOS remains fully supported. Positive loader evidence is
  produced on both macOS and Linux.
- **Error message drift vs `pr-review` conventions**: AC-24/S1 tasks lock exact
  envelopes; reviewers should confirm built-in self-healing hints and
  CLI/MCP mappings match existing patterns without leaking values.
- **Template output bounds vs rich evidence** (including interpolation
  amplification): overload fails closed with structured errors before
  allocation/join or truncation; examples/tests demonstrate valid bounds and
  error hints.
- **Sanitizer domain boundaries**: configured-first scrub plus explicit
  free-text/structured-URL/schema-literal/diagnostic domains prevent built-in
  regexes from fragmenting configured secrets or redacting valid
  `pr.url`/`diff_url`/`$schema` values; URL-domain preservation applies ONLY to
  explicit schema-confirmed URL fields or values parsing as valid
  `http://`/`https://` URLs and strips userinfo/sensitive query/sensitive
  `#fragment` (nested redirect params recursively); any non-URL value
  (including arbitrary external `url`/`*_url`) falls back to full free-text
  pipeline so `token=literal-secret` is redacted. Tests lock the clean fixture,
  `$schema`, schema-example compile, spaces-in-secret overlap, fragment/nested
  redirect, and non-URL fallback cases. Reviewers should reject any blanket
  `redactSensitiveText`/URL regex over valid structured URL/schema fields or
  any URL-domain shortcut that skips the free-text fallback.
- **Gate 1 approval points**: human reviewer confirms the locked external v1
  scope (string/string_list only, declarative blocks list), cross-platform
  macOS + Linux loader contract with honest local single-user threat model
  (macOS same-UID parent-directory swap-and-restore documented as
  out-of-scope residual risk), fixed Chinese labels for default options, exact
  error codes/shapes, domain-separated sanitizer/`pr-review` compatibility
  wiring (fragment stripping, valid-http(s)-only URL domain, full free-text
  fallback for non-URL values), descriptor `source` additive contract, and
  Slice 2 sequencing before implementation.
