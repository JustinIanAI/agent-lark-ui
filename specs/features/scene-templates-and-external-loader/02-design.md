# 02 — Technical Design

- **Feature**: `scene-templates-and-external-loader`
- **Status**: DRAFT (design for Slice 1 + Slice 2, pending Gate 1 approval)
- **Anchors**: `REQ-STL-001..022`, `ADR-STL-001..015`

## 1. Architecture overview

```
Built-in scene template path (Slice 1) — single source of truth per template
  input JSON (CLI --request / MCP input)
    └─ template.compile(input)
         ├─ validate required/optional evidence with bounded checks
         │    └─ missing/invalid required → MISSING_REQUIRED_EVIDENCE {missing:[{field,why,hint}]}
         │    └─ optional/unknown errors   → INVALID_TEMPLATE_INPUT
         ├─ build normalized candidate DecisionRequest
         │    └─ validateDecisionRequest(candidate) → normalized request
         ├─ build safe blocks[] (summary/callout/table/collapsible/image/divider/actions)
         │    └─ renderBlocksToElements(blocks) → validated Card 2.0 elements
         └─ build Card 2.0 (shared config + headerTemplateFor)
    └─ existing CLI/MCP send path registers request + renders/sends card

Registry discovery & docs (Slice 1)
  src/templates/index.mjs
    ├─ registers pr-review (unchanged), contract-change, tech-decision
    ├─ getTemplate/listTemplates/compileTemplate (global registry)
    └─ BUILTIN_TEMPLATE_NAMES = ['contract-change','pr-review','tech-decision']
  CLI: --list-templates, --template <name> --schema, --template <name> --request ...
  MCP: list_decision_templates, get_decision_template_schema, send_decision_card
  Skill: references/{contract-change,tech-decision}.json drift-locked to getSchema()

External declarative template path (Slice 2) — zero code execution
  CLI --template-file/--templates-dir/AGENT_LARK_TEMPLATES_DIR
  MCP createMcpServer({ templateFile, templatesDir }) or env AGENT_LARK_TEMPLATES_DIR
    └─ loadExternalTemplates({ file, dir, env, secrets })
         1. resolve explicit file/dir or env dir (explicit overrides env)
         2. safe filesystem read:
            reject symlink roots/final components, O_NOFOLLOW|O_NONBLOCK,
            fstat regular file, bounded size/count/entries, realpath containment,
            bounded read, fatal UTF-8 decode, reject BOM
         3. parseStrictJson(text, { maxDepth: 32 })
            linear recursive-descent; no duplicate keys; no __proto__/constructor/
            prototype; no unpaired surrogates; null-prototype objects/arrays
         4. validateExternalTemplateDefinition(raw, { secrets })
            allowlisted keys/types/enums/bounds/controls/placeholders/when_field/
            blocks/options/subject; parse template strings into immutable tokens
         5. buildExternalTemplate(definition, { secrets })
            frozen template {name,version,description,source:'external',
            validate,compile,getSchema}; compile-check minimal_example ok:true
         6. collision check: external names vs reserved built-ins + base registry
            + duplicate externals → TEMPLATE_NAME_CONFLICT
         7. atomic return {ok:true, templates} or {ok:false, code, errors}; ZERO
            global registry mutation
    └─ createTemplateCatalog({ external: templates })
         per-invocation / per-MCP-server frozen overlay:
         listTemplates() sorted, getTemplate(name), listTemplateDescriptors()
         [{name,version,description,source}], compileTemplate(name,input,context)
    └─ CLI/MCP resolve/compile/list/schema through the catalog
         compile(input, { secrets }) → strict validation + single-pass
         interpolation + validateDecisionRequest + validateBlocks +
         renderBlocksToElements + Card 2.0
```

## 2. Module responsibilities

| Module | Slice | Changes |
|---|---|---|
| `src/templates/contract-change.mjs` | 1 | New single-source Gate 1 template: constants/defaults/options, validation with `MISSING_REQUIRED_EVIDENCE` / `INVALID_TEMPLATE_INPUT`, `compileContractChangeInput`, block/card assembly, JSON Schema + minimal example, `contractChangeTemplate`, `getContractChangeSchema` |
| `src/templates/tech-decision.mjs` | 1 | New single-source trade-off template: alternatives validation, recommended-option consistency, comparison table + callouts, JSON Schema + minimal example, `techDecisionTemplate`, `getTechDecisionSchema` |
| `src/templates/index.mjs` | 1 + 2 | Register both built-ins; export `BUILTIN_TEMPLATE_NAMES`; add `createTemplateCatalog({external})` overlay with collision defense, sorted descriptors, compile delegation; keep existing exports/behavior |
| `src/templates/strict-json.mjs` | 2 | New zero-dependency strict JSON parser: depth/duplicate-key/forbidden-key/unpaired-surrogate rejection, null-prototype output |
| `src/templates/external-template.mjs` | 2 | New declarative definition validation, template-string tokenization, single-pass interpolation compiler, input validation/scrubbing/normalization, schema + example generation, frozen external template object |
| `src/templates/external-loader.mjs` | 2 | New safe file/dir/env source resolution, filesystem safety checks/limits, atomic load, collision detection, `ExternalTemplateLoadError`, structured loader error envelopes |
| `src/index.mjs` | 1 + 2 | Export new template objects/functions/schemas/constants, catalog/loader/strict-json public APIs with distinct names |
| `src/decision-send.mjs` | 1 + 2 | CLI `--list-templates`, `--template-file`, `--templates-dir`, env fallback, catalog resolution for schema/compile, usage text, error mapping, scrubbed diagnostics |
| `src/mcp-server.mjs` | 2 | Startup external source options/env fail-closed load, per-server catalog, `source` descriptor field, external compile with active secrets, unsanitized/path-free errors, `runMcpStdio` startup failure handling; 9 tool names/schemas unchanged |
| `bin/agent-lark-mcp.mjs` | 2 (verify only) | Thin wrapper; exit code from `runMcpStdio` already propagates; change only if needed |
| `skills/agent-lark-ui/SKILL.md` | 1 + 2 | Progressive disclosure rows/routes/guardrails for built-in scene templates, `--list-templates`, external loader flags/env; keep 35–50 lines |
| `skills/agent-lark-ui/references/{contract-change,tech-decision}.json` | 1 | Generated, drift-locked `getSchema()` outputs |
| `examples/contract-change-request.json`, `examples/tech-decision-request.json` | 1 | Minimal compiling request examples |
| `README.md`, `docs/protocol.md`, `CHANGELOG.md` | 1 + 2 | Template usage/discovery (Slice 1); declarative JSON format, loader security/flags/MCP env/errors (Slice 2) |
| `test/*` | 1 + 2 | New/updated tests per `03-tasks.md` (existing template list expectations intentionally updated) |
| `specs/features/scene-templates-and-external-loader/*.md` | 0 | This 6-file capsule |

Constraints across all modules:

- Node.js built-ins only (`node:fs`, `node:path`, `node:buffer`/global
  `TextDecoder`, etc.); zero new dependencies; no network in template modes.
- No `import()`/`require()`/`eval`/`new Function`/`vm`/child process in
  template compilation or loader modules.
- `pr-review` module and its schema/reference/card output are untouched in
  behavior. `src/templates/index.mjs` only gains registrations and catalog
  helpers.
- No generic deep merge/spread of untrusted objects into prototypes; construct
  fresh allowlisted objects.

## 3. Shared template conventions (built-in modules)

All three built-in templates follow `pr-review.mjs` conventions:

| Concern | Convention |
|---|---|
| Module metadata | `*_TEMPLATE`, `*_SCHEMA_VERSION = '1.0'`, `DEFAULT_*_OPTIONS` frozen |
| Template object | Frozen `{ name, version, description, validate, compile, getSchema }`; `registerTemplate()` clones/freezes it; note `getTemplate(name).compile !== moduleTemplate.compile` because registry clones/wraps functions (existing test convention) |
| Validation result | `ok:true` success; failure `{ok:false, code:'MISSING_REQUIRED_EVIDENCE'|'INVALID_TEMPLATE_INPUT', template, missing:[{field,why,hint}], errors?:[{field,code,why,hint}]}` |
| Required failure mapping | Missing/blank/wrong-type/over-limit/control-invalid required evidence → `missing[]`; semantic required mismatch follows same self-healing pattern |
| Optional/unknown failure mapping | Optional malformed values, unknown fields, sparse arrays, protocol option errors → `errors[]` under `INVALID_TEMPLATE_INPUT` (or attached to `MISSING_REQUIRED_EVIDENCE` when required missing too, matching `pr-review`) |
| Input safety | Plain object check; no input mutation; unknown top-level keys rejected; dense arrays; control chars rejected via `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` (tab/LF/CR permitted in multiline text; protocol/field rules applied) |
| Options | Omit → template default options; explicit array validated via `agent_hitl_v1` rules (2–4 for approval, unique ids, non-blank labels, style enum) |
| DecisionRequest | `kind:'approval'`, `allow_input` default `false`, `source_bot`/`source_agent` alias, optional `goal_id`/`item_id`/`urgency`/`expires_at`, protocol-normalized via `validateDecisionRequest` |
| Card | `schema:'2.0'`, `config:{wide_screen_mode:true,update_multi:true}`, header title truncated ≤200, `template: headerTemplateFor(request)`, body `renderBlocksToElements(blocks)` |
| Blocks | Safe 7-type IR only; `actions` last with normalized request; chunk markdown at `MAX_BLOCK_MARKDOWN - 256`; collapsible `expanded:false`; no raw Card JSON |
| Schema | `get*Schema()` returns deep copy of `{template, schema_version, json_schema, minimal_example}`; `minimal_example` compiles `ok:true`; defensive copies |
| Errors | `TemplateValidationError`-compatible error class or shared equivalent exposes `code`, `template`, `missing`, `errors`, `result` |

## 4. Slice 1 — `contract-change` design

