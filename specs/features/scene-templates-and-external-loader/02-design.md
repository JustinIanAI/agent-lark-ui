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
    ├─ registers pr-review (compat via shared sanitize), contract-change, tech-decision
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
         2. safe cross-platform filesystem read (macOS + Linux):
            reject NUL/C0 and `..`/path escape; canonicalize root with
            realpathSync; lstatSync reject symlinks along relative segments
            and final leaf/candidates; single open with
            O_RDONLY|O_NOFOLLOW|O_NONBLOCK; fstat regular file and size cap;
            read only from opened fd in 64 KiB chunks; bounded
            size/count/entries; fatal UTF-8 decode, reject BOM; same-UID
            parent rename/swap-and-restore on macOS is documented out-of-scope
            residual risk (no impossible guarantee)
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
| `src/templates/sanitize.mjs` | 1 | New shared domain-separated sanitization module: configured-first `scrubConfiguredSecrets`; `sanitizeTemplateText` (free-text: configured first, built-in Bearer/assignment + unsafe-URL-token scan including sensitive fragment tokens, clean URLs preserved, final configured re-scrub), `sanitizeTemplateUrl` (structured URL only for schema-confirmed URL fields or valid http(s) URL values; configured first, clears userinfo, removes sensitive query and `#fragment` params, sanitizes nested redirect URLs, falls back to full free-text pipeline when invalid/non-http(s), preserves clean URLs), `sanitizeTemplateSchemaLiteral` (configured-only for `$schema`/`$id`), `sanitizeTemplatePayload` (domain-aware bounded deep copy; generic `url`/`*_url` keys only use URL domain when value parses as valid http(s), CRLF/CR→LF, disallowed C0/C1→space), `sanitizeTemplateDiagnostic` (configured-first, `redactSensitiveText`, single-line C0/C1→space, trim, ≤300, re-scrub), `assertSingleLineClean`, `assertMultilineClean`; used by all built-in/external templates, catalog, CLI/MCP |
| `src/templates/pr-review.mjs` | 1 (compat) | Export surface and ordinary-input behavior unchanged; template methods accept optional `{secrets}` context and route input/output through shared sanitization per ADR-STL-012; `TemplateValidationError` remains the shared error class |
| `src/templates/contract-change.mjs` | 1 | New single-source Gate 1 template: constants/defaults/options, validation with `MISSING_REQUIRED_EVIDENCE` / `INVALID_TEMPLATE_INPUT`, `compileContractChangeInput`, block/card assembly, JSON Schema + minimal example, `contractChangeTemplate`, `getContractChangeSchema`; shared `TemplateValidationError` and sanitizer context |
| `src/templates/tech-decision.mjs` | 1 | New single-source trade-off template: alternatives validation, recommended-option consistency, comparison table + callouts, JSON Schema + minimal example, `techDecisionTemplate`, `getTechDecisionSchema`; shared `TemplateValidationError` and sanitizer context |
| `src/templates/index.mjs` | 1 + 2 | Register both built-ins; export `BUILTIN_TEMPLATE_NAMES`; add `createTemplateCatalog({external})` overlay with collision defense, sorted descriptors, compile delegation; sanitize descriptors/schema/compile outputs; keep existing exports/behavior |
| `src/templates/strict-json.mjs` | 2 | New zero-dependency strict JSON parser: depth/duplicate-key/forbidden-key/unpaired-surrogate rejection, null-prototype output |
| `src/templates/external-template.mjs` | 2 | New declarative definition validation, sanitized declaration view, template-string tokenization, budgeted single-pass interpolation compiler, input validation/scrubbing/normalization, schema + example generation, frozen external template object |
| `src/templates/external-loader.mjs` | 2 | New safe cross-platform file/dir/env source resolution (macOS + Linux, no `/proc/self/fd` or Linux-only gate): reject NUL/C0 and `..`/path escape; canonicalize root via `realpathSync`; `lstatSync` reject symlinks along relative segments/leaf/candidates; single `fs.openSync(resolvedPath, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` open; `fstatSync` `isFile()`/size cap; bounded fd-only read (64 KiB chunks ≤cap+1) with re-fstat; atomic load, collision detection, `ExternalTemplateLoadError`, structured loader error envelopes; honest local single-user threat model documents macOS same-UID parent swap-and-restore as out-of-scope residual risk |
| `src/index.mjs` | 1 + 2 | Export new template objects/functions/schemas/constants, catalog/loader/strict-json public APIs with distinct names |
| `src/decision-send.mjs` | 1 + 2 | CLI `--list-templates`, `--template-file`, `--templates-dir` (last-wins repeated flags), env fallback, catalog resolution for schema/compile, usage text, error mapping, full payload sanitization, scrubbed diagnostics |
| `src/mcp-server.mjs` | 2 | Startup external source options/env fail-closed load, per-server catalog, `source` descriptor field, all-template compile/getSchema with active secrets, full payload/error sanitization, `runMcpStdio` startup failure handling; 9 tool names/schemas unchanged |
| `bin/agent-lark-mcp.mjs` | 2 (verify only) | Thin wrapper; exit code from `runMcpStdio` propagates; no change required |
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
- `pr-review` exports, error shapes, ordinary-input outputs, schema and
  reference JSON remain byte-compatible for clean inputs (including valid
  `pr.url`/`review.url` fixtures and `$schema`); its implementation adopts
  domain-separated sanitization and optional `{secrets}` context without
  changing normal rendering. `src/templates/index.mjs` only gains registrations
  and catalog helpers.
- Sanitizer domains are explicit and never merged: configured secrets are
  scrubbed FIRST (exact + mixed-case/percent/`+` variants), then built-in
  regexes only on free-text/diagnostic domains; structured URL domain applies
  only to schema-confirmed URL fields or values parsing as valid `http(s)://`
  URLs, strips userinfo/sensitive query params/sensitive `#fragment` params and
  nested unsafe redirect URLs, and falls back to the full free-text pipeline for
  invalid/non-http(s) values (including arbitrary external fields named `url`/
  `*_url`); `$schema`/`$id` structural literals use configured-only scrub;
  blanket `redactSensitiveText` is never applied to URL/schema fields or free
  text that must preserve clean URLs.
- External loader works natively on **macOS and Linux** with the same
  canonical-root/`lstatSync`/`O_NOFOLLOW|O_NONBLOCK`/fd-only-read contract; its
  threat model is an honest local single-user CLI / stdio MCP scope where
  same-UID concurrent parent-directory swap-and-restore races on macOS (Node.js
  lacks `openat(2)` bindings) are documented out-of-scope residual risk rather
  than an impossible guarantee or a reason to fail closed on macOS.
- No generic deep merge/spread of untrusted objects into prototypes; construct
  fresh allowlisted objects.

## 3. Shared template conventions (built-in modules)

All three built-in templates follow `pr-review.mjs` conventions:

| Concern | Convention |
|---|---|
| Module metadata | `*_TEMPLATE`, `*_SCHEMA_VERSION = '1.0'`, `DEFAULT_*_OPTIONS` frozen |
| Template object | Frozen `{ name, version, description, validate(input, context?), compile(input, context?), getSchema(context?) }`; `registerTemplate()` clones/freezes it; note `getTemplate(name).compile !== moduleTemplate.compile` because registry clones/wraps functions (existing test convention); all methods sanitize per ADR-STL-012 |
| Validation result | `ok:true` success; failure `{ok:false, code:'MISSING_REQUIRED_EVIDENCE'|'INVALID_TEMPLATE_INPUT', template, missing:[{field,why,hint}], errors?:[{field,code,why,hint}]}`; immediately before return all diagnostics pass `sanitizeTemplateDiagnostic` and all success payloads domain-aware `sanitizeTemplatePayload` with active secrets (configured-first; clean URLs/`$schema` preserved) |
| Required failure mapping | Missing/blank/wrong-type/over-limit/control-invalid required evidence → `missing[]` (validation after scrub); semantic required mismatch follows same self-healing pattern |
| Optional/unknown failure mapping | Optional malformed values, unknown fields, sparse arrays, protocol option errors → `errors[]` under `INVALID_TEMPLATE_INPUT` (or attached to `MISSING_REQUIRED_EVIDENCE` when required missing too, matching `pr-review`); `tech-decision` duplicate alternative names use locked code `DUPLICATE_ALTERNATIVE_NAME` at `alternatives[i].name` |
| Input safety | Plain/null-prototype object check; no input mutation; forbidden keys rejected recursively; unknown top-level keys rejected without echo; dense arrays; scrub all free-text strings with configured-first free-text domain BEFORE pattern/length/control validation; URL fields (`contract.url`/`decision.url`/`pr.url`/`review.url`) pass structured URL-domain sanitizer before URL validation (only for valid http(s) URLs: clear userinfo, remove sensitive query params and sensitive `#fragment` params, sanitize nested redirect URLs; invalid/non-http(s) values fall back to full free-text pipeline; clean URLs preserved); control chars rejected via `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` in multiline after CRLF/CR→LF normalization, and all C0/C1 rejected in single-line/list items; `source_bot` own-property presence takes precedence over `source_agent` alias (exact `pr-review` behavior) |
| Options | Omit → template default options (approval kinds only); explicit array validated via `agent_hitl_v1` rules (2–4 for approval, 1–10 for single_choice/action_trigger external, unique ids, non-blank labels, style enum); all option text sanitized |
| DecisionRequest | `kind:'approval'` for built-ins, `allow_input` boolean default `false` explicit, `source_bot`/`source_agent` alias, optional `goal_id`/`item_id`/`urgency`/`expires_at`, protocol-normalized via `validateDecisionRequest`; only sanitized strings enter candidate |
| Card | `schema:'2.0'`, `config:{wide_screen_mode:true,update_multi:true}`, header title truncated ≤200, `template: headerTemplateFor(request)`, body `renderBlocksToElements(blocks)`; full result outward-sanitized and bounds re-validated fail-closed |
| Blocks | Safe 7-type IR only; `actions` last with normalized request; chunk markdown at `MAX_BLOCK_MARKDOWN - 256`; collapsible `expanded:false`; no raw Card JSON |
| Schema | `get*Schema(context?)` returns deep copy of `{template, schema_version, json_schema, minimal_example}`, sanitized with active secrets; `minimal_example` compiles `ok:true`; defensive copies |
| Errors | Shared `TemplateValidationError` imported from `src/templates/pr-review.mjs`; exposes `code`, `template`, `missing`, `errors`, `result`; assert helpers throw it; no separate error class per template |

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

Any other top-level key → `errors[]` `UNKNOWN_FIELD` at `field:'$'`, hint
listing allowed fields (safe built-in names); raw unknown key text is never
echoed. Forbidden keys rejected recursively `FORBIDDEN_KEY`. Contract nested
unknown key → `INVALID_TEMPLATE_INPUT` error at `contract` (no raw key echo).
Sparse arrays rejected with `SPARSE_ARRAY` errors. Free-text inputs are
sanitized with configured-first free-text domain and `contract.url` passes
structured URL-domain sanitization (valid http(s) only: strip userinfo/
sensitive query and fragment params; invalid/non-http(s) fallback free-text)
before validation; success/error outputs pass domain-aware outward
sanitization with active secrets (clean URLs and `$schema` preserved).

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

- `name` trimmed; blank rejected; duplicate trimmed names fail
  `INVALID_TEMPLATE_INPUT` with locked error code
  `{field:'alternatives[i].name', code:'DUPLICATE_ALTERNATIVE_NAME', why:
  'alternative names must be unique', hint:'Give each alternative a unique
  name.'}` (never a missing-evidence entry; keeps comparison/recommendation
  unambiguous).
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
Repeated value flags follow the existing parser rule: `--template-file` and
`--templates-dir` each take the **last occurrence** on the command line; a
flag with a missing value (next token starts with `--` or end of argv) or an
empty value throws `UsageError` (exit 2), locked with tests.
Deep sanitization boundary: every template result, descriptor list, schema,
dry-run blocks/card/elements, live-send request/card, loader result and error
payload written to stdout or sent is passed through domain-aware
`sanitizeTemplatePayload(value, activeSecrets)` (configured secrets first;
schema-confirmed URL fields or valid `http(s)://` URL values in `url`/`*_url`
keys use URL-domain incl. fragment stripping, invalid/non-http(s) values fall
back to full free-text pipeline; `$schema`/`$id` structural configured-only;
other strings free-text with clean URLs preserved); every stderr diagnostic
uses configured-first `sanitizeTemplateDiagnostic`; template
compile/validate/getSchema calls receive `{secrets: activeSecrets}`. No
unsanitized payload is emitted or sent.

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
4. If load returns `ok:false`: sanitize its payload with active secrets, write
   compact JSON result to stdout (`JSON.stringify(sanitizedResult)`) and one
   `sanitizeTemplateDiagnostic`-scrubbed stderr diagnostic
   `agent-lark-send: external template load failed (<code>).`; return `2`.
5. Build `catalog = createTemplateCatalog({ external: result.templates })` in
   Slice 2 (Slice 1: base registry view helpers). Use `catalog` for
   `--list-templates`, schema resolution, compile resolution, unknown-template
   `available_templates`.
6. `--list-templates`: build descriptors (built-ins + externals sorted), pass
   the whole payload through `sanitizeTemplatePayload(payload, secrets)` and
   output 2-space pretty JSON; return 0.
7. `--schema`: resolve template (name sanitized in unknown-template error);
   missing → `UNKNOWN_TEMPLATE` with sorted `available_templates` (sanitized
   JSON stdout), exit 2; present → call `template.getSchema({ secrets })`,
   pass payload through domain-aware `sanitizeTemplatePayload(payload,
   secrets)`, pretty JSON, exit 0; same failures as existing behavior.
8. `--template` compile/send: resolve template; unknown → existing
   `UNKNOWN_TEMPLATE` envelope with sorted available list (sanitized), exit 2;
   compile via `template.compile(parsed, { secrets })` for every template
   (built-in and external; `pr-review` included); domain-aware sanitize the
   complete result/error payload with active secrets before validation/emission;
   re-validate any post-sanitize bounds/card invariants fail closed
   (`TEMPLATE_COMPILE_ERROR`); apply existing result validation/error/
   exit-code handling, `--dry-run --json` includes sanitized `template`,
   `blocks`, `card`; dry-run/live send use only sanitized payloads.
9. Live send/dry-run behavior for compiled requests unchanged otherwise; the
   request/card sent over the network is the sanitized object, never raw
   compiled pre-sanitize data.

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
  `custom`; the complete result payload is passed through domain-aware
  `sanitizeTemplatePayload(payload, activeSecrets())` before return
  (configured-first; descriptors text sanitized; identifiers preserved for
  clean inputs).
- `get_decision_template_schema` resolves via catalog; unknown returns
  `UNKNOWN_TEMPLATE` with sorted `catalog.listTemplates()`; calls
  `template.getSchema({ secrets: activeSecrets() })`; payload passed through
  domain-aware `sanitizeTemplatePayload(payload, activeSecrets())` before
  return; behavior otherwise unchanged.
- `send_decision_card`: when `template` provided, resolves via catalog and calls
  `template.compile(payload, { secrets: activeSecrets() })` for every template
  including `pr-review` (wrapper pre-sanitizes input context and post-sanitizes
  outputs); dry-run previews sanitized `blocks/card` as existing; live send
  uses the sanitized compiled request/card only; all successful and error tool
  results pass through domain-aware `sanitizeTemplatePayload` / configured-first
  `sanitizeTemplateDiagnostic` with active secrets and C0/C1 normalization
  (clean URLs/`$schema` preserved; valid URL fields/values strip userinfo,
  sensitive query params, sensitive fragment params, and nested unsafe redirect
  URLs; non-URL values in arbitrary `url`/`*_url` keys use full free-text
  sanitizer); post-sanitize bounds/card failure is fail-closed `INTERNAL_ERROR`
  with scrubbed message. Existing tool error envelopes remain compatible.