### 4.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id` | yes | string `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Protocol id |
| `source_bot` / `source_agent` | yes (one) | string 1–64, control-checked | `source_bot` preferred; `source_agent` alias mapped to `source_bot` (matches `pr-review`) |
| `goal_id` | no | protocol `goal_id` (non-empty string or null) | Passed through protocol |
| `item_id` | no | protocol `item_id` (string/number or null) | Passed through protocol |
| `contract` | yes | object, exact keys `project, feature, title, revision, path?, url?` | Missing/non-object → required missing on `contract` (+ nested hints) |
| `contract.project` | yes | string 1–120, `^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$` | Repo/project id; no colon/space so subject id is unambiguous |
| `contract.feature` | yes | string 1–64, `^[a-z0-9][a-z0-9._-]{0,63}$` | Feature/contract slug |
| `contract.title` | yes | string 1–300, no disallowed controls | Human title for summary/card |
| `contract.revision` | yes | string `^[0-9a-fA-F]{7,64}$` | Contract raw SHA-256 (64 hex) or commit SHA (7–40 hex); bound to `subject_revision` |
| `contract.path` | no | string 1–400, single-line (no C0/C1 controls) | Optional file path shown in summary; no URL scheme check |
| `contract.url` | no | http(s) URL ≤ 2000, no whitespace/unsafe URL chars | Same URL safety as `pr-review` |
| `locked_decisions` | yes | string 1–4000, multiline allowed | Summary of locked decisions; used as `request.summary` |
| `scope_impact` | yes | string 1–2000, multiline allowed | Scope boundaries + breaking/non-breaking impact |
| `breaking_changes` | no | dense string array ≤ 20, each 1–1000 | Rendered warning callout bullets |
| `risks` | no | dense string array ≤ 20, each 1–1000 | Rendered warning callout bullets |
| `rollback_notes` | no | string 1–2000, multiline allowed | Rendered info callout |
| `evidence_markdown` | no | string 1–20000 | Collapsible evidence |
| `images` | no | protocol array ≤ 5 `ImageSpec`s | Validated via protocol; rendered image blocks |
| `tables` | no | protocol array ≤ 3 `TableSpec`s | Validated via protocol; extra table blocks |
| `options` | no | array 2–4 protocol options | Defaults as §4.2; explicit invalid fails closed |
| `urgency` | no | `normal|warning|critical` | Header tone/protocol |
| `expires_at` | no | ISO-8601 timestamp with timezone | Protocol |
| `allow_input` | no | boolean, default `false` | Caller opt-in only |

Any other top-level key → `errors[]` `UNKNOWN_FIELD` with
`field:<key>`, `code:'UNKNOWN_FIELD'`, hint listing allowed fields (safe
built-in names). Contract nested unknown key → `INVALID_TEMPLATE_INPUT` error
on `contract.<key>`. Sparse arrays rejected with `SPARSE_ARRAY` errors.

### 4.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,                  // source_agent alias mapped
  kind: 'approval',
  title: truncateText(`${contract.project}/${contract.feature}: ${contract.title}`, 200),
  summary: locked_decisions,              // 1..4000 => protocol-valid
  subject_id: `contract:${contract.project}:${contract.feature}`, // 9+120+1+64 = 194 <= 200
  subject_revision: contract.revision,    // 7..64 <= 200
  options: input.options ?? DEFAULT_CONTRACT_CHANGE_OPTIONS,
  allow_input: input.allow_input ?? false,
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_CONTRACT_CHANGE_OPTIONS`:

```json
[
  { "id": "approve_contract", "label": "✅ 批准契约", "style": "primary" },
  { "id": "revise_contract", "label": "✏️ 退回修订", "style": "default" },
  { "id": "reject_contract", "label": "❌ 拒绝契约", "style": "danger" }
]
```

Candidate passes `validateDecisionRequest`; normalized request is used for the
actions block and compile result.

### 4.3 Blocks & card

Deterministic block order:

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Contract · <project>/<feature>** — <title>`, newline, `` `<revision>` `` + optional ` · [查看契约](<url>)` or ` · \`<path>\``, blank line, `locked_decisions` |
| 2 | `callout` info | always | title `范围与影响`, markdown `scope_impact` |
| 3 | `callout` warning | `breaking_changes.length > 0` | title `破坏性变更` / `破坏性变更 (i/n)`, markdown `- ` bullet lines, chunked |
| 4 | `callout` warning | `risks.length > 0` | title `风险提示` / `风险提示 (i/n)`, bullets chunked |
| 5 | `callout` info | `rollback_notes !== null` | title `回滚预案`, markdown `rollback_notes` |
| 6 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / `(i/n)`, `expanded:false`, chunked markdown joined with `\n\n---\n\n` |
| 7 | `image` × n | each protocol image | `{type:'image', img_key, alt?}` |
| 8 | `table` × n | each protocol table | `{type:'table', table}` |
| 9 | `actions` | always | `{type:'actions', request: normalizedRequest}` |

Chunking uses `MAX_BLOCK_MARKDOWN - 256` (`19744`) with the same surrogate-pair
safe/newline-preferring helper as `pr-review`. If block count would exceed 64,
compilation fails closed with `TEMPLATE_COMPILE_ERROR` (structured error) rather
than truncating evidence; bounded input lengths normally keep count below cap.
`renderBlocksToElements(blocks)` validates every block; card:

```js
{
  schema: '2.0',
  config: { wide_screen_mode: true, update_multi: true },
  header: {
    title: { tag: 'plain_text', content: truncateText(`[Contract Change · ${request.source_bot}] ${request.title}`, 200) },
    template: headerTemplateFor(request) // approval -> orange; critical -> red
  },
  body: { elements }
}
```

### 4.4 Error behavior

- Missing `request_id`/`source_bot`/`contract`/`locked_decisions`/`scope_impact`
  produces one `missing` entry per missing/invalid field with `{field, why,
  hint}` (nested contract errors reported as `contract.project`, etc.).
- Invalid optional values (`breaking_changes` non-array, sparse, >20 items,
  item wrong type/too long/control; `contract.url` bad; bad `options`) produce
  `errors[]`; if both missing and errors exist, return
  `MISSING_REQUIRED_EVIDENCE` with both arrays (matching `pr-review`).
- Whitespace-only required strings treated blank (`must not be blank`); required
  strings trimmed before storage. Input object never mutated.

### 4.5 Schema & accumulation

`CONTRACT_CHANGE_JSON_SCHEMA` is draft 2020-12 with `additionalProperties:false`
at root and nested `contract`, required list `['request_id','contract',
'locked_decisions','scope_impact']` + `anyOf` `source_bot`/`source_agent`,
patterns/lengths mirroring §4.1, option enum/limits, description text explaining
Gate 1 purpose and defaults. `CONTRACT_CHANGE_MINIMAL_EXAMPLE` is a valid input
(e.g., `contract-change` feature with its own contract revision) compiling
`ok:true`; `getContractChangeSchema()` deep clones both.

## 5. Slice 1 — `tech-decision` design

### 5.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id` | yes | as §4.1 | Protocol id |
| `source_bot` / `source_agent` | yes (one) | as §4.1 | Alias mapping |
| `goal_id`, `item_id` | no | protocol | Passed through |
| `decision` | yes | object exact keys `id, title, revision?, url?` | Required decision identity |
| `decision.id` | yes | string 1–128 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Subject id source |
| `decision.title` | yes | string 1–300 | Card/summary title |
| `decision.revision` | no | string 1–128 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | When present → `subject_revision` |
| `decision.url` | no | http(s) URL ≤ 2000 | Summary link |
| `problem_statement` | yes | string 1–4000, multiline | Used as `request.summary` and summary block |
| `alternatives` | yes | dense array 2–8 objects, exact keys `name, pros, cons, summary?, cost?, risk?` | Comparison table rows |
| `alternatives[].name` | yes | string 1–120, trimmed, unique case-sensitive | Recommended must match |
| `alternatives[].pros` | yes | dense string array 1–10, items 1–500 | Bullet lines in table cell |
| `alternatives[].cons` | yes | dense string array 1–10, items 1–500 | Bullet lines |
| `alternatives[].summary` | no | string 1–1000 | Optional summary column |
| `alternatives[].cost` | no | string 1–500 | Risk/cost column line |
| `alternatives[].risk` | no | string 1–500 | Risk/cost column line |
| `recommended_option` | yes | string 1–120 matching one trimmed alternative name | Mismatch → missing entry/self-heal hint; duplicates fail closed |
| `recommendation_rationale` | yes | string 1–4000, multiline | Recommendation callout |
| `reversibility` | yes | string 1–2000, multiline | Reversibility/constraints callout |
| `constraints` | no | dense string array ≤ 20, items 1–1000 | Bullet list in callout |
| `risks` | no | dense string array ≤ 20, items 1–1000 | Warning callout |
| `evidence_markdown` | no | string 1–20000 | Collapsible evidence |
| `images` | no | protocol ≤ 5 | Image blocks |
| `tables` | no | protocol ≤ 3 | Extra tables |
| `options` | no | 2–4 protocol options | Defaults §5.2 |
| `urgency`, `expires_at`, `allow_input` | no | protocol; `allow_input` default false | Header/behavior |

Any other key → `UNKNOWN_FIELD` error; nested unknown keys in `decision` or
`alternatives[i]` rejected; sparse `alternatives`, `pros`, `cons`, `constraints`,
`risks`, `images`, `tables` rejected.

Alternative validation rules:

- `name` trimmed; blank rejected; duplicate trimmed names rejected
  (`DUPLICATE_ALTERNATIVE_NAME` error or required missing? Treated as
  `INVALID_TEMPLATE_INPUT` error on `alternatives[i].name` with hint unique
  names; keeps comparison/recommendation unambiguous).
- `pros`/`cons` required non-empty dense string arrays; wrong type/missing
  reported under `missing` on `alternatives[i].pros` / `.cons`; empty array is
  required failure ("must contain at least one item"); item blank/over-limit/
  control → `errors`.
- `recommended_option` mismatch/blank/absent → missing entry with field
  `recommended_option`, why e.g. `must exactly match one alternatives[].name`,
  hint `Set recommended_option to one of the 2-8 alternative names.` (no raw
  value echo needed; avoid huge/secret echoes).
- `alternatives` wrong type or <2 or >8 → missing entry on `alternatives` for
  required structural failure; wrong item types/unknown keys → errors.

### 5.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,
  kind: 'approval',
  title: truncateText(`${decision.id}: ${decision.title}`, 200),
  summary: problem_statement,             // 1..4000 => protocol-valid
  subject_id: `tech-decision:${decision.id}`, // 14 + <=128 = <=142 <= 200
  ...(decision.revision ? { subject_revision: decision.revision } : {}),
  options: input.options ?? DEFAULT_TECH_DECISION_OPTIONS,
  allow_input: input.allow_input ?? false,
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_TECH_DECISION_OPTIONS`:

```json
[
  { "id": "approve_decision", "label": "✅ 采纳推荐方案", "style": "primary" },
  { "id": "revise_decision", "label": "✏️ 补充论证", "style": "default" },
  { "id": "reject_decision", "label": "❌ 否决重选", "style": "danger" }
]
```

### 5.3 Blocks & card

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Tech Decision · <decision.id>** — <decision.title>`, newline, optional `` `<revision>` `` + ` · [查看决策](<url>)`, blank line, `problem_statement` |
| 2 | `callout` success | always | title `推荐方案`, markdown `**<recommended_option>**\n\n<recommendation_rationale>` |
| 3 | `table` | always | title `方案对比`; columns per below; rows = alternatives in order |
| 4 | `callout` info | always | title `可逆性与约束`; markdown `reversibility` + optional `\n\n约束：\n- <constraint>...` |
| 5 | `callout` warning | `risks.length > 0` | title `风险提示` / chunked bullets |
| 6 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / chunked, `expanded:false` |
| 7 | `image` × n | protocol images | image blocks |
| 8 | `table` × n | extra protocol tables | table blocks |
| 9 | `actions` | always | normalized request |

Comparison table columns:

| Column `name` | `display_name` | Included when | Cell value |
|---|---|---|---|
| `option` | `方案` | always | `alt.name` |
| `summary` | `概述` | any alternative has `summary` | `alt.summary ?? ''` |
| `pros` | `优点` | always | `alt.pros.map((x) => `- ${x}`).join('\n')` |
| `cons` | `缺点` | always | `alt.cons.map((x) => `- ${x}`).join('\n')` |
| `risk_cost` | `风险 / 成本` | any alternative has `risk` or `cost` | lines `风险：<risk>` and/or `成本：<cost>` joined `\n`, or `''` |

Rows are `{option, ...summary?, pros, cons, ...risk_cost?}`; the existing
`validateTableSpec`/adaptive table renderer handles wide fallback automatically.
If a table row cell exceeds `TableSpec` limits (e.g., 10 pros/cons items of
500 chars each), `renderBlocksToElements` fails closed; the error maps to a
structured `INVALID_TEMPLATE_INPUT`/`TEMPLATE_COMPILE_ERROR` on
`alternatives` with a hint to shorten values (tests include boundary cases and
graceful error). Card header title:
`truncateText(`[Tech Decision · ${request.source_bot}] ${request.title}`, 200)`;
header template `headerTemplateFor(request)`.

### 5.4 Schema

`TECH_DECISION_JSON_SCHEMA` mirrors §5.1 with nested `decision`,
`alternatives` item constraints (`minItems:2,maxItems:8`, `pros/cons`
`minItems:1,maxItems:10`), `recommended_option` description noting exact match
to `alternatives[].name`, required list `['request_id','decision',
'problem_statement','alternatives','recommended_option',
'recommendation_rationale','reversibility']` + `anyOf` source_bot/source_agent.
`TECH_DECISION_MINIMAL_EXAMPLE` compiles `ok:true`;
`getTechDecisionSchema()` deep clones both.

## 6. Registry, catalog, CLI, MCP, Skill (Slice 1 + Slice 2 base)

### 6.1 Built-in registry (`src/templates/index.mjs`)

- Imports `prReviewTemplate`, `contractChangeTemplate`, `techDecisionTemplate`;
  registers all three after definitions.
- `export const BUILTIN_TEMPLATE_NAMES = Object.freeze(['contract-change',
  'pr-review', 'tech-decision']);`
- `listTemplates()` remains `[...registry.keys()].sort()`, returning the three
  built-ins plus any programmatic `registerTemplate()` additions.
- `registerTemplate()` behavior preserved; add defensive `.code =
  'TEMPLATE_NAME_CONFLICT'` on duplicate-name `TemplateRegistryError` while
  keeping existing message/`name`/instance semantics; invalid definitions keep
  current messages (no code or `INVALID_TEMPLATE_DEFINITION` additive).
- `getTemplate()`, `compileTemplate()` unchanged except they observe the three
  built-ins; unknown template available hint lists sorted names.
- Slice 2 adds `createTemplateCatalog({ external = [] } = {})` described in
  §9.5.

### 6.2 CLI template modes (`src/decision-send.mjs`)

New flags:

| Flag | Type | Behavior |
|---|---|---|
| `--list-templates` | boolean | Standalone discovery mode. Loads sources, prints 2-space pretty JSON `{ok:true, templates:[{name,version,description,source}]}` sorted by name, exit 0. No credentials/network. Mutually exclusive with `--request`, `--template`, `--schema`, `--blocks-schema`, `--invalidate`, `--cancel`, `--apply`, `--fail`, `--status`. May combine with `--template-file`, `--templates-dir`, `--json`. |
| `--template-file <path>` | value | Slice 2: load one external declarative JSON file. Valid only with `--template` (compile/send), `--schema`, or `--list-templates`; otherwise `UsageError` exit 2. |
| `--templates-dir <dir>` | value | Slice 2: load direct `.json` definitions from directory. Same mode restriction as `--template-file`. Both flags may be combined (file first, then sorted directory entries). |

Env `AGENT_LARK_TEMPLATES_DIR`: Slice 2; used only when neither
`--template-file` nor `--templates-dir` is supplied and only in template modes
(`--list-templates`, `--schema`, `--template` compile/send). Explicit flags
override env entirely. Raw `--request` (no template), lifecycle/receipt modes,
`--blocks-schema`, and `--help` ignore env and reject explicit loader flags.

Template mode flow (Slice 2 additions in parentheses):

1. `parseDecisionSendArgs(argv)` validates flags/modes and returns options.
2. Parse `--template`/`--schema`/`--list-templates` mode. For non-template modes
   continue existing paths with zero source loading. (`--status`/receipt/
   lifecycle/`--blocks-schema` unchanged.)
3. In template modes: resolve active secrets from `io.env ?? process.env` using
   existing secret env keys (no config load/network). Call
   `loadExternalTemplates({ file: options.templateFile, dir:
   options.templatesDir, env: io.env ?? process.env, secrets })` only in Slice
   2; Slice 1 uses base registry directly.
4. If load returns `ok:false`: write compact JSON result to stdout
   (`JSON.stringify(result)`) and one scrubbed single-line stderr diagnostic
   `agent-lark-send: external template load failed (<code>).`; return `2`.
5. Build `catalog = createTemplateCatalog({ external: result.templates })` in
   Slice 2 (Slice 1: base registry view helpers). Use `catalog` for
   `--list-templates`, schema resolution, compile resolution, unknown-template
   `available_templates`.
6. `--list-templates`: output descriptors (built-ins + externals sorted) as
   2-space pretty JSON; return 0.
7. `--schema`: resolve template; missing → `UNKNOWN_TEMPLATE` with sorted
   `available_templates` (JSON stdout), exit 2; present with `getSchema` →
   pretty JSON, exit 0; same failures as existing behavior.
8. `--template` compile/send: resolve template; unknown → existing
   `UNKNOWN_TEMPLATE` envelope with sorted available list, exit 2; compile via
   `template.compile(parsed, { secrets })` (built-ins ignore extra arg); apply
   existing result validation/error/exit-code handling, `--dry-run --json`
   includes `template`, `blocks`, `card`; dry-run/live send unchanged.
9. Live send/dry-run behavior for compiled requests unchanged.

Backward compatibility: existing `--template pr-review` behavior/output stays
identical; only `available_templates` for unknown templates gains the two new
built-ins sorted; `--schema` missing `--template` error unchanged; existing
receipt/lifecycle/raw flows untouched.

### 6.3 MCP integration (`src/mcp-server.mjs`)

Existing 9 tools keep names and input schemas byte-compatible unless additive
descriptor `source` counts as output-only (input schemas unchanged). External
source configuration (Slice 2) is server-construction only:

- `createMcpServer(options)` reads `templateFile` / `templatesDir` from
  `serverOptions`; if neither provided, reads `AGENT_LARK_TEMPLATES_DIR` from
  `env = serverOptions.env ?? process.env`. Explicit options override env. If no
  source configured → no external load (Slice 1 server uses base registry).
- On load failure `createMcpServer` throws exported
  `ExternalTemplateLoadError` (constructed with scrubbed errors/codes, see
  §10.3); server is not returned.
- `runMcpStdio(options)` wraps `createMcpServer(options)`; on throw writes one
  scrubbed single-line message to stderr only (never stdout) and returns 1.
  `bin/agent-lark-mcp.mjs` exits with returned code.
- On success server holds `catalog = createTemplateCatalog({ external:
  result.templates })`.
- `list_decision_templates` returns `{ok:true, templates:
  catalog.listTemplateDescriptors()}` sorted; each entry has
  `{name, version, description, source}` where source is `builtin`|`external`|
  `custom`.
- `get_decision_template_schema` resolves via catalog; unknown returns
  `UNKNOWN_TEMPLATE` with sorted `catalog.listTemplates()`; behavior otherwise
  unchanged.
- `send_decision_card`: when `template` provided, resolves via catalog and calls
  `template.compile(payload, { secrets: activeSecrets() })`; external compile
  inherits active secret scrubbing; dry-run previews `blocks/card` as existing;
  live send uses compiled request/card unchanged; template errors flow through
  existing envelopes/sanitization.
- `available_templates` in all unknown-template errors uses sorted catalog names.
- No new MCP tool args/paths; external sources are operator-configured.

### 6.4 Skill & drift locks

- `skills/agent-lark-ui/references/contract-change.json` and
  `tech-decision.json`: generated with `JSON.stringify(getSchema(), null, 2)` +
  trailing newline, committed; deep-equal runtime `getSchema()`.
- `test/skill-drift.test.mjs` updated:
  - line count 35–50 still enforced;
  - required tokens include `references/contract-change.json`,
    `references/tech-decision.json`, `--template contract-change --schema`,
    `--template tech-decision --schema`, `--list-templates` (Slice 1) and external
    loader tokens after Slice 2 (`--template-file`/`--templates-dir`/
    `TEMPLATE_NAME_CONFLICT` etc.);
  - deep-equal checks for all three template references + blocks schema.
- `SKILL.md` route table gains contract-change and tech-decision rows and
  concise entrypoint/guardrail notes while keeping within 50 lines (rewrite
  tersely; verify line count test).
- Slice 1 adds `examples/contract-change-request.json` and
  `examples/tech-decision-request.json`; example tests compile both.

## 7. Slice 2 — Declarative external template format v1 (exact model)