- Odd/unknown template name in any tool error is sanitized with active secrets
  and single-line diagnostic normalization before echo.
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
| `description` | yes | string 1–200 single-line | Control-checked; scrubbed with loader secrets at load; used in list descriptor |
| `kind` | no | enum `approval|single_choice|action_trigger` | Default `approval`; exact `DECISION_KINDS` from `src/hitl-protocol.mjs` |
| `title_template` | yes | template string | Raw ≤ `MAX_EXTERNAL_TEMPLATE_STRING_CHARS` (20000 code units), ≤64 placeholders; compiled output non-blank single-line ≤200 |
| `summary_template` | yes | template string | Raw ≤20000, ≤64 placeholders; compiled output non-blank multiline text ≤4000; CRLF/CR→LF; no disallowed controls |
| `fields` | yes | dense array 1–32 | Field definitions §7.2; unique names; exact `RESERVED_FIELD_NAMES` forbidden with `RESERVED_FIELD_NAME` |
| `options` | per kind | dense array | `kind:'approval'`: optional, omitted → compiler omits so protocol injects `DEFAULT_APPROVAL_OPTIONS`; when present exactly 2–4 options. `kind:'single_choice'|'action_trigger'`: REQUIRED exactly 1–10 options; omission fails `INVALID_OPTION`. Each option allows static keys `id,label,style,description,button_label` (no `payload`, no placeholders, no unknown keys); sanitized then validated by protocol rules |
| `subject` | no | object exact keys `id_template?, revision_template?` | Template strings ≤20000 raw and ≤64 placeholders each; compiled values trimmed, single-line, ≤200; empty renders omitted |
| `blocks` | yes | dense array 1–32 | Declarative block templates §7.3 |
| `minimal_example` | yes | plain object | Recursively scanned for forbidden keys, strings scrubbed/normalized with loader secrets, then must compile `ok:true` with `{secrets}`; failure wraps as loader `INVALID_EXTERNAL_TEMPLATE` detail `INVALID_EXAMPLE`; stored scrubbed copy returned by `getSchema()` |

`kind`, `options` count/defaults, and `allow_input` semantics are locked to
`validateDecisionRequest()`/`src/hitl-card.mjs` (see §7.2 implicit fields).
Runtime input `allow_input` is optional boolean default `false`, passed through
for every kind; the card renderer uses the remark form only for
`kind:'approval' && allow_input !== false`.

Unknown keys, forbidden keys (`__proto__`, `constructor`, `prototype`), wrong
types, duplicate keys (parser), unsupported version, or control chars fail
declaration validation with structured errors; declaration validation is
atomic (no template built unless all checks pass). Every object in the
declaration (root, fields, subject, blocks, options, minimal_example, payloads)
is scanned for exact forbidden keys before unknown-key checks; unknown keys
fail `UNKNOWN_FIELD` at the containing object path without echoing raw key
text.

### 7.2 Field definitions

Allowed keys `name`, `type`, `required`, `max_length`, `single_line`,
`description`, `hint`; unknown keys rejected.

| Key | Required | Type / bounds | Default / notes |
|---|---|---|---|
| `name` | yes | string `^[a-z][a-z0-9_]{0,39}$` | Unique; not in exact locked `RESERVED_FIELD_NAMES = {__proto__, constructor, prototype, request_id, source_bot, source_agent, goal_id, item_id, kind, title, summary, detail_markdown, urgency, expires_at, allow_input, options, images, tables, subject_id, subject_revision}` (`RESERVED_FIELD_NAME`) |
| `type` | yes | enum `string|string_list` | No object/number/boolean fields in v1 |
| `required` | no | boolean | Default `false` |
| `max_length` | no | integer | For `string`: default `2000`, range `1..20000`. For `string_list`: per-item default `200`, range `1..2000`; list item count fixed max `MAX_EXTERNAL_LIST_ITEMS = 20` (non-overridable) |
| `single_line` | no | boolean | Default `false`; allowed only for `string`; setting it on `string_list` fails `INVALID_CONTENT` (rejected, not ignored); list items are always single-line |
| `description` | no | string 0–200 single-line | Scrubbed with loader secrets at load; used in generated schema description; re-sanitized outward |
| `hint` | no | string 0–300 single-line | Scrubbed with loader secrets at load; used in self-healing `missing[].hint` (diagnostic-sanitized again); fallback generic hint if absent |

Implicit common input fields for external templates: exact locked allowlist
`request_id`, `source_bot`, `source_agent`, `goal_id`, `item_id`, `urgency`,
`expires_at`, `allow_input` (same rules as built-ins/protocol; `source_bot` own
property takes precedence over `source_agent` alias; `allow_input` optional
boolean default `false`, emitted explicitly for every kind). `options`,
`images`, `tables`, `kind`, `title`, `summary`, other protocol fields, nested
objects, and any unknown top-level inputs are NOT input fields for external
templates in v1 (options are static declaration only; compiler emits
protocol-default `images: []`, `tables: []`). Forbidden keys at any depth fail
`FORBIDDEN_KEY`; unknown top-level input keys fail `UNKNOWN_FIELD` at `$`
without echoing key text; wrong types for declared fields fail `INVALID_TYPE`.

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
| `table` | — | — | Not supported in external v1 (`UNKNOWN_BLOCK_TYPE`, locked code); built-ins cover tables |

Unknown block keys/types fail declaration validation (`UNKNOWN_FIELD` for
unknown keys at the block path without echoing key text; `UNKNOWN_BLOCK_TYPE`
for unsupported/unrecognized types including `table`; `FORBIDDEN_BLOCK_TYPE`
for compiler-owned `actions`). Every template-string leaf in the table has raw
length ≤ `MAX_EXTERNAL_TEMPLATE_STRING_CHARS` (20000) and ≤
`MAX_EXTERNAL_PLACEHOLDERS_PER_STRING` (64) placeholders. Placeholders are only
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
  immutable; literal segments are scrubbed/normalized with loader secrets at
  load; compilation joins literal/value pieces.
- Every raw template string is bounded to
  `MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20000` UTF-16 code units and at most
  `MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64` placeholders
  (`INVALID_LENGTH` exceeding either cap); tokens are linear scan, no regex
  backtracking.
- Compilation substitution is single-pass with pre-join saturated byte/char
  budgeting (ADR-STL-008): values are never scanned for placeholders;
  `$&`/`$'`/`$1`/backslashes remain literal (token append + join, not
  `String.prototype.replace` with replacement string); no recursive expansion;
  output cannot exceed per-leaf or `MAX_EXTERNAL_RENDERED_CHARS` budgets.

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
- Path format for error `field`: `$`, `$.foo`, `$[1].bar`; keys may be
  attacker strings so raw unknown key text is never echoed. Path segments use
  a key only when it matches the safe segment pattern
  `^[A-Za-z0-9_.:-]{1,64}$`; any other key renders as a fixed placeholder
  segment `[?]` while preserving array indices (e.g. `$[2].[?]`). Diagnostics
  never include the unsafe key text. Tests include secret-looking key names
  and assert they are not echoed.
- `parseStrictJson` never throws for malformed input; returns result.

## 9. External compiler, template object, loader, catalog

### 9.1 Definition validator (`validateExternalTemplateDefinition`)

Input: parsed null-prototype raw value, options `{ secrets = [], source? }`.
Before shape checks it recursively scans every object for exact
`FORBIDDEN_KEYS = ['__proto__','constructor','prototype']` via
`Object.getOwnPropertyNames`/own enumerable keys and rejects `FORBIDDEN_KEY`.
Returns `{ok:true, definition}` — a frozen **sanitized declaration view**
(loader `secrets` applied through domain-separated sanitizers: free-text
domain configured-first to `description`, field `description`/`hint`, template
literal segments, static option strings, static block values; generic
`url`/`*_url` keys use URL domain only when value parses as valid http(s) URL
else full free-text pipeline; `$schema`/`$id` structural configured-only;
free-text strings in `minimal_example`; CRLF/CR→LF for multiline; all
post-scrub bounds/controls/protocol revalidated) with tokenized template
strings, validated fields/blocks/options/subject, sanitized minimal_example
candidate — or `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE',
template: rawSafeNameOrNull, errors:[{field, code, why, hint}]}` with every
`why`/`hint` sanitized by `sanitizeTemplateDiagnostic` using the same secrets.
All validation runs on scrubbed values (scrub-before-validate); raw loader
secrets are not stored in the definition. Declaration error detail codes list
in ADR-STL-013. Examples:

- root not plain/null-proto object → `field:'$'`, `INVALID_TYPE`;
- `template_schema_version` missing/wrong → `UNSUPPORTED_TEMPLATE_SCHEMA_VERSION`
  or `MISSING_FIELD`;
- forbidden keys rejected at every object depth (root, fields, subject, blocks,
  options, minimal_example, payloads) before unknown-key checks →
  `FORBIDDEN_KEY`;
- unknown keys at any object level → `UNKNOWN_FIELD` at the containing object
  path with no raw key echo;
- field name in locked `RESERVED_FIELD_NAMES` → `RESERVED_FIELD_NAME`;
  duplicate field → `DUPLICATE_FIELD`; invalid type/max_length out of range/
  `single_line` on list → specific codes;
- placeholder parse errors, raw template string length >20000, or >64
  placeholders → field path of template string (`blocks[0].markdown`,
  `title_template`, `subject.id_template`, ...) and code
  `INVALID_PLACEHOLDER_SYNTAX`/`INVALID_LENGTH`;
- `when_field` unknown → `INVALID_WHEN_FIELD`;
- blocks actions/table/unknown/nesting/callout tone invalid etc. → code
  (`FORBIDDEN_BLOCK_TYPE` for `actions`, `UNKNOWN_BLOCK_TYPE` for `table`/
  unknown);
- options invalid shape/countForKind/static fields/payload/unknown keys →
  `INVALID_OPTION` (counts: approval explicit 2–4, single_choice/
  action_trigger required 1–10); protocol validation runs on the sanitized
  option view;
- `minimal_example` forbidden keys → `FORBIDDEN_KEY`; shape invalid →
  `INVALID_EXAMPLE`; compile check happens in `buildExternalTemplate` after
  scrubbing/normalizing the example: any failure is wrapped at load as loader
  error `{code:'INVALID_EXTERNAL_TEMPLATE', detail_code:'INVALID_EXAMPLE',
  field:'minimal_example', why:'minimal_example did not compile (<compile
  code>)', hint:'Fix minimal_example so it compiles against this template.'}`
  (no raw values, no nested raw errors; compile code is a fixed enum string).

### 9.2 Input validation/normalization for external compile

Implementation order (see ADR-STL-008):

1. `input` must be a plain `Object.prototype` or null-prototype object (not
   array/class instance). Before type checks, recursively scan every nested
   object/array in input (depth ≤32) with `Object.getOwnPropertyNames` for
   exact `FORBIDDEN_KEYS = ['__proto__','constructor','prototype']`; any hit
   fails `FORBIDDEN_KEY` field `$` no echo. Only own string keys are read
   (never inherited properties/symbols ignored/no getters invoked beyond own
   data descriptors; if an accessor/proxy throws, fail closed generic).
2. Top-level key allowlist = exact common implicit keys + declared field names.
   Unknown top-level keys return one error `{field:'$', code:'UNKNOWN_FIELD',
   why:'contains an unknown input field', hint:'Use only declared fields and
   supported common fields.'}` without echoing key text (duplicate unknown
   keys collapse to the same deterministic error list if multiple? Lock:
   emit one aggregated `UNKNOWN_FIELD` error at `$` if any unknown key exists).
   Declared field values must be `string`/`string_list`; nested object/number/
   boolean values → `INVALID_TYPE`.
   **Raw input budget before scrub**: sum UTF-16 code-unit lengths of all
   own accepted common string values (`request_id`, `source_bot`,
   `source_agent`, `goal_id`, `item_id`, `expires_at`), declared string
   values, and declared list item strings (only `typeof === 'string'` values;
   malformed types are not stringified); if total > `MAX_EXTERNAL_INPUT_CHARS`
   (262144) return `INVALID_TEMPLATE_INPUT` error `{field:'$',
   code:'INVALID_LENGTH', ...}` before creating scrubbed copies. Re-check the
   scrubbed total after scrubbing (fail closed `INVALID_LENGTH` on `$` if
   growth exceeds cap).
3. Common fields (sanitized **before** validation):
   - `request_id` required: scrub with `sanitizeTemplateText(value, secrets)`,
     then apply same rules/hint as pr-review; missing/invalid in `missing`
     (`field:'request_id'`).
   - `source_bot`/`source_agent`: exact `pr-review` alias precedence
     (`hasOwn(input,'source_bot') ? source_bot : source_agent`); scrub first;
     validate 1–64 non-blank single-line no controls; missing on `source_bot`.
   - `goal_id`/`item_id`/`urgency`/`expires_at`/`allow_input`: sanitize strings
     with shared helper before protocol validation at step 6; errors map to
     `errors` (INVALID_TEMPLATE_INPUT) with field paths from protocol. Protocol
     error messages don't echo values. `allow_input` must be boolean when
     present, defaults `false`; compiler always emits explicit boolean.