### 7.1 Top-level definition

| Key | Required | Type / bounds | Rules |
|---|---|---|---|
| `template_schema_version` | yes | string | Must equal `"1.0"`; mismatch error detail code `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION` |
| `template` | yes | string | `TEMPLATE_NAME_RE`; reserved/collision checked at load/catalog |
| `version` | yes | string | `^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$` |
| `description` | yes | string 1–200 single-line | Control-checked; used in list descriptor |
| `kind` | no | enum `approval|single_choice|action_trigger` | Default `approval` |
| `title_template` | yes | template string | Compiled output non-blank single-line ≤200 |
| `summary_template` | yes | template string | Compiled output non-blank multiline text ≤4000; CRLF→LF; no disallowed controls |
| `fields` | yes | dense array 1–32 | Field definitions §7.2; unique names; reserved names forbidden |
| `options` | no | dense array 2–4 | Static protocol options; keys `id,label,style,description,button_label`; no placeholders; no `payload`; validated by protocol; omitted → protocol default approval options |
| `subject` | no | object exact keys `id_template?, revision_template?` | Template strings; compiled values trimmed, single-line, ≤200; empty renders omitted |
| `blocks` | yes | dense array 1–32 | Declarative block templates §7.3 |
| `minimal_example` | yes | plain object | Must compile `ok:true` against the built template at load (compiled with loader scrubber); stored scrubbed/normalized copy returned by `getSchema()` |

Unknown keys, forbidden keys (`__proto__`, `constructor`, `prototype`), wrong
types, duplicate keys (parser), unsupported version, or control chars fail
declaration validation with structured errors; declaration validation is atomic
(no template built unless all checks pass).

### 7.2 Field definitions

Allowed keys `name`, `type`, `required`, `max_length`, `single_line`,
`description`, `hint`; unknown keys rejected.

| Key | Required | Type / bounds | Default / notes |
|---|---|---|---|
| `name` | yes | string `^[a-z][a-z0-9_]{0,39}$` | Unique; not in reserved common input set `{request_id, source_bot, source_agent, goal_id, item_id, urgency, expires_at, allow_input}` |
| `type` | yes | enum `string|string_list` | No object/number/boolean fields in v1 |
| `required` | no | boolean | Default `false` |
| `max_length` | no | integer | For `string`: default `2000`, range `1..20000`. For `string_list`: per-item default `200`, range `1..2000` |
| `single_line` | no | boolean | Default `false`; only meaningful for `string` (if true on `string_list`, reject or ignore? **Reject** as `INVALID_CONTENT`/unsupported option to avoid ambiguity—`string_list` items are always single-line; document allowed only for `string`) |
| `description` | no | string 0–200 single-line | Used in generated schema description |
| `hint` | no | string 0–300 single-line | Used in self-healing `missing[].hint`; fallback generic hint if absent |

Implicit common input fields for external templates: `request_id`,
`source_bot`, `source_agent`, `goal_id`, `item_id`, `urgency`, `expires_at`,
`allow_input` (same rules as built-ins/protocol; `source_agent` alias maps to
`source_bot`; `allow_input` default `false`). `options`, `images`, `tables`, and
any nested object inputs are NOT input fields for external templates in v1
(options are static declaration only; compiler emits protocol-default `images:
[]`, `tables: []`). Unknown top-level input keys fail `INVALID_TEMPLATE_INPUT`.

### 7.3 Declarative block templates

Allowed common key: `when_field` (optional string naming a declared field; no
braces/placeholders; valid only if field exists). Compiler omits the block when
`when_field` field value is absent, blank after trim, or empty list. All other
keys per type:

| `type` | Allowed keys | Static vs template-string leaf fields | Notes |
|---|---|---|---|
| `summary` | `type`, `when_field?`, `markdown` | `markdown` required template string (multiline allowed; compiled non-blank ≤20000) | Maps to `{type:'summary', markdown}` |
| `callout` | `type`, `when_field?`, `tone?`, `title?`, `markdown` | `tone` static enum in `CALLOUT_TONES` (default `info`); `title` optional template string single-line ≤200; `markdown` required template string ≤20000 | Maps to callout block |
| `collapsible` | `type`, `when_field?`, `title`, `expanded?`, `markdown` | `title` required template string single-line ≤200; `expanded` static boolean default `false`; `markdown` required template string ≤20000 | Nested `blocks` forbidden in v1; must have non-blank markdown |
| `divider` | `type`, `when_field?` | none | No output fields beyond type |
| `image` | `type`, `when_field?`, `img_key`, `alt?` | `img_key` required static literal matching `^img_[A-Za-z0-9._-]{1,252}$` and no `..`; `alt` optional template string single-line ≤200 | `img_key` cannot contain placeholders |
| `actions` | — | — | Forbidden in declarations (`FORBIDDEN_BLOCK_TYPE`); compiler appends normalized `{type:'actions', request}` |
| `table` | — | — | Not supported in v1 (`UNKNOWN_BLOCK_TYPE` or unsupported documented error); built-ins cover tables |

Unknown block keys/types fail declaration validation. Placeholders are only
allowed in template-string leaf fields listed above and in top-level
`title_template`/`summary_template`/`subject.*_template`; any placeholder in
`when_field`, `tone`, `expanded`, `img_key`, field defs, options, etc. →
`PLACEHOLDER_NOT_ALLOWED`. `when_field` must name a declared field →
`INVALID_WHEN_FIELD` otherwise.

### 7.4 Template strings & placeholder grammar

- Scanner consumes string left-to-right; every occurrence of `{{` must be the
  exact opener of `{{name}}` where `name` matches `^[a-z][a-z0-9_]{0,39}$` and
  is a declared field name; otherwise `INVALID_PLACEHOLDER_SYNTAX` or
  `UNKNOWN_PLACEHOLDER` (load-time declaration errors).
- Text outside placeholders is literal; single `{`/`}` are literal; a literal
  `{{` or `}}` is not supported as an escape in v1 (must not appear outside a
  valid placeholder; `{{` malformed fails closed; `}}` outside placeholders may
  be rejected as `INVALID_PLACEHOLDER_SYNTAX` too for strictness — lock: scan
  for both `{{` and `}}`; stray `}}` without matching preceding placeholder is
  `INVALID_PLACEHOLDER_SYNTAX`).
- Parsed tokens: `{kind:'literal', text}` and `{kind:'field', name}` stored
  immutable; compilation joins literal/value pieces. No whitespace inside
  delimiters; no `{{ field }}`.
- Placeholder count/path bounded implicitly by declaration string length ≤20000
  and field count ≤32; tokens are linear scan, no regex backtracking.
- Compilation substitution is single-pass; values are never scanned for
  placeholders; `$&`/`$'`/`$1`/backslashes remain literal (token join, not
  `String.prototype.replace` with replacement string).

### 7.5 Example declaration (valid v1, illustrative)

```json
{
  "template_schema_version": "1.0",
  "template": "release-readiness",
  "version": "1.0",
  "description": "Release readiness approval card for a service version.",
  "kind": "approval",
  "title_template": "Release {{service}} {{version}}",
  "summary_template": "**{{service}} {{version}}**\n\n{{release_summary}}",
  "fields": [
    { "name": "service", "type": "string", "required": true, "max_length": 100, "single_line": true, "hint": "Service name, e.g. \"lark-bridge\"." },
    { "name": "version", "type": "string", "required": true, "max_length": 64, "single_line": true, "hint": "Release version, e.g. \"v1.4.0\"." },
    { "name": "release_summary", "type": "string", "required": true, "max_length": 4000, "hint": "Concise change summary." },
    { "name": "risks", "type": "string_list", "required": false, "max_length": 500, "hint": "Optional risk bullets." }
  ],
  "subject": { "id_template": "release:{{service}}@{{version}}" },
  "blocks": [
    { "type": "summary", "markdown": "**{{service}} {{version}}**\n\n{{release_summary}}" },
    { "type": "callout", "when_field": "risks", "tone": "warning", "title": "Risks", "markdown": "{{risks}}" }
  ],
  "minimal_example": {
    "request_id": "req_release_example_001",
    "source_bot": "release-bot",
    "service": "lark-bridge",
    "version": "v1.4.0",
    "release_summary": "Adds external template loading."
  }
}
```

## 8. Strict JSON parser design (`src/templates/strict-json.mjs`)

API: `parseStrictJson(text, { maxDepth = 32 } = {})` →
`{ok:true, value}` | `{ok:false, code, field, why}`.
Codes: `INVALID_JSON`, `FORBIDDEN_KEY`, `MAX_DEPTH`? Loader maps parser
failures to loader error code `INVALID_JSON` or `FORBIDDEN_KEY` (nested parser
`MAX_DEPTH`/`DUPLICATE_KEY`/`INVALID_UNICODE`/`INVALID_JSON` all surface as
loader `INVALID_JSON` with `field` path and descriptive why; definition
loader result retains `detail_code`? Keep loader error entry `.code =
INVALID_JSON` and `.field` path + `why` noting duplicate/depth/surrogate;
`FORBIDDEN_KEY` surfaces distinct loader code `FORBIDDEN_KEY`). Parser itself
returns specific internal codes for unit tests: `INVALID_JSON` (syntax/trailing/
BOM? BOM handled by loader before decode? Parser rejects leading BOM too),
`DUPLICATE_KEY`, `FORBIDDEN_KEY`, `MAX_DEPTH`, `INVALID_UNICODE`.

Grammar / rules:

- Input is JS string (already eligibility-checked); empty/whitespace-only →
  `INVALID_JSON`.
- RFC 8259 subset: objects, arrays, strings, numbers, `true`, `false`, `null`;
  no comments, trailing commas, leading zeros, `+` signs, NaN/Infinity,
  single quotes, unquoted keys, unescaped control chars U+0000–U+001F in
  strings, raw lone surrogates.
- Strings: decode escapes `\" \\ \/ \b \f \n \r \t \uXXXX`; surrogate pairs
  accepted; unpaired high/low surrogate escape → `INVALID_UNICODE`; raw
  unpaired surrogate code units in input also rejected.
- Numbers: standard JSON number grammar; convert via `Number`; only finite
  values accepted (over-range → `INVALID_JSON`). (External declarations use
  integer booleans/strings; parser still handles general JSON strictly.)
- Objects: parse keys as strings; reject duplicate key strings at same object
  (`DUPLICATE_KEY`, field path); reject exact keys `__proto__`, `constructor`,
  `prototype` at any object (`FORBIDDEN_KEY`); construct `Object.create(null)`
  and `Object.defineProperty`/direct assignment safe on null-prototype; never
  touch `Object.prototype`.
- Arrays: dense (no holes possible); max depth 32 enforced on both objects/
  arrays (`MAX_DEPTH`).
- Path format for errors: `$`, `$.foo`, `$[1].bar` with keys truncated/safe?
  Keys may be attacker strings; diagnostics `field` path must not leak arbitrary
  key names! Use path only for safe keys (`^[A-Za-z0-9_.:-]{1,64}$` or
  `^[a-z][a-z0-9_]{0,39}$` for declaration paths); for unsafe keys report
  `field:'$'` or index path only (e.g., `$[2]`) and never echo key. For parser
  error path, sanitize key segments similarly (if unsafe, use `$.<key>`?
  Better `field` may include index only plus `[key]` only if matches safe
  pattern `^[A-Za-z0-9_.:-]{1,64}$`; else `$.<invalid-key>` without echoing raw?
  Let's specify: diagnostics never echo key text that fails safe charset; path
  segments use safe charset keys only, otherwise segment rendered `[?]` and index
  preserved. Test includes secret-looking key names not echoed.)
- `parseStrictJson` never throws for malformed input; returns result.

## 9. External compiler, template object, loader, catalog

### 9.1 Definition validator (`validateExternalTemplateDefinition`)

Input: parsed null-prototype raw value, options `{ secrets = [], source? }`.
Returns `{ok:true, definition}` (frozen normalized declaration with tokenized
template strings, validated fields/blocks/options/subject, sanitized
minimal_example candidate) or `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE',
template: rawSafeNameOrNull, errors:[{field, code, why, hint}]}`. All static
string validation applies secret scrubbing to diagnostics only; declaration
text itself is kept (then compiled output scrubbed with active secrets).
Declaration error detail codes list in ADR-STL-013. Examples:

- root not plain/null-proto object → `field:'$'`, `INVALID_TYPE`;
- `template_schema_version` missing/wrong → `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`
  or `MISSING_FIELD`;
- forbidden keys should already be rejected by strict parser; direct programmatic
  calls to validator also reject them via own-key iteration (`FORBIDDEN_KEY`);
- unknown keys → `UNKNOWN_FIELD`, field path to key only if key safe else `$`;
- field duplicate/reserved/invalid type/max_length out of range/single_line on
  list → specific codes;
- placeholder parse errors → field path of template string (`blocks[0].markdown`,
  `title_template`, `subject.id_template`, ...) and code;
- `when_field` unknown → `INVALID_WHEN_FIELD`;
- blocks actions/table/unknown/nesting/callout tone invalid etc. → code;
- options invalid static/shape → `INVALID_OPTION`; protocol validation of
  static options exercised at declaration validation;
- `minimal_example` shape invalid → `INVALID_EXAMPLE`; compile check happens in
  `buildExternalTemplate` and maps failure to `INVALID_EXTERNAL_TEMPLATE` error
  on `minimal_example` with nested missing/errors summarized generically (no
  raw values).

### 9.2 Input validation/normalization for external compile

Implementation order (see ADR-STL-008):

1. `input` must be plain object (allow null-proto? Programmatic callers may pass
   `Object.create(null)`; accept plain `Object.prototype` or null prototype, not
   arrays/class instances). Reject own forbidden keys anywhere in input
   (top-level; fields flat so top-level sufficient + reject nested arrays
   containing objects? only declared types; unknown top-level keys rejected).
2. Top-level key allowlist = common implicit keys + declared field names.
   Unknown keys: if key matches `^[A-Za-z0-9_.:-]{1,64}$` (or declared safe
   regex) we still do not echo arbitrary value; ADR-STL-012 says do not echo
   arbitrary unknown keys at all: report one aggregated error `{field:'$',
   code:'UNKNOWN_FIELD', why:'contains an unknown input field', hint:'Allowed
   fields: ...'}`? Better per-key? If we don't echo keys, multiple unknown
   keys cannot be distinguished; report one error with `field:'$'` and safe
   allowed list hint; that's consistent and safe. Lock that. Nested objects are
   invalid types for declared fields (only string/string_list), so no recursion
   needed; any object value for declared field → INVALID_TYPE.
3. Common fields:
   - `request_id` required: same rules/hint as pr-review; missing/invalid in
     `missing` (`field:'request_id'`).
   - `source_bot`/`source_agent`: same as pr-review (`source_bot` own property
     presence decides alias; validate 1–64 non-blank, no disallowed controls;
     missing on `source_bot`).
   - `goal_id`/`item_id`/`urgency`/`expires_at`/`allow_input`: validate basic
     type via protocol at step 6; errors map to `errors` (INVALID_TEMPLATE_INPUT)
     with field paths from protocol. To avoid weird reflection, protocol error
     messages don't echo values. For `allow_input` default false if absent.
4. Declared fields:
   - Read only own property. For `string`: if own & value !== undefined &&
     value !== null: must be string else required → missing entry / optional →
     error INVALID_TYPE. Scrubbing: `value = redactSensitiveText(
     scrubConfiguredSecrets(value, secrets))`. Then normalize newlines for
     multiline: `value.replace(/\r\n?/g, '\n')`; for `single_line === true`
     reject `[\u0000-\u001f\u007f-\u009f]` (all controls) if present (check on
     original or normalized; check after scrub before trim). For multiline
     reject `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`. Trim.
     Blank/empty → treat as missing if required (missing entry with field hint
     `is required` / `must not be blank`? Distinguish absent null/undefined
     "is required", blank "must not be blank"); optional → absent (`null`).
     Length check on final scrubbed/trimmed text > max_length → required
     missing entry (`must be at most N characters`) / optional error
     INVALID_LENGTH. Store trimmed normalized string.
   - For `string_list`: if absent/null → missing if required else absent.
     Non-array → required missing "must be an array of strings" else error
     INVALID_TYPE. Sparse array → optional/required errors? Use errors
     SPARSE_ARRAY (even for required; not a missing-style failure? Could put in
     missing if required; simpler: structural type/length on array for required
     goes to missing: non-array, length <1, length > max_items; sparse/invalid
     items go errors). Hmm need deterministic mapping documented/tested. Let's
     specify:
       - required field absent/null → missing `is required`; non-array → missing
         `must be an array of strings`; array length 0 → missing `must contain
         at least one item`; length > max_items → missing `must contain at most
         N items`;
       - optional absent/null → absent; non-array → errors INVALID_TYPE; empty
         array → treated as absent (renders empty, no error); length > max_items
         → errors INVALID_LENGTH;
       - both: sparse array holes → errors SPARSE_ARRAY on `field[i]` (skip item);
         each item must be string else errors INVALID_TYPE; scrub/normalize
         first? item is single-line: scrub first; reject all C0/C1 controls
         `[\u0000-\u001f\u007f-\u009f]`; trim; blank → errors INVALID_CONTENT;
         length > max_length → errors INVALID_LENGTH; store trimmed.
     If required field also had item errors, missing may be empty; errors cause
     INVALID_TEMPLATE_INPUT (no missing). If required array malformed structure
     and also item errors, missing nonempty + errors included.
5. If missing non-empty → return `MISSING_REQUIRED_EVIDENCE` with
   `missing` and `errors` if non-empty (matching built-in shape). Else if
   errors non-empty → return `INVALID_TEMPLATE_INPUT` `{template, missing:[],
   errors}`.
6. Render template strings:
   - For each token array: join pieces with prepared field values (absent
     optional → `''`; `string_list` → items.map(x => `- ${x}`).join('\n')).
     Then scrub combined output `redactSensitiveText(scrubConfiguredSecrets(
     output, secrets))`; normalize/validate per target:
       - `title_template` → single-line? Compiled title must reject all C0/C1
         controls; normalize CRLF? If title template or field contains newline,
         single-line field rejects at input; multiline field in title could
         contain newline; compiled title check rejects all C0/C1 controls
         (`title` overflow/blank/control → error `TEMPLATE_OUTPUT_INVALID` on
         `title` field? Use error code `INVALID_CONTENT`/`INVALID_LENGTH` in
         `errors` under `INVALID_TEMPLATE_INPUT` with `field:'title_template'`?
         Map to field path of template declaration? Better user-facing compile
         error field `request.title` or declaration path `title_template`; let's
         lock `field:'title_template'` for title output issues and hint mentions
         template output/field lengths; tests assert field code). Trim; non-blank
         required; length ≤200; no C0/C1 controls. Store.
       - `summary_template` → normalize CRLF→LF; trim? Summary must be non-blank
         required; length ≤4000; reject disallowed controls (tab/LF allowed);
         field `summary_template`.
       - subject templates: each optional; rendered trim; if empty → omit that
         subject field; else reject all C0/C1 controls, length ≤200, non-blank;
         errors field `subject.id_template`/`subject.revision_template`.
   - Error if template output invalid → return `INVALID_TEMPLATE_INPUT` errors
     (after missing check? If missing already returned; output issues only if
     all required inputs present). No truncation.
7. Candidate DecisionRequest:
   ```
   { request_id, source_bot, kind: definition.kind, title, summary,
     // subject_id / subject_revision only when non-empty
     ...options from definition? {options: deepClone(definition.options)} : {},
     // optional common:
     ...if input has own goal_id/item_id/urgency/expires_at/allow_input
   }
   ```
   Important: use own-property checks for optional common fields; allow_input
   defaults false if declaration? Input controls; compiler sets `allow_input:
   hasOwn(input,'allow_input') ? input.allow_input : false`. Validate
   `validateDecisionRequest(candidate)`; if not ok map errors:
   - option errors → `missing` entries on `options` with protocol hints
     (matching built-in) or errors; since options static validated at load, only
     unlikely protocol mismatch; map to `missing` if relevant.
   - other errors → `errors` with field path stripped `$.`, hint protocol.
   Rule: if protocolMissing non-empty → `MISSING_REQUIRED_EVIDENCE` with
   missing/errors; else if errors → `INVALID_TEMPLATE_INPUT`; else proceed with
   `normalizedRequest = protocolResult.request`.
   Static options contain no placeholders/payload; protocol normalized request
   carries options/default approval options if omitted.