4. Declared fields (validation after scrub-before-validate):
   - Read only own property. For `string`: if own & value !== undefined &&
     value !== null: must be string else required → missing entry / optional →
     error INVALID_TYPE. Scrubbing: `value = sanitizeTemplateText(value,
     secrets)`. Then normalize newlines for multiline:
     `value.replace(/\r\n?/g, '\n')`; for `single_line === true` reject
     `[\u0000-\u001f\u007f-\u009f]` (all controls) on the scrubbed value;
     multiline reject `[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`.
     Trim. Blank/empty → missing if required (absent/null/undefined "is
     required", blank "must not be blank"); optional → absent (`null`).
     Length check on final scrubbed/trimmed text > max_length → required
     missing entry (`must be at most N characters`) / optional error
     INVALID_LENGTH. Store trimmed normalized string.
   - For `string_list`: if absent/null → missing if required else absent.
     Non-array → required missing "must be an array of strings" else error
     INVALID_TYPE. Sparse array → errors `SPARSE_ARRAY` (even if required;
     structural non-array/empty/over-count checks stay in missing for required,
     while sparse/item errors go to errors). Locked mapping:
       - required absent/null → missing `is required`; non-array → missing
         `must be an array of strings`; length 0 → missing `must contain at
         least one item`; length > `MAX_EXTERNAL_LIST_ITEMS` (20) → missing
         `must contain at most 20 items`;
       - optional absent/null → absent; non-array → errors INVALID_TYPE; empty
         array → treated as absent (renders empty, no error); length > 20 →
         errors INVALID_LENGTH;
       - both: sparse holes → errors SPARSE_ARRAY on `field[i]`; non-string
         item → errors INVALID_TYPE (not stringified); each string item scrub
         with `sanitizeTemplateText` first, reject all C0/C1
         `[\u0000-\u001f\u007f-\u009f]`, trim, blank → errors
         INVALID_CONTENT, length > max_length → errors INVALID_LENGTH; store
         trimmed sanitized. Raw total budget from step 2 already bounded all
         item strings before scrub; re-check total after scrub.
     If required field also had item errors, missing may be non-empty; errors
     cause INVALID_TEMPLATE_INPUT (no missing) when missing empty. If both
     missing non-empty and errors present, return `MISSING_REQUIRED_EVIDENCE`
     with both arrays (matches built-in shape).
5. If missing non-empty → return `MISSING_REQUIRED_EVIDENCE` with
   `missing` and `errors` if non-empty. Else if errors non-empty → return
   `INVALID_TEMPLATE_INPUT` `{template, missing:[], errors}`. All
   why/hint strings pass `sanitizeTemplateDiagnostic` with active secrets.
6. Render template strings with pre-join budget (helper
   `renderBudgetedTokens(tokens, fields, leafMax, path, state)`):
   - `state.renderedTotal` starts at 0 and is shared across title, summary,
     subject fields, and every block leaf; global cap
     `MAX_EXTERNAL_RENDERED_CHARS = 262144`.
   - Prepared values are already sanitized/trimmed/bounded (absent optional →
     `''`; `string_list` item count ≤20). **Before allocating any `pieces[]`
     entry, expanded list string, or joined output**, compute the predicted
     length using saturating arithmetic (`cap = leafMax + 1` and remaining
     total `MAX_EXTERNAL_RENDERED_CHARS - state.renderedTotal`):
     - literal piece: `token.text.length`;
     - string field: `value.length`;
     - list field: `0` when empty, otherwise
       `sum(item.length + 2) + (count - 1)` (without constructing `- item`
       strings);
     - accumulate with `add = (a,b) => (a > cap - b ? cap : a + b)`; if
       predicted length > `leafMax` or predicted + `state.renderedTotal` > global
       cap, immediately add structured error `{field:path,
       code:'INVALID_LENGTH', ...}` under `INVALID_TEMPLATE_INPUT` and return
       with **zero output allocation**.
   - Only after the budget passes: build `pieces[]` in a single pass over
     immutable tokens (literal text or prepared field value; list builds
     `items.map(x => '- ' + x).join('\n')` once), `output = pieces.join('')`,
     then `output = sanitizeTemplateText(output, secrets)` (free-text domain:
     configured secrets first, then built-in scan preserving clean URLs, final
     configured re-scrub), normalize/validate
     per target, and **re-check** `output.length <= leafMax` and
     `state.renderedTotal + output.length <= MAX_EXTERNAL_RENDERED_CHARS`
     after scrubbing; add `output.length` to `state.renderedTotal`. Any
     post-scrub overflow fails closed `INVALID_TEMPLATE_INPUT`
     `INVALID_LENGTH` at `path`. No truncation.
   - Target rules:
       - `title_template` → single-line; reject all C0/C1 controls; trim;
         non-blank required; length ≤200; error field `title_template` code
         `INVALID_CONTENT`/`INVALID_LENGTH`.
       - `summary_template` → normalize CRLF/CR→LF; trim; non-blank; length
         ≤4000; reject disallowed controls (tab/LF allowed); error field
         `summary_template`.
       - subject templates → optional; render per path
         `subject.id_template`/`subject.revision_template`; trim; empty →
         omit subject field; else reject all C0/C1, non-blank, ≤200; error
         field path.
   - Errors from this step return `INVALID_TEMPLATE_INPUT` (after missing
     check); all diagnostics sanitized with active secrets.
7. Candidate DecisionRequest (fresh plain object, own allowlisted fields only):
   ```
   { request_id, source_bot, kind: definition.kind, title, summary,
     // subject_id / subject_revision only when non-empty rendered
     // options: only when declaration supplies static options (sanitized view)
     ...(hasStaticOptions ? { options: cloneStaticOptions(definition.options) } : {}),
     // optional common from input via own-property checks:
     ...(hasOwn(input,'goal_id') ? {goal_id: ...} : {}), item_id, urgency, expires_at,
     allow_input: hasOwn(input,'allow_input') ? input.allow_input : false
   }
   ```
   Per-kind alignment with `validateDecisionRequest()`:
   - `kind:'approval'`: if declaration omitted `options`, candidate omits
     `options`; protocol injects `DEFAULT_APPROVAL_OPTIONS`; explicit options
     already validated 2–4.
   - `kind:'single_choice'|'action_trigger'`: declaration validation required
     explicit 1–10 options, so candidate always includes sanitized static
     `options`; no defaults injected by v1.
   - `allow_input`: explicit boolean default `false` for all kinds; passed
     through protocol; card renderer (`src/hitl-card.mjs`) uses remark form only
     for approval and `allow_input !== false`.
   Run `validateDecisionRequest(candidate)`; map errors:
   - option errors → `missing` entries on `options` with protocol hints
     (matching built-in) or `errors`; static options already validated at load,
     so remaining protocol mismatch is unexpected and mapped fail-closed to
     `INVALID_TEMPLATE_INPUT` errors (never silently defaulted);
   - other errors → `errors` with field path stripped `$.`, hint protocol.
   If protocolMissing non-empty → `MISSING_REQUIRED_EVIDENCE` with
   missing/errors; else if errors → `INVALID_TEMPLATE_INPUT`; else proceed with
   `normalizedRequest = protocolResult.request` (sanitized; carries
   protocol-normalized options/defaults/images/tables). Static options contain
   no placeholders/payload and were sanitized at load; final request/options
   pass `sanitizeTemplatePayload` outward before return/send.
8. Blocks:
   - Iterate declaration blocks in order; if `when_field` and prepared field
     absent/blank/empty list → skip.
   - Build each block from the sanitized declaration view only (allowlisted
     static fields; no spread), using `renderBudgetedTokens` with the shared
     `state.renderedTotal` budget for every interpolated leaf:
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
   - Each render pre-checks predicted length against explicit leaf cap and
     remaining global `MAX_EXTERNAL_RENDERED_CHARS`; leaf caps markdown
     ≤20000, callout/collapsible title ≤200, image alt ≤200; after join scrub
     with active secrets, re-check caps, normalize controls (single-line reject
     all C0/C1; markdown CRLF/CR→LF then reject disallowed controls), and fail
     closed `INVALID_TEMPLATE_INPUT` error field `blocks[i].<field>` code
     `INVALID_LENGTH`/`INVALID_CONTENT` (no allocation past budget). Blank
     markdown/title fails `INVALID_CONTENT` via mapping `MISSING_FIELD`, hint
     referencing declaration block.
   - If rendered block count (including actions) > 64 → `INVALID_TEMPLATE_INPUT`
     error `blocks` `INVALID_LENGTH` hint reduce blocks.
   - Append `{type:'actions', request: normalizedRequest}`.
   - Call `validateBlocks(canonicalBlocks)`: any error fails closed; deterministic
     bound/blank errors map to `INVALID_TEMPLATE_INPUT` field paths, unexpected
     internal failures to `TEMPLATE_COMPILE_ERROR`; diagnostics sanitized.
9. Card build & outward sanitization:
   - `elements = renderBlocksToElements(canonicalBlocks)` (will re-validate;
     catch unexpected → return `TEMPLATE_COMPILE_ERROR` with generic sanitized
     error).
   - Card header title `truncateText(`[${definition.template} · ${normalizedRequest.source_bot}] ${normalizedRequest.title}`, 200)` using sanitized values; `template: headerTemplateFor(normalizedRequest)`.
   - Apply domain-aware `sanitizeTemplatePayload(result, secrets)` to the
     complete success result (request, options, blocks, elements, card,
     title/summary/subject; configured-first; valid URL fields/values use URL
     domain incl. fragment stripping, invalid/non-http(s) `url`/`*_url` values
     fall back to free-text; `$schema`/`$id` structural configured-only; other
     strings free-text with clean URLs preserved), then re-run
     protocol/blocks/card bounds/control
     validation against the
     sanitized result; any failure returns `TEMPLATE_COMPILE_ERROR` with
     scrubbed generic message (never emit unsanitized or over-limit data).
   - Return `{ok:true, template, schema_version:'1.0', source:'external',
     request, blocks, elements, card}` with sanitized copies.
10. `validate(input, context?)` runs steps 1–5 and candidate protocol
    validation (step 7) without building blocks/card; on success returns
    `{ok:true, template, schema_version:'1.0', source:'external'}` with
    diagnostics/outward sanitization; context `{secrets}` optional, default
    `[]`.

`getSchema(context?)` generated from the sanitized declaration view and passed
through domain-aware `sanitizeTemplatePayload(payload, context?.secrets ?? [])`
on each call (`$schema` uses configured-only structural domain, so
`https://json-schema.org/draft/2020-12/schema` remains exact; schema-free text
descriptions use configured-first free-text domain; example still compiles):
```
{
  template: sanitizedTemplateName,
  schema_version: '1.0',
  json_schema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: `agent-lark-ui ${template} external template input`,
    description: sanitizedDefinitionDescription,
    type: 'object',
    additionalProperties: false,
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
        string_list -> {type:'array', minItems: required?1:0, maxItems: MAX_EXTERNAL_LIST_ITEMS (20),
                        items:{type:'string', minLength:1, maxLength}}
    }
  },
  minimal_example: deepCopyOfStoredSanitizedExample
}
```
Kind/options note: external input schema does not accept `kind` or `options`
(static declaration), `kind` is fixed to the declaration's protocol enum, and
`allow_input` is boolean default `false` matching `validateDecisionRequest()`;
options count rules (approval omitted or 2–4; single_choice/action_trigger
1–10) are declaration validation, not runtime input. `getSchema(context?)`
deep-clones every call and re-sanitizes via domain-aware
`sanitizeTemplatePayload(payload, context?.secrets ?? [])` (free-text domain
configured-first preserving clean URLs, valid `http(s)://` URL values in
`url`/`*_url` use URL domain incl. fragment stripping, invalid/non-http(s)
values use full free-text, structural configured-only for `$schema`/`$id`, plus
C0/C1 policy); mutation of returned
schema doesn't affect the template; missing context defaults `secrets: []`.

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
export const MAX_EXTERNAL_LIST_ITEMS = 20;
export const MAX_EXTERNAL_TEMPLATE_STRING_CHARS = 20000;
export const MAX_EXTERNAL_PLACEHOLDERS_PER_STRING = 64;
export const MAX_EXTERNAL_INPUT_CHARS = 262144;
export const MAX_EXTERNAL_RENDERED_CHARS = 262144;
export const MAX_DIAGNOSTIC_CHARS = 300;
export const EXTERNAL_TEMPLATE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/;
export const TEMPLATE_BASENAME_DIAG_MAX = 80;
export const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
```

Path/identity helpers and threat model (locked, cross-platform macOS + Linux):

- **Honest local single-user threat model**: `agent-lark-ui` is a local
  single-user CLI / stdio MCP tool. The loader defends against misconfigured
  path traversal (`..`), symlinks pointing outside the configured root,
  symlink loops, non-regular files (FIFO/device/socket/directory), oversized
  files, prototype pollution, arbitrary code execution, and secret leakage.
  Same-UID concurrent attacker parent-directory swap-and-restore races on
  macOS (where Node.js lacks `openat(2)` fd-relative bindings) are explicitly
  documented as **out-of-scope residual risk** rather than claiming an
  impossible guarantee or disabling macOS. External loading works natively on
  both macOS and Linux via the same contract below; there is no
  `process.platform === 'linux'` gate, no `/proc/self/fd` dependency, and no
  `O_CLOEXEC` requirement.
- `hasPathControl(value)`: reject NUL/C0 controls
  (`[\u0000-\u001f\u007f]`; spaces allowed).
- `safeBasename(filePath)`: `path.basename(filePath)`; keep only if it matches
  `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, truncate to 80, then scrub with the
  free-text domain sanitizer (`sanitizeTemplateText(..., secrets)`);
  otherwise `null`.
- `rejectTraversal(rawPath)`: split the user path on path separators and
  reject any `..` segment (`TEMPLATE_PATH_UNSAFE`); after `path.resolve`,
  verify relative containment with `path.relative(canonicalRoot, candidate)`
  (reject absolute or `..`-escaping results). Reject non-string/empty and
  NUL/C0 values.
- `lstatNoSymlink(path)`: `fs.lstatSync(path)` rejects a symbolic link
  (`isSymbolicLink()`) or symlink loop (`ELOOP`) with
  `TEMPLATE_PATH_UNSAFE`; relative segments below the canonical root are
  checked individually, and symlinked final leaves/candidates are rejected.
  Canonicalizing system ancestors such as macOS `/var → /private/var` via
  `realpathSync` is allowed.
- Directory entry filename match exact `EXTERNAL_TEMPLATE_FILENAME_RE`;
  non-matching names are ignored (dotfiles/subdirs/non-json); any matching-name
  entry that is a symlink or non-regular file (directory/FIFO/socket/device)
  fails closed `TEMPLATE_PATH_UNSAFE`.
- `O_NOFOLLOW` and `O_NONBLOCK` from `fs.constants` are required for leaf and
  candidate opens (available on macOS and Linux); if unavailable, fail closed
  `TEMPLATE_PATH_UNSAFE` rather than dropping flags. With zero configured
  sources, return `{ok:true, templates:[], sources:{file_count:0, dir_count:0}}`
  without touching any path.

Cross-platform open/read algorithm (locked, identical macOS + Linux):

- **Explicit file**: validate controls/traversal → `resolved =
  path.resolve(filePath)` → reject final leaf symlink via
  `lstatSync(resolved)` → canonicalize parent root
  `canonicalRoot = realpathSync(path.dirname(resolved))` → leaf
  `resolvedPath = path.join(canonicalRoot, basename)` with containment check
  (`path.dirname(resolvedPath) === canonicalRoot`, safe basename; path escape
  fails `TEMPLATE_PATH_UNSAFE`) → `lstatSync(resolvedPath)` verifies regular
  file and rejects symlink → open exactly once with
  `fs.openSync(resolvedPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`; map
  `ELOOP`/`ENOTDIR`/`EISDIR` to `TEMPLATE_PATH_UNSAFE`, `ENOENT`/`EACCES` to
  `TEMPLATE_IO_ERROR`. `st = fstatSync(fd)` must have `st.isFile()` true; size
  > `MAX_TEMPLATE_FILE_BYTES` → `TEMPLATE_FILE_TOO_LARGE`. Read **only from
  the opened fd** in 64 KiB chunks (`fs.readSync(fd, buf, 0, 65536, null)`)
  accumulating at most `MAX_TEMPLATE_FILE_BYTES + 1` bytes; total > cap →
  `TEMPLATE_FILE_TOO_LARGE`; after read re-`fstatSync(fd)` and require still
  regular with same `dev`/`ino`/size; close the fd in `finally`. Never
  `readFileSync(path)` or reopen by path. Same-UID concurrent parent-directory
  swap-and-restore on macOS is documented out-of-scope residual risk (Node.js
  lacks `openat(2)`); observable symlink/FIFO/size/traversal conditions fail
  closed.
- **Directory**: validate controls/traversal → reject final root symlink via
  `lstatSync(resolvedDir)` → `canonicalRoot = realpathSync(resolvedDir)` →
  verify `lstatSync(canonicalRoot).isDirectory()`; open root once with
  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and verify
  `fstatSync(dirFd).isDirectory()`; enumerate direct entries under
  `canonicalRoot` (`readdirSync(canonicalRoot, {withFileTypes:true})`),
  counting every entry and failing after 1024
  (`TEMPLATE_DIR_TOO_MANY_ENTRIES`) and matching candidates after 64
  (`TEMPLATE_DIR_TOO_MANY_FILES`); zero matching → `TEMPLATE_DIR_EMPTY`; no
  recursion; non-matching names ignored. Each matching candidate uses
  `entryPath = path.join(canonicalRoot, basename)`, verifies
  `path.dirname(entryPath) === canonicalRoot`, rejects symlink/non-regular
  entries via `lstatSync(entryPath)` (`TEMPLATE_PATH_UNSAFE`), opens once with
  `fs.openSync(entryPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`, verifies
  `fstatSync(fd).isFile()` and applies the same size/bounded-fd-read/re-fstat
  rules as explicit files; close fds in `finally`; process candidates sorted
  by basename code-unit order. `O_NOFOLLOW` rejects symlink swaps (`ELOOP`);
  `O_NONBLOCK` + `fstat.isFile()` reject FIFO/device/socket candidates without
  blocking. Same-UID concurrent parent-directory swap-and-restore on macOS is
  documented out-of-scope residual risk, not claimed impossible; macOS remains
  supported.
- **Identity/residual scope**: identity checks use the single opened fd with
  `fstatSync(fd)` `isFile()`/`dev`/`ino` before and after reading; there is no
  reopen-by-path and no fallback that relaxes flags. The local single-user
  threat model explicitly excludes same-UID concurrent parent-directory
  rename/swap-and-restore races on macOS (Node.js lacks `openat(2)`); the
  loader does not claim that guarantee and tests must not assert an impossible
  atomic guarantee, while still testing observable symlink/FIFO/traversal/
  size fail-closed behavior and cross-platform positive loading on macOS and
  Linux.
- **Decode/parse**: after fd read, decode with
  `new TextDecoder('utf-8', { fatal: true })`; invalid UTF-8 → `INVALID_JSON`
  why `template file is not valid UTF-8`; leading U+FEFF BOM → `INVALID_JSON`
  why `UTF-8 BOM is not allowed`; then `parseStrictJson(text, { maxDepth: 32 })`
  and map parser failures per §10.3 (fixtures: invalid byte `0xff`, BOM bytes
  `EF BB BF`, 262145-byte file).
- **Env path value validation**: if `typeof env?.AGENT_LARK_TEMPLATES_DIR ===
  'string'`: `''` → no sources; contains NUL/C0 controls → loader error
  `TEMPLATE_PATH_UNSAFE` source `env`; else treat as one directory path (no
  delimiter splitting).
- **Explicit `file`/`dir` option validation**: provided value must be a
  non-empty string without C0/NUL; `undefined`/`null` means absent; non-string
  or invalid value returns structured loader error `TEMPLATE_PATH_UNSAFE`
  (never throws for expected config errors). Both absent → env fallback; both
  present → process file first then dir; any failure atomically returns zero
  templates (if file fails, directory is not read; if dir fails, zero templates
  returned).
- **Deterministic fail-fast**: sources/candidates processed in order (explicit
  file, then sorted dir basenames using code-unit `<` comparison); first fatal
  error returns immediately with `errors:[error]` and top-level `code =
  errors[0].code` (blocks, symlink, FIFO, size, UTF-8, JSON, definition). For
  the first invalid definition, all of that definition's sanitized declaration
  errors are wrapped as loader errors with `.code='INVALID_EXTERNAL_TEMPLATE'`,
  `.detail_code=<specific detail code>`, sanitized `field`, `why`, `hint`;
  top-level code is `INVALID_EXTERNAL_TEMPLATE`. Collisions with reserved/
  built-in/base-registry names or duplicate external names return one
  `TEMPLATE_NAME_CONFLICT` entry (checked incrementally after each valid
  definition builds; zero templates returned). No global registry mutation.
- **Result counts**: `sources.file_count` = templates successfully loaded from
  explicit file; `sources.dir_count` = templates loaded from directory sources
  (env dir contributes here); both 0 on failure; no paths. Success templates
  array sorted by template name.
- **Minimal example**: definition validator receives loader `secrets`; before
  storing/compiling it validates shape/forbidden keys, recursively sanitizes
  every example string through the domain-aware `sanitizeTemplatePayload`
  helper (configured-first; `$schema`/`$id` structural configured-only;
  `url`/`*_url` URL domain preserving clean URLs such as `pr.url`; other
  strings free-text), normalizes CRLF/CR→LF,
  rejects remaining disallowed C0/C1 via compile validation, and stores the
  scrubbed copy as `minimal_example`. `buildExternalTemplate` compiles that
  copy with `{secrets}`; failure returns loader entry
  `{code:'INVALID_EXTERNAL_TEMPLATE', detail_code:'INVALID_EXAMPLE',
  field:'minimal_example', why:'minimal_example did not compile (<compile
  code>)', hint:'Fix minimal_example so it compiles against this template.'}`
  (no raw values; `<compile code>` from fixed error-code enum, then diagnostic
  sanitized). Standalone validator default `secrets: []`.
- **Error entries**: loader-level `{code, source:'file'|'dir'|'env',
  basename: string|null, field?, detail_code?, why, hint}`; definition-wrapped
  entries `{code:'INVALID_EXTERNAL_TEMPLATE', source, basename, field,
  detail_code, why, hint}`; parser failure loader code `INVALID_JSON` with
  `detail_code` internal parser code (`INVALID_JSON`/`DUPLICATE_KEY`/
  `MAX_DEPTH`/`INVALID_UNICODE`), except forbidden-key hits surface loader
  code `FORBIDDEN_KEY`; all `why`/`hint` pass `sanitizeTemplateDiagnostic`
  with loader secrets; no absolute paths/env/content/raw values.
- **Template build/schema**: `validateExternalTemplateDefinition` returns
  direct `{ok:false, code:'INVALID_EXTERNAL_TEMPLATE', template, errors:[{
  field, code, why, hint}]}` with entry `.code` = specific detail code.
  `buildExternalTemplate` returns frozen template `{name, version, description,
  source:'external', template_schema_version:'1.0', validate(input, context?),
  compile(input, context?), getSchema(context?)}`; no loader secrets are stored
  on it (declaration/literals/example already sanitized at load; runtime
  context secrets applied per call). Context normalization: `context?.secrets`
  non-array → `[]`; filter non-empty strings; no secrets retained.
  `getSchema(context?)` clones a prebuilt immutable schema template and passes
  it through `sanitizeTemplatePayload(..., context?.secrets ?? [])` each call.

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

- Base registry snapshot at each call? Locked: snapshot base names/entries at
  catalog construction (Map of base templates then overlay). Global mutation
  after construction never affects an existing catalog. Collision checked
  against current base registry at creation. `source`: builtins list; overlay
  external; other base entries `custom`. Descriptor `version` template.version
  ?? null, `description` template.description ?? ''.
- `listTemplateDescriptors(context?)` and `listTemplates()` return fresh
  arrays; descriptors are sanitized with `context?.secrets ?? []` via
  `sanitizeTemplatePayload` before return. `compileTemplate(name, input,
  context?)` resolves template and delegates to `template.compile(input,
  context)`; errors/success payloads are sanitized with context secrets before
  return (fail-closed `TEMPLATE_COMPILE_ERROR` if post-sanitize bounds fail).
  Callers obtain schema via `catalog.getTemplate(name).getSchema(context)`
  (no separate catalog `getSchema` method); schema payloads are sanitized with
  active secrets by the template object and again at CLI/MCP outward boundary.
- Export `BUILTIN_TEMPLATE_NAMES`; no global external registration helper.
  Global `compileTemplate` remains existing behavior plus shared sanitization
  for built-ins per ADR-STL-012.

### 9.5 Library public API (`src/index.mjs` exports)

Slice 1 additions:
`CONTRACT_CHANGE_TEMPLATE`, `CONTRACT_CHANGE_SCHEMA_VERSION`,
`DEFAULT_CONTRACT_CHANGE_OPTIONS`, `CONTRACT_CHANGE_JSON_SCHEMA`,
`CONTRACT_CHANGE_MINIMAL_EXAMPLE`, `contractChangeTemplate`,
`validateContractChangeInput`, `assertValidContractChangeInput`,
`compileContractChangeInput`, `getContractChangeSchema`,
`TECH_DECISION_TEMPLATE`, `TECH_DECISION_SCHEMA_VERSION`,
`DEFAULT_TECH_DECISION_OPTIONS`, `TECH_DECISION_JSON_SCHEMA`,
`TECH_DECISION_MINIMAL_EXAMPLE`, `techDecisionTemplate`,
`validateTechDecisionInput`, `assertValidTechDecisionInput`,
`compileTechDecisionInput`, `getTechDecisionSchema`, `BUILTIN_TEMPLATE_NAMES`,
`createTemplateCatalog`. `assertValidContractChangeInput` and
`assertValidTechDecisionInput` are exact locked exports (not optional) and
throw shared `TemplateValidationError` with `.result`. Existing
`TemplateValidationError` and `prReviewTemplate` etc. remain exported and
backward compatible; `prReviewTemplate` methods gain optional
`context={secrets}` support. No duplicate `getSchema` root export.

Slice 2 additions (distinct names):
`loadExternalTemplates`, `validateExternalTemplateDefinition`,
`buildExternalTemplate`, `parseStrictJson`,
`AGENT_LARK_TEMPLATES_ENV`, `MAX_TEMPLATE_FILE_BYTES`,
`MAX_TEMPLATE_JSON_DEPTH`, `MAX_TEMPLATE_DIR_ENTRIES`,
`MAX_TEMPLATE_FILES`, `MAX_EXTERNAL_FIELDS`, `MAX_EXTERNAL_BLOCKS`,
`MAX_EXTERNAL_LIST_ITEMS`, `MAX_EXTERNAL_TEMPLATE_STRING_CHARS`,
`MAX_EXTERNAL_PLACEHOLDERS_PER_STRING`, `MAX_EXTERNAL_INPUT_CHARS`,
`MAX_EXTERNAL_RENDERED_CHARS`, `MAX_DIAGNOSTIC_CHARS`, `FORBIDDEN_KEYS`,
`RESERVED_FIELD_NAMES`, `ExternalTemplateLoadError`,
`EXTERNAL_TEMPLATE_SCHEMA_VERSION`. Also re-export existing registry
functions already exported.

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
`INVALID_EXAMPLE`, `FORBIDDEN_KEY`. `FORBIDDEN_KEYS` check applies at every
object depth in parser, direct validator, example, input and payloads; direct
validator entry code is `FORBIDDEN_KEY`, loader top-level code `FORBIDDEN_KEY`
for parser hits or `INVALID_EXTERNAL_TEMPLATE` + detail `FORBIDDEN_KEY` when
direct validation catches it. Unknown keys at any object level use
`UNKNOWN_FIELD` at the containing object path with no raw key echo. All
`field`/`why`/`hint` are sanitized and single-line.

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

**Threat model scope (honest local single-user)**: `agent-lark-ui` is a local
single-user CLI / stdio MCP tool. The loader and sanitizer defend against
misconfigured path traversal (`..`), symlinks pointing outside the configured
root, symlink loops, non-regular files (FIFO/device/socket/directory),
oversized files, prototype pollution, arbitrary code execution, and secret
leakage. Same-UID concurrent attacker parent-directory swap-and-restore races
on macOS (where Node.js lacks `openat(2)` fd-relative bindings) are explicitly
**out-of-scope residual risk**; the loader does not claim an impossible TOCTOU
guarantee and macOS external loading remains fully supported. External loading
works natively on both macOS and Linux.

| Threat | Control | Verification |
|---|---|---|
| Arbitrary code execution via template content | Declarative JSON only; no JS evaluation/import/vm/require; static source assertions; only data copied into allowlisted objects | AC-9, AC-21; source grep test |
| Prototype pollution (`__proto__`/`constructor`/`prototype`) | Exact `FORBIDDEN_KEYS` rejected at every object depth by strict parser and direct validators (definition, fields, options, blocks, payloads, example, compile input); `RESERVED_FIELD_NAMES` blocks protocol/common field collisions; null-prototype parsed containers; own-property reads; allowlisted copy only; no generic spreads | AC-8, AC-9; Object.prototype clean assertions with nested payloads |
| Path traversal / symlink escape | Cross-platform macOS + Linux path contract: reject NUL/C0 and `..`/path escape; canonicalize root via `realpathSync`; `lstatSync` reject symlinks along relative segments and final leaf/candidates (symlink loops fail closed); filename regex; no recursion; single `fs.openSync(resolvedPath, O_RDONLY|O_NOFOLLOW|O_NONBLOCK)` open; no reopen-by-path | AC-15..17; cross-platform macOS + Linux traversal/symlink/special-file tests |
| FIFO/device/TOCTOU blocking or swap | Leaf/candidates opened once with `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`; `fstat` `isFile()` + size cap on fd; read only from opened fd in 64 KiB chunks ≤cap+1; re-fstat same fd after read; `O_NONBLOCK` prevents FIFO/device blocking; observable symlink swaps fail `TEMPLATE_PATH_UNSAFE`; same-UID concurrent macOS parent-directory swap-and-restore is documented out-of-scope residual risk (Node lacks `openat(2)`), not claimed impossible | AC-17; cross-platform FIFO, symlink, size and observable-swap fixtures; residual risk documented in ADR-STL-010/contract |
| Resource exhaustion (large files/dirs/depth/blocks/output) | 256 KiB file cap via fstat + bounded fd read; 1024 dir entries; 64 files; strict JSON depth 32; 32 fields; 32 blocks; MAX_BLOCKS 64; raw template string 20000/64 placeholders; 20 list items; raw input 262144 before scrub; saturated pre-join per-leaf and total 262144 rendered budget before allocation; post-scrub recheck; field/leaf caps; no user regex; linear scans | AC-11, AC-17, AC-9; boundary/amplification tests (20 vs 21 items, repeated placeholders, cap±1) |
| Name shadowing / global state poisoning | Reserved built-ins + base registry collision check; intra-load duplicate check; atomic load; no global mutation; per-invocation/server catalog overlay | AC-18, AC-20; collision + isolation tests |
| Template injection / structural breakout | Placeholders only in declared leaf text fields; static types/tones/keys/options; tokenized single-pass append/join (no `replace` replacement patterns, no recursion); values never re-scanned; pre-join budget | AC-9, AC-12; `{{other}}`, `$&`, structural placeholder, amplification tests |
| Secret leakage | Domain-separated sanitizer: configured secrets scrubbed FIRST (exact + mixed-case/percent/`+` variants), then built-in generic regexes only on free-text/diagnostic domains; structured URL domain only for schema-confirmed URL fields or valid `http(s)://` URL values (clear userinfo, remove sensitive query params and sensitive `#fragment` params, sanitize nested redirect URLs, preserve clean URLs); invalid/non-http(s) values (including arbitrary `url`/`*_url` fields) fall back to full free-text pipeline; `$schema`/`$id` configured-only structural; all inputs, declaration view/literals/options/hints/example, rendered leaves/header/card/options re-bounded; outward payload sanitization on schema/descriptors/dry-run/live-send/results/errors across CLI/MCP/built-ins; diagnostics single-line scrub | AC-13; direct/configured-first overlap/encoded-secret, URL-preservation/fragment-stripping/non-URL-fallback, `$schema`-preservation, built-in, CLI, MCP, loader, schema, dry-run/card leak tests |
| C0/C1 control injection / newline breaks | Compile: multiline CRLF/CR→LF then reject disallowed controls; single-line/list items/outputs reject all C0/C1 incl. CR/LF/tab; diagnostics replace all C0/C1 with spaces and single-line ≤300; outward payloads normalize CRLF/CR→LF and replace disallowed C0/C1 | AC-14; control-char matrix per field/output/diagnostic |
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
| `pr-review` template | Domain-separated sanitization (configured-first; URL/`$schema` domain preservation) + optional `{secrets}` context; exports/schema/reference unchanged | Same context/sanitization wrapper used | Clean-input byte-identical outputs, blocks, card, schema (`$schema` exact), reference JSON, defaults, and valid `pr.url`/`review.url` values unchanged; URL-domain strips fragment/query/userinfo credentials only for valid http(s), invalid/non-URL values fall back free-text; configured-secret/control sanitization applies uniformly |
| External loader platform | N/A | Cross-platform macOS + Linux canonical-root/`lstatSync`/`O_NOFOLLOW|O_NONBLOCK`/fd-only-read contract; honest local single-user threat model with documented macOS same-UID parent-swap residual risk | Works natively on both macOS and Linux without `/proc/self/fd`; no platform fail-closed disablement |
| Shared `sanitize.mjs` | New module used by all templates/CLI/MCP | Same module | No new dependency; deterministic pure helpers |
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
- **Slice 2** starts only after Slice 1 is complete through `S1-T5`
  (all `S1-T1..S1-T5` checked and Slice 1 verification green; no earlier
  start): `S2-T1` strict JSON → `S2-T2` definition/compiler/schema →
  `S2-T3` loader (uses parser + validator/builder) → `S2-T4` catalog/registry
  isolation → `S2-T5` CLI → `S2-T6` MCP → `S2-T7` scrubbing/docs/Skill/exports
  → `S2-T8` slice verification. `S2-T5`/`S2-T6` start only after `S2-T4`.
  positive loader tests must run natively on both macOS and Linux; Linux-only
  gating or disabling macOS external loading is non-compliant. Same-UID
  concurrent macOS parent-directory swap-and-restore is documented out-of-scope
  residual risk; tests assert observable symlink/FIFO/traversal/size
  fail-closed behavior rather than an impossible atomic guarantee.
- No data migration, no store changes, no feature flag required; external
  loading is opt-in via explicit CLI flags/MCP options/env. Built-in templates
  are always available after Slice 1.
- Rollback: revert slice commits; no persisted state or schema changes exist.
  Built-ins become unavailable if Slice 1 is reverted; `pr-review` and all
  existing surfaces remain intact in any order.