8. Blocks:
   - Iterate declaration blocks in order; if `when_field` and prepared field
     absent/blank/empty list → skip.
   - Build block from static clone:
     - summary: `{type:'summary', markdown: render(markdownTokens)}`
     - callout: `{type:'callout', tone: block.tone ?? 'info', ...(title?
       {title: render(titleTokens, single-line)} : {}), markdown:
       render(markdownTokens)}`
     - collapsible: `{type:'collapsible', title: render(titleTokens,
       single-line), expanded: block.expanded === true, markdown:
       render(markdownTokens)}`
     - divider: `{type:'divider'}`
     - image: `{type:'image', img_key: block.img_key, ...(alt? {alt:
       render(altTokens, single-line)} : {})}`
   - Render output scrubbed after join, normalized; single-line leaf
     (title/alt) reject all C0/C1; markdown leaf CRLF→LF, reject disallowed
     controls; enforce bounds markdown ≤20000, title ≤200, alt ≤200; if bound
     violation or later validateBlocks error, return `INVALID_TEMPLATE_INPUT`
     with error field `blocks[i].<field>` code `INVALID_LENGTH`/`INVALID_CONTENT`
     (if not already missing). Blank markdown/title: fail closed via mapping
     `MISSING_FIELD`→`INVALID_CONTENT`, hint referencing declaration block.
   - If rendered block count (including actions) > 64 → `INVALID_TEMPLATE_INPUT`
     error `blocks` `INVALID_LENGTH` hint reduce blocks.
   - Append `{type:'actions', request: normalizedRequest}`.
   - Call `validateBlocks(canonicalBlocks)`: map any error to
     `INVALID_TEMPLATE_INPUT`? Some errors could be from declaration static
     values already caught at load; treat any as `TEMPLATE_COMPILE_ERROR`?
     Since load validates declaration and compile validates leaves, remaining
     errors are unexpected/static—map to `INVALID_TEMPLATE_INPUT` with
     field `blocks...` hint; tests assert structured failure not success. Define
     code `INVALID_TEMPLATE_INPUT` for deterministic bound/blank errors and
     `TEMPLATE_COMPILE_ERROR` for internal failures (exceptions). Good.
9. Card build:
   - `elements = renderBlocksToElements(canonicalBlocks)` (will re-validate;
     should not throw after validateBlocks; catch unexpected → return
     `TEMPLATE_COMPILE_ERROR` with generic error).
   - Card header title `truncateText(`[${definition.template} · ${normalizedRequest.source_bot}] ${normalizedRequest.title}`, 200)`? Wait output escaping: template name/source_bot/title could contain chars but no controls; truncation at 200 surrogate safe (existing truncateText simple slice; fine). Use same helper semantics.
   - `template: headerTemplateFor(normalizedRequest)`.
   - Return result with `request: normalizedRequest`, `blocks: canonicalBlocks`,
     `elements`, `card`, `source:'external'`, `schema_version:'1.0'`.
10. `validate(input, context?)` runs steps 1–7 (through protocol validation)
    without building blocks/card; on success returns `{ok:true, template,
    schema_version:'1.0', source:'external'}` plus? Could return also? Fine.

`getSchema()` generated from definition:
```
{
  template: definition.template,
  schema_version: '1.0',
  json_schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: `agent-lark-ui ${template} external template input`,
    description: definition.description,
    type: 'object',
    additionalProperties: false,
    anyOf: [{required:['request_id']} ...]? // required includes request_id
    required: ['request_id', ...required declared field names],
    // source_bot/source_agent anyOf
    anyOf: [{required:['source_bot']}, {required:['source_agent']}],
    properties: {
      request_id: {type:'string', pattern:'^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'},
      source_bot: {type:'string', minLength:1, maxLength:64},
      source_agent: {type:'string', minLength:1, maxLength:64, description:'Alias for source_bot.'},
      goal_id: {...protocol...}, item_id: {...}, urgency:{enum:...},
      expires_at:{type:'string', format:'date-time'}, allow_input:{type:'boolean', default:false, ...},
      ...declared fields: string -> {type:'string', minLength:1, maxLength, description?}
        string_list -> {type:'array', minItems: required?1:0, maxItems, items:{type:'string', minLength:1, maxLength}}
    }
  },
  minimal_example: deepClone(definition.minimal_example)
}
```
`getSchema()` deep-clones every call; mutation of returned schema doesn't
affect template.

### 9.3 Safe loader implementation (`src/templates/external-loader.mjs`)

Constants (locked):

```js
export const AGENT_LARK_TEMPLATES_ENV = 'AGENT_LARK_TEMPLATES_DIR';
export const MAX_TEMPLATE_FILE_BYTES = 262144;      // 256 KiB
export const MAX_TEMPLATE_JSON_DEPTH = 32;
export const MAX_TEMPLATE_DIR_ENTRIES = 1024;
export const MAX_TEMPLATE_FILES = 64;
export const MAX_EXTERNAL_FIELDS = 32;
export const MAX_EXTERNAL_BLOCKS = 32;
export const EXTERNAL_TEMPLATE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/;
export const TEMPLATE_BASENAME_DIAG_MAX = 80;
```

Path validation helpers:

- `hasPathControl(value)`: reject NUL/C0 controls (for path values reject
  `[\u0000-\u001f\u007f]`; spaces allowed).
- `safeBasename(filePath)`: `path.basename(filePath)`, if matches safe regex
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` keep (truncate 80), else return
  `null`; scrub secrets from any emitted basename (though pattern + loader
  secrets ensure no secret-looking chars? Scrub anyway).
- Directory entry filename match exact `EXTERNAL_TEMPLATE_FILENAME_RE`;
  non-matching names ignored (including dotfiles, subdirs, non-json). Wait: if a
  symlink named `bad.json` matches -> reject; if a symlink named `README` not
  matching -> ignored. Good.
- Directory scanning streaming: use `fs.opendirSync(root)` and read entries in
  loop counting total seen entries; if total > 1024 → `TEMPLATE_DIR_TOO_MANY_ENTRIES`
  (close dir). Matching names collect basenames; if count > 64 →
  `TEMPLATE_DIR_TOO_MANY_FILES` (can fail fast); after loop zero → `TEMPLATE_DIR_EMPTY`;
  sort matching basenames with default code-unit `<` (`a < b ? -1 : a > b ? 1 :
  0`) deterministic. Note: counting entries before filtering means huge dirs fail
  even with few json files; documented. Could count matching only? Limit entries
  protects traversal overhead; fine. Also directory root itself: resolve:
  `raw = path.resolve(dirValue)`; `lstatSync(raw)` must exist and not symlink;
  if symlink → `TEMPLATE_PATH_UNSAFE`; if not directory → `TEMPLATE_PATH_UNSAFE`;
  `canonicalRoot = fs.realpathSync(raw)`; ensure canonicalRoot equals raw? On
  macOS `/var` symlink? If parent path contains symlinks (`/var/folders` on
  macOS is symlink to `/private/var`), `raw` parent realpath differs; explicit
  `templates-dir` tests use `os.tmpdir()` which on macOS is `/var/folders/...`
  where `/var` is symlink! Oops: if we require `realpath(raw) === raw`, tests with
  `fs.mkdtempSync(os.tmpdir())` would fail because `/var` symlink parent. Need
  careful: requirement "reject final-component symlink" not parent symlinks
  (system paths often symlinked). So:
  - `lstatSync(raw)` on final component (stat of path resolves parent symlinks
    but lstat does not follow final symlink): on `/var/folders/.../dir` final is
    `dir` regular dir, lstat reports isDirectory true (parent `/var` symlink
    resolved by kernel path walk; lstat only doesn't follow final component).
    Good! So lstat raw rejects only final-component symlink. Then canonicalRoot
    = `realpathSync(raw)` (parent symlinks canonicalized).
  - For entries: `entryPath = path.join(canonicalRoot, basename)` (using
    canonicalRoot), `lstatSync(entryPath)` not symlink + isFile; `realpathSync(
    entryPath)` equals `path.join(canonicalRoot, basename)`? If entry isn't
    symlink and parent is canonicalRoot, realpath matches canonicalRoot/name
    (unless mount weirdness; if not equal reject `TEMPLATE_PATH_UNSAFE`).
    Good.
  - Explicit file: `const raw = path.resolve(filePath); lstatSync(raw)` not
    symlink + isFile; canonicalFile = realpathSync(raw); open with O_NOFOLLOW on
    raw (final non-symlink) and parent symlinks resolved by OS; fstat isFile;
    realpath check after? Re-lstat? We can verify `realpathSync(raw)` equals
    something? Parent symlinks canonicalized; no allowed root; explicit file is
    user-selected path, final symlink rejected. Good enough.
  - FIFO blocking: lstat detects non-regular before open, but race; open
    with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`; on regular file O_NONBLOCK fine;
    if FIFO swapped, open with O_NONBLOCK succeeds immediately then fstat
    rejects non-regular; close. Note `fs.constants.O_NOFOLLOW` exists macOS/Linux;
    if undefined use 0 and rely on lstat+fstat; document.
- Bounded read helper `readBoundedRegularFile(filePath, { maxBytes })`:
  lstat checks; `fd = fs.openSync(filePath, flags)` catch map errors: ENOENT →
  `TEMPLATE_IO_ERROR`, ELOOP/ENOTDIR → `TEMPLATE_PATH_UNSAFE`, EACCES → IO;
  `fstatSync(fd)`; must `isFile()` else `TEMPLATE_PATH_UNSAFE`; `size >
  maxBytes` → `TEMPLATE_FILE_TOO_LARGE`; allocate `Buffer.allocUnsafe(Math.min(
  maxBytes + 1, Math.max(fstat.size, 1)))`? Simpler read loop with 64KiB chunks
  into array of buffers, tracking total, stop/error if total > maxBytes; break
  on 0; concat buffers; close fd in finally. This handles file growth and small
  files. Decode with `new TextDecoder('utf-8', { fatal: true })`; catch →
  `INVALID_JSON` with why 'template file is not valid UTF-8'; if text startsWith
  `﻿` → `INVALID_JSON` 'UTF-8 BOM is not allowed'; then `parseStrictJson
  (text, { maxDepth: 32 })`.
- Note: strict parser itself rejects BOM as non-whitespace; explicit check for
  clear why; either way reject. Test data: invalid UTF-8 bytes 0xff; BOM bytes
  `EF BB BF`; oversize sparse file? Create 262145 bytes file.
- Env path value validation before using: if `typeof env?.AGENT_LARK_TEMPLATES_DIR
  === 'string'`:
  - `''` → no sources.
  - contains NUL/C0 controls → loader error `TEMPLATE_PATH_UNSAFE` source `env`.
  - else dir = value.
- Explicit `file`/`dir` options validation: if provided must be non-empty string
  no C0/NUL; if provided undefined/null treat absent; non-string/other →
  loader error `TEMPLATE_PATH_UNSAFE` (or throw? Return structured since loader
  is fail-closed). `file` and `dir` both absent → env fallback. Both present →
  process file then dir. If file fails, stop atomically and return error
  (don't load dir). If file ok then dir fails → return error zero templates.
- Error accumulation and atomic: could collect first error only or all? To
  ensure deterministic, collect errors in order and continue validating other
  files? Simpler stop at first fatal per source? For directory mixed valid+invalid
  test, error should mention invalid file; stopping at first sorted invalid is
  deterministic and avoids extra reads; atomic zero templates. Should we continue
  to collect all errors? Collecting more could be useful but allows DoS reading
  many files? Bounded 64; either fine. Let's design: collect errors across
  candidates up to processing all candidates? If a candidate fails JSON parse,
  continue next candidates to report multiple? Atomic semantics only; complexity
  low. But if symlink entry found while scanning, maybe fail immediately? I'll
  specify deterministic "process candidates in order; collect structured errors
  for all processed candidates (max 64), still load none if any error; first
  error sets top-level code" — but definition validation / example compile may
  be done later; simpler: **fail-fast in deterministic order**: first error by
  source order (file then sorted dir entries; directory scan errors are source
  errors before candidates) returns immediately with that single error (errors
  array length 1). Is that acceptable structured error model? Yes; `errors`
  array exists for future/multiple but lock: loader returns one error entry on
  first fatal error (array `[error]`). Tests simpler. But Codex might prefer
  reporting all; not security issue. Let's lock: loader fails fast on first
  error in deterministic source/entry order; error entry in `errors[0]`,
  top-level `code` equal entry `.code`. Collision detection happens after all
  definitions built (need know all names); on collision return
  `TEMPLATE_NAME_CONFLICT` entry [one]. Duplicate names within load can be
  detected incrementally as we build sorted templates; still fail fast; but
  order: base collision check per candidate could happen before loading later
  files; either way zero templates. To ensure a built-in collision test with
  valid JSON gets `TEMPLATE_NAME_CONFLICT`, check reserved/base collision right
  after each definition builds; duplicate external names when inserting into
  Map; fail fast. That's fine. "Atomic" = no templates returned; loader doesn't
  mutate global.
- Template load result `sources: { file_count, dir_count }` — numbers of
  loaded templates from file/dir or sources scanned? Define `file_count` =
  number of template files successfully loaded from explicit file; `dir_count` =
  number of template files loaded from directory sources; env dir contributes to
  `dir_count`; `0` when none. No paths.
- Built template order: templates array sorted by name (not load order) for
  deterministic result; collisions detected during loading.
- Minimal example compile validation: `buildExternalTemplate` gets `secrets`
  from loader; compile minimal_example with fresh context `{ secrets }`; if
  `!result.ok` → fail `INVALID_EXTERNAL_TEMPLATE` with error entry field
  `minimal_example`, detail code `INVALID_EXAMPLE`, why generic
  `minimal_example did not compile: <error code>` (scrubbed), hint fix example;
  ensure no raw values in why. If ok, store scrubbed normalized example:
  how derive scrubbed example? Compile result doesn't expose scrubbed example
  object. We could deep-scrub example strings at definition validation (recursively
  over JSON primitives, bounded) using loader secrets + built-in redaction, then
  compile sanitized example. Let's define definition validator receives
  `secrets` and scrubs all string values in `minimal_example` (recursive
  allowlisted JSON types) and normalizes? Normalization of example strings might
  alter CRLF; apply same scrub only? To keep it simple: definition validator
  validates example is plain JSON object bounded (depth/keys/size), then
  builds a scrubbed deep copy by recursively mapping strings through
  `redactSensitiveText(scrubConfiguredSecrets(s, secrets))` (no newline/control
  normalization? If example has control chars compile will fail -> fail load; okay
  scrubbed copy drops secrets). Store scrubbed copy as `minimal_example`; compile
  check uses it. But if original example had a secret that was needed for pattern
  none (external fields have no patterns), scrubbing to `[REDACTED]` still
  compiles if lengths within; good. Lock this.
- Definition validation `secrets` passed for diagnostics and example scrub; if
  validator called standalone without secrets default `[]`.
- Loader error entry shape:
  - Loader-level: `{code, source:'file'|'dir'|'env', basename: string|null?,
    field?: string, detail_code?: string, why, hint}`
  - Definition validation wrapped: `{code:'INVALID_EXTERNAL_TEMPLATE',
    source, basename?, field:<declaration field path>, detail_code:<specific>,
    why, hint}`. Top-level `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE',
    errors:[...]}`. For multiple definition errors, how many? Fail fast could
    return first validation error only, but validator returns all errors; we can
    wrap all errors of the first invalid definition into loader errors array,
    top-level code `INVALID_EXTERNAL_TEMPLATE`. That's better: loader errors
    array can have N entries all same category; top-level code = first category.
    For JSON parse failure one entry. For collision one entry. Good. `sources`
    not returned on failure.
- For direct `validateExternalTemplateDefinition` unit tests, returns
  `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE', template, errors:[{field, code,
  why, hint}]}` with specific entry codes in `.code`.
- `buildExternalTemplate` returns frozen template object with `.source =
  'external'`, `.template_schema_version` maybe; `validate(input, context)` and
  `compile(input, context)` where context optional `{ secrets = [] }`; if
  context secrets non-array? normalize array of non-empty strings; combine with
  any secrets captured at load? At load we don't store secrets (avoid holding
  secrets memory); compile uses caller context secrets only + built-in
  redaction. Minimal example already scrubbed at load. Loader diagnostics use
  loader secrets. Fine.
- `getSchema()` returns deep clone built at load from definition + sanitized
  example; frozen template holds immutable schema template to clone each call.

### 9.4 Catalog implementation (`src/templates/index.mjs`)

```js
export function createTemplateCatalog({ external = [] } = {}) {
  // validate external array; each item must be object with valid name,
  // compile/validate/getSchema functions; duplicate names among external or
  // collision with base registry (getTemplate(name) !== null) or built-ins ->
  // throw TemplateRegistryError with .code='TEMPLATE_NAME_CONFLICT'
  // overlay = new Map(); entries frozen template objects
  // return frozen {
  //   listTemplates(): sorted names base + overlay,
  //   getTemplate(name): overlay.get(name) ?? baseRegistry.get(name) ?? null,
  //   listTemplateDescriptors(): sorted [{name, version, description, source}],
  //   compileTemplate(name, input, context)
  // }
}
```

- Base registry snapshot at each call? If catalog created then later global
  `registerTemplate` called, should catalog see it? For determinism, snapshot
  base names/entries at catalog construction (Map of base templates then overlay).
  Then no global mutation after affects catalog. CLI/MCP catalogs created once;
  fine. Collision checked against current base registry at creation. `source`:
  builtins list; overlay external; other base entries `custom`. Descriptor
  `version` template.version ?? null, `description` template.description ?? ''.
- Export `BUILTIN_TEMPLATE_NAMES`; also maybe global helper `listTemplateSources`
  not needed.
- `compileTemplate` global remains existing behavior.

### 9.5 Library public API (`src/index.mjs` exports)

Slice 1 additions:
`CONTRACT_CHANGE_TEMPLATE`, `CONTRACT_CHANGE_SCHEMA_VERSION`,
`DEFAULT_CONTRACT_CHANGE_OPTIONS`, `CONTRACT_CHANGE_JSON_SCHEMA`,
`CONTRACT_CHANGE_MINIMAL_EXAMPLE`, `contractChangeTemplate`,
`validateContractChangeInput`, `assertValidContractChangeInput` (if added),
`compileContractChangeInput`, `getContractChangeSchema`,
`TECH_DECISION_TEMPLATE`, `TECH_DECISION_SCHEMA_VERSION`,
`DEFAULT_TECH_DECISION_OPTIONS`, `TECH_DECISION_JSON_SCHEMA`,
`TECH_DECISION_MINIMAL_EXAMPLE`, `techDecisionTemplate`,
`validateTechDecisionInput`, `assertValidTechDecisionInput`,
`compileTechDecisionInput`, `getTechDecisionSchema`, `BUILTIN_TEMPLATE_NAMES`,
`createTemplateCatalog`.
Note existing `TemplateValidationError` and `prReviewTemplate` etc. unchanged.
No duplicate `getSchema` root export.

Slice 2 additions (distinct names):
`loadExternalTemplates`, `validateExternalTemplateDefinition`,
`buildExternalTemplate`, `parseStrictJson`,
`AGENT_LARK_TEMPLATES_ENV`, `MAX_TEMPLATE_FILE_BYTES`,
`MAX_TEMPLATE_JSON_DEPTH`, `MAX_TEMPLATE_DIR_ENTRIES`,
`MAX_TEMPLATE_FILES`, `MAX_EXTERNAL_FIELDS`, `MAX_EXTERNAL_BLOCKS`,
`ExternalTemplateLoadError`, `EXTERNAL_TEMPLATE_SCHEMA_VERSION`.
Also re-export existing registry functions already exported.

## 10. Error model & cross-surface contracts

### 10.1 Definition validation result

```json
{
  "ok": false,
  "code": "INVALID_EXTERNAL_TEMPLATE",
  "template": "bad-name-or-null",
  "errors": [
    {
      "field": "blocks[1].markdown",
      "code": "UNKNOWN_PLACEHOLDER",
      "why": "references an undeclared field",
      "hint": "Use only declared field names inside {{...}} placeholders."
    }
  ]
}
```

Detail codes locked: `UNKNOWN_FIELD`, `MISSING_FIELD`, `INVALID_TYPE`,
`INVALID_LENGTH`, `INVALID_CONTENT`, `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`,
`DUPLICATE_FIELD`, `RESERVED_FIELD_NAME`, `INVALID_PLACEHOLDER_SYNTAX`,
`UNKNOWN_PLACEHOLDER`, `PLACEHOLDER_NOT_ALLOWED`, `INVALID_WHEN_FIELD`,
`UNKNOWN_BLOCK_TYPE`, `FORBIDDEN_BLOCK_TYPE`, `INVALID_OPTION`,
`INVALID_EXAMPLE`, `FORBIDDEN_KEY`. (`FORBIDDEN_KEY` from parser/direct
validator maps loader top-level `FORBIDDEN_KEY` if parsed; direct validator
returns `INVALID_EXTERNAL_TEMPLATE` with entry code `FORBIDDEN_KEY`? For
consistency, parser catches in loaded files; direct validator entry code
`FORBIDDEN_KEY` and top-level `INVALID_EXTERNAL_TEMPLATE` unless caller
`parseStrictJson`; document.)

### 10.2 Compile result envelopes

Success: `{ok:true, template, schema_version:'1.0', source:'external', request,
blocks, elements, card}` (`validate()` omits request/blocks/elements/card and
returns `{ok:true, template, schema_version:'1.0', source:'external'}`).
Failure: `{ok:false, code, template, missing, errors?}` where
`code` ∈ `MISSING_REQUIRED_EVIDENCE` | `INVALID_TEMPLATE_INPUT` |
`TEMPLATE_COMPILE_ERROR`; entries `{field, why, hint}` for missing and
`{field, code, why, hint}` for errors; all single-line scrubbed reasons/hints;
no raw input values.

### 10.3 Loader result & MCP startup error

Success: `{ok:true, templates:[frozen...sorted], sources:{file_count, dir_count}}`.

Failure: `{ok:false, code, errors:[{code, source, basename?, field?,
detail_code?, why, hint}]}` where top-level `code = errors[0].code`; loader
category codes:
`TEMPLATE_PATH_UNSAFE`, `TEMPLATE_IO_ERROR`, `TEMPLATE_FILE_TOO_LARGE`,
`TEMPLATE_DIR_TOO_MANY_ENTRIES`, `TEMPLATE_DIR_TOO_MANY_FILES`,
`TEMPLATE_DIR_EMPTY`, `INVALID_JSON`, `FORBIDDEN_KEY`,
`INVALID_EXTERNAL_TEMPLATE`, `TEMPLATE_NAME_CONFLICT`.
`source` ∈ `file|dir|env`; `basename` sanitized or `null`; `field` declaration/
JSON path (sanitized); `detail_code` definition detail code when applicable.
No absolute paths, env values, file contents, or raw secret values anywhere.

MCP startup error class `ExternalTemplateLoadError extends Error`:
- `.name = 'ExternalTemplateLoadError'`
- `.code = 'EXTERNAL_TEMPLATE_LOAD_ERROR'`
- `.cause_code = loaderResult.code`
- `.errors = scrubbed loader errors`
- `.message` single-line scrubbed `external template load failed (<cause_code>)`
- thrown by `createMcpServer` only when sources configured and loader fails.
`runMcpStdio` catches, writes `agent-lark-mcp: <message>\n` to stderr (scrubbed),
returns `1`; stdout gets nothing from startup.

### 10.4 CLI mapping table

| Situation | stdout | stderr | exit |
|---|---|---|---|
| `--list-templates` success | pretty JSON `{ok:true, templates:[...]}` | — | 0 |
| `--schema` success | pretty JSON schema | — | 0 |
| `--template` compile/dry-run success | existing JSON/pretty behavior | — | 0 |
| loader failure in template mode | compact JSON loader failure | `agent-lark-send: external template load failed (<code>).` (scrubbed) | 2 |
| external/internal compile failure | existing failure JSON | existing scrubbed single-line | 2 |
| unknown template (`--schema`/compile) | `UNKNOWN_TEMPLATE` + sorted `available_templates` | existing message | 2 |
| loader flags in disallowed mode | — | UsageError message + help hint | 2 |
| `--list-templates` combined with disallowed mode | — | UsageError message + help hint | 2 |

## 11. Threat model & security controls (adversarial checklist)

| Threat | Control | Verification |
|---|---|---|
| Arbitrary code execution via template content | Declarative JSON only; no JS evaluation/import/vm/require; static source assertions; only data copied into allowlisted objects | AC-9, AC-21; source grep test |
| Prototype pollution (`__proto__`/`constructor`/`prototype`) | Strict parser rejects forbidden keys at any depth; null-prototype containers; own-property reads; validator copies allowlisted fields only; no generic spreads | AC-8, AC-9; Object.prototype clean assertions with nested payloads |
| Path traversal / symlink escape | Explicit file/dir final symlink rejected; dir entries direct only, matching `.json` symlink/special fail closed; realpath containment inside canonical root; no recursion; filename regex | AC-15..17; temp-dir traversal/symlink tests |
| FIFO/device/TOCTOU blocking or swap | lstat pre-check + `O_NOFOLLOW|O_NONBLOCK` open + `fstat` `isFile()` + bounded fd read up to MAX+1 | AC-17; FIFO/symlink-swap fixtures (skip if platform lacks mkfifo) |
| Resource exhaustion (large files/dirs/depth/blocks/output) | 256 KiB file cap via fstat + bounded read; 1024 dir entries; 64 files; strict JSON depth 32; 32 fields; 32 blocks; MAX_BLOCKS 64; field/leaf/output caps; no user regex; linear scans | AC-11, AC-17, AC-9; boundary tests |
| Name shadowing / global state poisoning | Reserved built-ins + base registry collision check; intra-load duplicate check; atomic load; no global mutation; per-invocation/server catalog overlay | AC-18, AC-20; collision + isolation tests |
| Template injection / structural breakout | Placeholders only in declared leaf text fields; static types/tones/keys/options; tokenized single-pass join (no `replace` replacement patterns); values never re-scanned | AC-9, AC-12; `{{other}}`, `$&`, structural placeholder tests |
| Secret leakage | Scrub input values before normalization/length/control; scrub combined rendered leaves; scrub diagnostics/basenames/CLI/MCP/example/schema; active secrets from existing collectors | AC-13; direct, CLI, MCP, loader, schema leak tests |
| C0/C1 control injection / newline breaks | Multiline CRLF/CR→LF then reject disallowed controls; single-line fields/outputs/list items reject all C0/C1 incl. CR/LF/tab | AC-14; control-char matrix per field/output |
| Raw Card JSON/HTML/script injection | No raw block/card fields in v1; compile produces allowlisted blocks only; `validateBlocks` + `renderBlocksToElements` + shared card; static `img_key` pattern; no `payload` options | AC-9, AC-10, AC-12 |
| Malformed/ambiguous JSON | Fatal UTF-8 decode; BOM reject; duplicate-key reject; unpaired surrogates reject; trailing data/comments/escapes reject; finite numbers only | AC-8 |
| Error path/content disclosure | Diagnostics use generic why/hint, declared safe field names, sanitized basename ≤80; no raw keys/values/absolute paths/env/content; single-line truncated | AC-9, AC-13; leak assertions across surfaces |
| Partial config/registration | Atomic load returns zero templates on any error; MCP throws before serving; CLI exits 2 without compile/send | AC-18, AC-19, AC-20 |
| Unexpected env reads | Env dir only in template modes; explicit CLI/MCP flags override; env ignored in raw/lifecycle/receipt/help | AC-16, AC-19, AC-20 |
| Model-chosen arbitrary paths via MCP | No path args in MCP tool schemas; sources only startup options/env; existing 9 input schemas unchanged | AC-20 |
| ReDoS | No user-supplied regex; fixed allowlisted regexes are anchored/simple; linear placeholder scanner and strict JSON parser | AC-9, AC-21 |
| Schema/example leakage or mutation | `minimal_example` scrubbed/normalized at load and compile-validated; `getSchema()` deep-clones every call | AC-10, AC-13 |

## 12. Compatibility matrix

| Surface | Slice 1 change | Slice 2 change | Compatibility guarantee |
|---|---|---|---|
| `pr-review` template | None | None | Compile result, blocks, card, schema, reference JSON, defaults unchanged |
| `agent_hitl_v1` protocol | None | None | Raw requests/callbacks/store/receipt behavior unchanged |
| Global registry | Adds 2 built-ins | Adds `createTemplateCatalog`; no external registration | `registerTemplate` custom templates still work; duplicate protection preserved |
| `listTemplates()` | `['contract-change','pr-review','tech-decision']` | Same (externals only in catalog overlay) | Intentional expected-list updates in tests |
| CLI unknown `available_templates` | Gains 2 built-ins sorted | Includes catalog external names | Shape unchanged |
| CLI flags | Adds `--list-templates` | Adds `--template-file`, `--templates-dir`, env fallback | Existing flags/modes/exit behavior unchanged except documented usage guard |
| MCP tools | Descriptor `source` additive | External catalog/startup env; `runMcpStdio` startup error path | 9 tool names/input schemas unchanged; existing results shape compatible |
| Card 2.0 / blocks / table | New templates use unchanged blocks | External compiles to unchanged blocks | No renderer changes |
| Skill references | Adds 2 JSON refs; SKILL updated | SKILL/README/protocol/CHANGELOG updated | Drift test locks all refs; SKILL 35–50 lines |
| Dependencies/version | None | None | package.json deps/version untouched; Node built-ins only |
| Packaging | 0 `specs/` entries | 0 `specs/` entries | `package.json.files` unchanged |
| Store/receipt/lifecycle | None | None | Existing tests unchanged |

## 13. Slice dependencies & rollout

- **Gate 1**: Human approval of `04-contract.md`; no implementation before
  approval. LoopX goal binding deferred (`PENDING-GATE1-REGISTRATION`).
- **Slice 1** can be implemented/reviewed/merged independently:
  `S1-T1` (`contract-change`) and `S1-T2` (`tech-decision`) are independent test
  modules; `S1-T3` registry/discovery integrates them after both compile;
  `S1-T4` docs/schema drift; `S1-T5` slice verification.
- **Slice 2** stacks on Slice 1 (`BUILTIN_TEMPLATE_NAMES` and catalog base):
  `S2-T1` strict JSON → `S2-T2` definition/compiler/schema → `S2-T3` loader
  (uses parser + validator/builder) → `S2-T4` catalog/registry isolation →
  `S2-T5` CLI → `S2-T6` MCP → `S2-T7` scrubbing/docs/Skill/exports →
  `S2-T8` slice verification. `S2-T5` and `S2-T6` can start after `S2-T4`.
- No data migration, no store changes, no feature flag required; external
  loading is opt-in via explicit CLI flags/MCP options/env. Built-in templates
  are always available after Slice 1.
- Rollback: revert slice commits; no persisted state or schema changes exist.
  Built-ins become unavailable if Slice 1 is reverted; `pr-review` and all
  existing surfaces remain intact in any order.
