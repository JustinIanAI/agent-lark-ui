# 02 — Technical Design

- **Feature**: `remaining-scene-templates`
- **Status**: DRAFT (design for Slice 1 + Slice 2, pending Gate 1 approval)
- **Anchors**: `REQ-RST-001..012`, `ADR-RST-001..014`

## 1. Architecture overview

```
Built-in scene template path — single source of truth per template (unchanged pipeline)
  input JSON (CLI --request / MCP input)
    └─ template.compile(input, { secrets })
         ├─ sanitize inputs (configured-first free-text; URL fields via URL domain)
         ├─ validate required/optional evidence with bounded checks
         │    └─ missing/invalid required → MISSING_REQUIRED_EVIDENCE {missing:[{field,why,hint}]}
         │    └─ optional/unknown errors   → INVALID_TEMPLATE_INPUT
         ├─ build normalized candidate DecisionRequest
         │    └─ validateDecisionRequest(candidate) → normalized request
         ├─ build safe blocks[] (summary/callout/table/collapsible/image/divider/actions)
         │    └─ renderBlocksToElements(blocks) → validated Card 2.0 elements
         └─ build Card 2.0 (shared config + headerTemplateFor)
    └─ sanitizeTemplatePayload(result) + re-validate bounds fail-closed
    └─ existing CLI/MCP send path registers request + renders/sends card

Registry discovery & docs
  src/templates/index.mjs
    ├─ registers pr-review, contract-change, tech-decision (unchanged)
    ├─ registers execution-blocked, risk-authorization, release-approval (Slice 1)
    ├─ registers info-request, resource-coordination (Slice 2)
    ├─ BUILTIN_TEMPLATE_NAMES = 8 sorted names
    └─ getTemplate/listTemplates/compileTemplate/createTemplateCatalog (collision-safe)
  CLI: --list-templates, --template <name> --schema, --template <name> --request ...
  MCP: list_decision_templates, get_decision_template_schema, send_decision_card
  Skill: references/<template>.json drift-locked to getSchema() (8 references)
```

Both slices reuse the shipped `v0.7.0` modules unchanged: `src/templates/sanitize.mjs`,
`src/templates/example-safe.mjs`, `src/blocks.mjs`, `src/hitl-protocol.mjs`,
`src/hitl-card.mjs`. No new sanitizer, parser, loader, or renderer code is
introduced; the five new modules are additive built-ins.

## 2. Module responsibilities

| Module | Slice | Changes |
|---|---|---|
| `src/templates/execution-blocked.mjs` | 1 | New single-source §10.4 template: constants/defaults/options, validation with `MISSING_REQUIRED_EVIDENCE`/`INVALID_TEMPLATE_INPUT`, `unblock_options` comparison table, `compileExecutionBlockedInput`, JSON Schema + minimal example, `executionBlockedTemplate`, `getExecutionBlockedSchema`; shared `TemplateValidationError` and sanitizer context |
| `src/templates/risk-authorization.mjs` | 1 | New single-source §10.5 template: risk-level enum, blast-radius/rollback/compliance evidence, `compileRiskAuthorizationInput`, JSON Schema + minimal example, `getRiskAuthorizationSchema` |
| `src/templates/release-approval.mjs` | 1 | New single-source §10.6 template: release identity + hex revision, `verification_gates` table, breaking-change disclosures, subject auto-binding, `compileReleaseApprovalInput`, JSON Schema + minimal example, `getReleaseApprovalSchema` |
| `src/templates/info-request.mjs` | 2 | New single-source §10.7 template: question/missing-context/usage-purpose evidence, `candidate_choices`, Path 1 `allow_input:false` default, `compileInfoRequestInput`, JSON Schema + minimal example, `getInfoRequestSchema` |
| `src/templates/resource-coordination.mjs` | 2 | New single-source §10.8 template: resource/owning-team/urgency evidence, `allocation_options` comparison table, fallback/degradation, `compileResourceCoordinationInput`, JSON Schema + minimal example, `getResourceCoordinationSchema` |
| `src/templates/index.mjs` | 1 + 2 | Register all five new built-ins; extend `BUILTIN_TEMPLATE_NAMES` to the sorted eight; keep registry/catalog/collision behavior |
| `src/index.mjs` | 1 + 2 | Re-export new template objects/functions/schemas/constants under distinct names |
| `src/decision-send.mjs` | 1 + 2 | No flag changes; discovery/compile/schema resolve the extended built-in list; usage text updated |
| `src/mcp-server.mjs` | 1 + 2 | No tool/schema changes; catalog descriptors and `available_templates` gain the new names |
| `skills/agent-lark-ui/SKILL.md` | 1 + 2 | Progressive disclosure rows for all five new templates (final sync in Slice 2); keep 35–50 lines |
| `skills/agent-lark-ui/references/<template>.json` × 5 | 1 + 2 | Generated, drift-locked `getSchema()` outputs |
| `examples/<template>-request.json` × 5 | 1 + 2 | Minimal compiling request examples |
| `README.md`, `docs/protocol.md`, `CHANGELOG.md` | 1 + 2 | Eight-template discovery docs (final sync in Slice 2) |
| `test/*` | 1 + 2 | New template tests per `03-tasks.md` **plus intentional updates to the five existing test files that hardcode the three-name built-in list** (`test/templates-pr-review.test.mjs`, `test/template-catalog.test.mjs`, `test/mcp-external-template.test.mjs`, `test/review-round1.test.mjs`, `test/review-round2.test.mjs`) so full `npm test` stays green without write-scope violations; updates are limited to built-in list / `available_templates` expectations |
| `specs/features/remaining-scene-templates/*.md` | 0 | This 6-file capsule |

Constraints across all modules:

- Node.js built-ins only; zero new dependencies; no network in template modes.
- No raw Card 2.0 JSON passthrough; all rendering goes through
  `renderBlocksToElements()`.
- Sanitizer domains stay explicit: configured secrets scrubbed FIRST
  (exact + mixed-case/percent/`+` variants); built-in Bearer/assignment
  regexes only on free-text/diagnostic domains; structured URL domain only
  for schema-confirmed URL fields (`decision.url`, `operation.url`,
  `release.url`) or values parsing as valid `http(s)://` URLs (clearing
  userinfo, removing sensitive query and `#fragment` params, sanitizing
  nested redirect URLs); invalid/non-http(s) values fall back to the full
  free-text pipeline; `$schema`/`$id` structural literals configured-only.
- Inputs are never mutated; validation reads plain objects only.

## 3. Shared template conventions (all built-in modules)

All eight built-ins follow the shipped conventions:

| Concern | Convention |
|---|---|
| Module metadata | `*_TEMPLATE`, `*_SCHEMA_VERSION = '1.0'`, `DEFAULT_*_OPTIONS` frozen |
| Template object | Frozen `{ name, version, description, validate(input, context?), compile(input, context?), getSchema(context?) }`; all methods sanitize per ADR-RST-013 |
| Validation result | `ok:true` success; failure `{ok:false, code:'MISSING_REQUIRED_EVIDENCE'\|'INVALID_TEMPLATE_INPUT'\|'TEMPLATE_COMPILE_ERROR', template, missing:[{field,why,hint}], errors?:[{field,code,why,hint}]}`; diagnostics pass `sanitizeTemplateDiagnostic`; success payloads pass `sanitizeTemplatePayload` |
| Required failure mapping | Missing/blank/wrong-type/over-limit/control-invalid required evidence → `missing[]`; semantic required mismatches (enum membership, recommended-option matching) follow the same self-healing pattern |
| Optional/unknown failure mapping | Optional malformed values, unknown fields, sparse arrays, protocol option errors → `errors[]` under `INVALID_TEMPLATE_INPUT`; duplicate names fail closed with locked per-template codes |
| Input safety | Plain object check; no input mutation; `FORBIDDEN_KEYS` recursive rejection; unknown top-level keys rejected without echo (`field:'$'`); dense arrays; free-text scrubbed before validation; URL fields pass structured URL-domain sanitization; C0/C1 rejected (`[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]` multiline after CRLF→LF, all C0/C1 single-line); `source_bot` own-property precedence over `source_agent` alias |
| Options | Omit → template default options (approval kinds); explicit arrays validated via `agent_hitl_v1` rules (2–4, unique ids, non-blank labels, style enum); explicit invalid fails closed |
| DecisionRequest | `kind:'approval'` for all five; `allow_input` boolean default `false` explicit; optional `goal_id`/`item_id`/`urgency`/`expires_at`; protocol-normalized via `validateDecisionRequest` |
| Card | `schema:'2.0'`, `config:{wide_screen_mode:true,update_multi:true}`, header title truncated ≤200, `template: headerTemplateFor(request)`, body `renderBlocksToElements(blocks)`; full result outward-sanitized and bounds re-validated fail-closed |
| Blocks | Safe 7-type IR only; `actions` last with normalized request; chunk markdown at `MAX_BLOCK_MARKDOWN - 256`; collapsible `expanded:false` |
| Schema | `get*Schema(context?)` returns deep copy of `{template, schema_version, json_schema, minimal_example}`, sanitized with active secrets; `minimal_example` compiles `ok:true`; defensive copies |
| Errors | Shared `TemplateValidationError` from `src/templates/pr-review.mjs`; assert helpers throw it with `.result` |

## 4. Slice 1 — `execution-blocked` design (§10.4)

### 4.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id` | yes | string `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Protocol id |
| `source_bot` / `source_agent` | yes (one) | string 1–64, control-checked | `source_bot` preferred; `source_agent` alias mapped |
| `goal_id`, `item_id` | no | protocol | Passed through |
| `decision` | yes | object, exact keys `id, title, revision?, url?` | Decision identity |
| `decision.id` | yes | string 1–128 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Subject id source |
| `decision.title` | yes | string 1–300, single-line | Card/summary title |
| `decision.revision` | no | string 1–128 same safe pattern | When present → `subject_revision` |
| `decision.url` | no | http(s) URL ≤ 2000 | Summary link |
| `blocker_summary` | yes | string 1–4000, multiline | Used as summary block body |
| `blocked_stage` | yes | string 1–300, single-line | Blocked task/stage |
| `root_cause` | yes | string 1–4000, multiline | Root cause / error evidence |
| `impact` | yes | string 1–2000, multiline | Blast radius, timeout risk, affected scope |
| `attempted_steps` | yes | dense string array ≤ 20 items, each 1–1000 single-line | Recovery steps already tried |
| `unblock_options` | yes | dense array 2–8 objects, exact keys `name, pros, cons, summary?, risk?` | Comparison table rows |
| `unblock_options[].name` | yes | string 1–120, trimmed, unique case-sensitive | Recommended must match |
| `unblock_options[].pros` / `.cons` | yes | dense string arrays 1–10 items, each 1–500 | Bullet lines in table cells |
| `unblock_options[].summary` | no | string 1–1000 | Optional summary column |
| `unblock_options[].risk` | no | string 1–500 | Risk column line |
| `recommended_option` | yes | string 1–120 matching one trimmed `unblock_options[].name` | Mismatch → missing entry; duplicates fail closed |
| `reversibility` | no | string 1–2000, multiline | Reversibility callout |
| `constraints`, `risks` | no | dense string arrays ≤ 20 items each 1–1000 | Bullet lists |
| `evidence_markdown` | no | string 1–20000 | Collapsible evidence |
| `images`, `tables` | no | protocol ≤ 5 / ≤ 3 | Rendered blocks |
| `options` | no | array 2–4 protocol options | Defaults §4.2 |
| `urgency`, `expires_at`, `allow_input` | no | protocol; `allow_input` default false | Header/behavior |

Any other top-level key → `UNKNOWN_FIELD` error at `field:'$'` without raw key
echo. Forbidden keys rejected recursively `FORBIDDEN_KEY`. Sparse arrays
rejected `SPARSE_ARRAY`. Free-text inputs scrubbed with configured-first
free-text domain before validation; `decision.url` passes structured URL-domain
sanitization before URL validation.

### 4.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,
  kind: 'approval',
  title: truncateText(`${decision.id}: ${decision.title}`, 200),
  summary: blocker_summary,                       // 1..4000 => protocol-valid
  subject_id: `execution-blocked:${decision.id}`, // 18 + <=128 = <=146 < 200
  ...(decision.revision ? { subject_revision: decision.revision } : {}),
  options: input.options ?? DEFAULT_EXECUTION_BLOCKED_OPTIONS,
  allow_input: input.allow_input ?? false,
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_EXECUTION_BLOCKED_OPTIONS`:

```json
[
  { "id": "retry_execution", "label": "🔁 重试执行", "style": "primary" },
  { "id": "switch_approach", "label": "🔀 更换方案", "style": "default" },
  { "id": "escalate_manual", "label": "📞 转人工处理", "style": "danger" },
  { "id": "abort_operation", "label": "⏹️ 终止当前操作", "style": "default" }
]
```

### 4.3 Blocks & card

Deterministic block order:

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Execution Blocked · <decision.id>** — <decision.title>`, optional revision/url line, blank line, `blocker_summary` |
| 2 | `callout` warning | always | title `阻塞环节`, markdown `blocked_stage` |
| 3 | `callout` danger | always | title `根因与错误证据`, markdown `root_cause` |
| 4 | `callout` warning | always | title `影响与超时风险`, markdown `impact` |
| 5 | `callout` info | `attempted_steps.length > 0` | title `已尝试的恢复步骤` / `(i/n)`, `- ` bullet lines, chunked |
| 6 | `callout` info | `reversibility !== null` | title `可逆性`, markdown `reversibility` |
| 7 | `table` | always | title `解除阻塞方案对比`; columns `option` (`方案`), `summary` (`概述`) if any, `pros` (`优点`), `cons` (`缺点`), `risk` (`风险`) if any; rows = options in order |
| 8 | `callout` warning | `risks.length > 0` | title `风险提示` / `(i/n)`, chunked bullets |
| 9 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / `(i/n)`, `expanded:false`, chunked |
| 10 | `image` × n | protocol images | `{type:'image', img_key, alt?}` |
| 11 | `table` × n | extra tables | `{type:'table', table}` |
| 12 | `actions` | always | `{type:'actions', request: normalizedRequest}` |

If block count would exceed 64, compilation fails closed with
`TEMPLATE_COMPILE_ERROR` rather than truncating evidence.

**Comparison-table aggregate length limit (locked)**: for
`unblock_options` (and identically for `allocation_options` in §8.3), each
option's `pros` cell is the joined line list produced by the exact
expression below (identical to `tech-decision.mjs`), and each `cons` cell is
the same expression over `cons`:

```js
pros.map((item) => `- ${item}`).join('\n')
```

At the locked maximum (10 items × 500 chars each), a single cell is ~5,029
chars —
below `MAX_CELL_TEXT_LENGTH = 10_000`, so per-cell `TableSpec` validation
will NOT fire. The binding guard is therefore the **aggregate check**, exactly
mirroring `tech-decision.mjs` (`MAX_TABLE_CELL_CHARS = 10_000`): during
**input validation** (before block compilation), compute
`prosCell.length + consCell.length` per option; if it exceeds 10,000, emit
`INVALID_TEMPLATE_INPUT` error `{field:'unblock_options', code:'INVALID_LENGTH',
why:'comparison table cells exceed safe table limits', hint:'Shorten
unblock_options[].pros/cons values so the comparison table fits TableSpec
limits.'}` (same field/code/hint shape for `allocation_options`). This fails
closed at the input-validation stage — never at compile stage, never
silently truncated. Render-stage `TableSpec` errors remain a fail-closed
backstop for pathological cases.

### 4.4 Schema

`EXECUTION_BLOCKED_JSON_SCHEMA` is draft 2020-12 with `additionalProperties:false`
at root and nested `decision`/`unblock_options`, required list
`['request_id','decision','blocker_summary','blocked_stage','root_cause',
'impact','attempted_steps','unblock_options','recommended_option']` +
`anyOf` source_bot/source_agent, patterns/lengths mirroring §4.1. The
`recommended_option` description notes exact match to
`unblock_options[].name`. `EXECUTION_BLOCKED_MINIMAL_EXAMPLE` compiles `ok:true`;
`getExecutionBlockedSchema()` deep clones both and sanitizes with active
secrets.

## 5. Slice 1 — `risk-authorization` design (§10.5)

### 5.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id`, `source_bot`/`source_agent` | yes | as §4.1 | Protocol id / alias |
| `goal_id`, `item_id` | no | protocol | Passed through |
| `operation` | yes | object, exact keys `id, title, summary, revision?, url?` | Operation identity |
| `operation.id` | yes | string 1–128 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Subject id source |
| `operation.title` | yes | string 1–300, single-line | Card/summary title |
| `operation.summary` | yes | string 1–2000, multiline | Operation content; used as `request.summary` |
| `operation.revision` | no | string 1–128 same safe pattern | When present → `subject_revision` |
| `operation.url` | no | http(s) URL ≤ 2000 | Summary link |
| `target_scope` | yes | string 1–500, single-line | Target resource/scope |
| `risk_level` | yes | enum `low\|medium\|high\|critical` | Closed enum; wrong value → required missing entry |
| `blast_radius` | yes | string 1–2000, multiline | Blast radius & affected systems/users |
| `rollback_plan` | yes | string 1–4000, multiline | Rollback/mitigation plan |
| `compliance_ref` | yes | string 1–300, single-line | Compliance/audit reference |
| `compliance_notes` | no | string 1–2000, multiline | Extra audit context |
| `expected_result` | no | string 1–2000, multiline | Expected result |
| `not_executing_consequence` | no | string 1–2000, multiline | Consequence of not executing |
| `mitigations`, `constraints`, `risks` | no | dense string arrays ≤ 20 items each 1–1000 | Bullet lists |
| `evidence_markdown`, `images`, `tables` | no | as §4.1 | Evidence/blocks |
| `options`, `urgency`, `expires_at`, `allow_input` | no | as §4.1 | Options/behavior |

### 5.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,
  kind: 'approval',
  title: truncateText(`${operation.id}: ${operation.title}`, 200),
  summary: operation.summary,                    // 1..2000 => protocol-valid
  subject_id: `risk-authorization:${operation.id}`, // 19 + <=128 = <=147 < 200
  ...(operation.revision ? { subject_revision: operation.revision } : {}),
  options: input.options ?? DEFAULT_RISK_AUTHORIZATION_OPTIONS,
  allow_input: input.allow_input ?? false,
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_RISK_AUTHORIZATION_OPTIONS`:

```json
[
  { "id": "approve_scoped", "label": "✅ 批准（限定范围）", "style": "primary" },
  { "id": "deny_operation", "label": "❌ 拒绝执行", "style": "danger" },
  { "id": "defer_decision", "label": "⏸️ 暂缓决定", "style": "default" }
]
```

### 5.3 Blocks & card

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Risk Authorization · <operation.id>** — <operation.title>`, optional revision/url line, blank line, `operation.summary` |
| 2 | `callout` danger | always | title `风险等级`, markdown `**<risk_level>**\n\n<blast_radius>` |
| 3 | `callout` info | always | title `目标范围`, markdown `target_scope` + optional `\n\n补充说明：\n<compliance_notes>` |
| 4 | `callout` success | always | title `回滚方案`, markdown `rollback_plan` |
| 5 | `callout` info | `mitigations.length > 0` | title `缓解措施`, `- ` bullet lines, chunked |
| 6 | `callout` warning | `not_executing_consequence !== null` | title `不执行的后果`, markdown `not_executing_consequence` |
| 7 | `callout` info | always | title `合规与审计`, markdown `compliance_ref` + optional `\n\n补充：\n<compliance_notes>` |
| 8 | `callout` info | `expected_result !== null` | title `预计结果`, markdown `expected_result` |
| 9 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / `(i/n)`, `expanded:false` |
| 10 | `image` × n, `table` × n, `actions` | as §4.3 | Rendered blocks + normalized request |

### 5.4 Schema

`RISK_AUTHORIZATION_JSON_SCHEMA` mirrors §5.1 with nested `operation`,
`risk_level` enum, required list
`['request_id','operation','target_scope','risk_level','blast_radius',
'rollback_plan','compliance_ref']` + `anyOf` source_bot/source_agent.
`getRiskAuthorizationSchema()` deep clones + sanitizes; minimal example
compiles `ok:true`.

## 6. Slice 1 — `release-approval` design (§10.6)

### 6.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id`, `source_bot`/`source_agent` | yes | as §4.1 | Protocol id / alias |
| `goal_id`, `item_id` | no | protocol | Passed through |
| `release` | yes | object, exact keys `project, version, title, revision, summary, path?, url?` | Release identity |
| `release.project` | yes | string 1–120 `^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$` | Repo/project id; no colon/space |
| `release.version` | yes | string 1–64 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` | Release version |
| `release.title` | yes | string 1–300, single-line | Human title |
| `release.revision` | yes | string `^[0-9a-fA-F]{7,64}$` | Commit SHA / tag digest; bound to `subject_revision` |
| `release.summary` | yes | string 1–4000, multiline | Release notes / delivery summary; used as `request.summary` |
| `release.path` | no | string 1–400, single-line | Optional file path |
| `release.url` | no | http(s) URL ≤ 2000 | Summary link |
| `verification_gates` | yes | dense array 2–8 objects, exact keys `name, status, evidence?` | Gates summary |
| `verification_gates[].name` | yes | string 1–120, trimmed, unique case-sensitive | Gate name |
| `verification_gates[].status` | yes | enum `pass\|fail\|pending` | Closed enum; wrong value → required missing entry |
| `verification_gates[].evidence` | no | string 1–1000, single-line | Gate evidence |
| `rollout_plan` | yes | string 1–2000, multiline | Rollout plan |
| `breaking_changes` | yes | dense string array ≤ 20 items each 1–1000, single-line | Breaking changes / disclosures |
| `unresolved_issues` | no | dense string array ≤ 20 items each 1–1000 | Unresolved issues |
| `rollback_plan` | no | string 1–4000, multiline | Rollback plan |
| `acceptance_evidence` | no | string 1–4000, multiline | Acceptance evidence |
| `constraints`, `risks` | no | dense string arrays ≤ 20 items each 1–1000 | Bullet lists |
| `evidence_markdown`, `images`, `tables` | no | as §4.1 | Evidence/blocks |
| `options`, `urgency`, `expires_at`, `allow_input` | no | as §4.1 | Options/behavior |

### 6.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,
  kind: 'approval',
  title: truncateText(`${release.project}@${release.version}: ${release.title}`, 200),
  summary: release.summary,                       // 1..4000 => protocol-valid
  subject_id: `release:${release.project}@${release.version}`, // 8 + <=120 + 1 + <=64 = <=193 < 200
  subject_revision: release.revision,            // 7..64 <= 200
  options: input.options ?? DEFAULT_RELEASE_APPROVAL_OPTIONS,
  allow_input: input.allow_input ?? false,
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_RELEASE_APPROVAL_OPTIONS`:

```json
[
  { "id": "approve_release", "label": "✅ 放行发布", "style": "primary" },
  { "id": "hold_release", "label": "⏸️ 暂缓发布", "style": "default" },
  { "id": "rollback_release", "label": "⏪ 回滚版本", "style": "danger" }
]
```

### 6.3 Blocks & card

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Release · <project>@<version>** — <title>`, optional `` `<revision>` `` + optional ` · [查看发布](<url>)` or ` · \`<path>\``, blank line, `release.summary` |
| 2 | `table` | always | title `验证门禁`; columns `gate` (`门禁`, name), `status` (`状态`, localized `通过`/`未通过`/`待验证`), `evidence` (`证据`) if any gate has evidence; rows = gates in order |
| 3 | `callout` warning | `unresolved_issues.length > 0` | title `未解决问题`, `- ` bullet lines, chunked |
| 4 | `callout` warning | `breaking_changes.length > 0` | title `破坏性变更 / 披露`, `- ` bullet lines, chunked |
| 5 | `callout` info | always | title `发布计划`, markdown `rollout_plan` |
| 6 | `callout` info | `rollback_plan !== null` | title `回滚方案`, markdown `rollback_plan` |
| 7 | `callout` success | `acceptance_evidence !== null` | title `验收证据`, markdown `acceptance_evidence` |
| 8 | `callout` warning | `risks.length > 0` | title `风险提示` / `(i/n)`, chunked |
| 9 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / `(i/n)`, `expanded:false` |
| 10 | `image` × n, `table` × n, `actions` | as §4.3 | Rendered blocks + normalized request |

### 6.4 Schema

`RELEASE_APPROVAL_JSON_SCHEMA` mirrors §6.1 with nested `release`/
`verification_gates`, `release.revision` hex pattern, gate `status` enum,
required list `['request_id','release','verification_gates','rollout_plan',
'breaking_changes']` + `anyOf` source_bot/source_agent.
`getReleaseApprovalSchema()` deep clones + sanitizes; minimal example
compiles `ok:true`.

## 7. Slice 2 — `info-request` design (§10.7)

### 7.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id`, `source_bot`/`source_agent` | yes | as §4.1 | Protocol id / alias |
| `goal_id`, `item_id` | no | protocol | Passed through |
| `decision` | yes | object, exact keys `id, title, revision?, url?` | Decision identity |
| `decision.id` | yes | string 1–128 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Subject id source |
| `decision.title` | yes | string 1–300, single-line | Card/summary title |
| `decision.revision` | no | string 1–128 same safe pattern | When present → `subject_revision` |
| `decision.url` | no | http(s) URL ≤ 2000 | Summary link |
| `question` | yes | string 1–2000, multiline | Concise question / missing-context summary; used as `request.summary` |
| `missing_context` | yes | string 1–2000, multiline | What is needed and why blocked |
| `usage_purpose` | yes | string 1–1000, multiline | Information usage purpose |
| `candidate_choices` | yes | dense array 2–8 objects, exact keys `label, when` | Structured candidate choices |
| `candidate_choices[].label` | yes | string 1–200, single-line, trimmed, unique | Choice label |
| `candidate_choices[].when` | yes | string 1–1000, single-line | When the choice applies |
| `existing_info` | no | dense string array ≤ 20 items each 1–1000 | Existing information |
| `default_assumption` | no | string 1–2000, multiline | Default assumption if no reply |
| `evidence_markdown`, `images`, `tables` | no | as §4.1 | Evidence/blocks |
| `options`, `urgency`, `expires_at`, `allow_input` | no | as §4.1; **`allow_input` default MUST be `false`** | Path 1 |

### 7.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,
  kind: 'approval',
  title: truncateText(`${decision.id}: ${decision.title}`, 200),
  summary: question,                              // 1..2000 => protocol-valid
  subject_id: `info-request:${decision.id}`,     // 13 + <=128 = <=141 < 200
  ...(decision.revision ? { subject_revision: decision.revision } : {}),
  options: input.options ?? DEFAULT_INFO_REQUEST_OPTIONS,
  allow_input: input.allow_input ?? false,       // Path 1: false default locked
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_INFO_REQUEST_OPTIONS`:

```json
[
  { "id": "choose_option_1", "label": "💡 选择候选 1", "style": "primary" },
  { "id": "choose_option_2", "label": "💡 选择候选 2", "style": "default" },
  { "id": "reply_in_chat", "label": "💬 直接在聊天/语音回复", "style": "default" }
]
```

Path 1 semantics: with the default `allow_input:false`, no remark form is
rendered; the `reply_in_chat` option id signals that the human answered with
free text in chat/voice, and the agent maps clicked ids to candidates. A
caller may explicitly set `allow_input:true` to opt into the desktop remark
form — the default never changes.

### 7.3 Blocks & card

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Info Request · <decision.id>** — <decision.title>`, optional revision/url line, blank line, `question` |
| 2 | `callout` warning | always | title `缺失信息`, markdown `missing_context` |
| 3 | `callout` info | always | title `信息用途`, markdown `usage_purpose` |
| 4 | `callout` info | `existing_info.length > 0` | title `已有信息`, `- ` bullet lines, chunked |
| 5 | `callout` success | always | title `候选选择`, markdown `- **<label>**：<when>` lines joined `\n` |
| 6 | `callout` info | `default_assumption !== null` | title `默认假设`, markdown `default_assumption` |
| 7 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / `(i/n)`, `expanded:false` |
| 8 | `image` × n, `table` × n, `actions` | as §4.3 | Rendered blocks + normalized request |

### 7.4 Schema

`INFO_REQUEST_JSON_SCHEMA` mirrors §7.1 with nested `decision`/
`candidate_choices`, required list
`['request_id','decision','question','missing_context','usage_purpose',
'candidate_choices']` + `anyOf` source_bot/source_agent; `allow_input`
description states the Path 1 `false` default. `getInfoRequestSchema()`
deep clones + sanitizes; minimal example compiles `ok:true`.

## 8. Slice 2 — `resource-coordination` design (§10.8)

### 8.1 Input field contract

| Field | Required | Type / bounds | Notes |
|---|---|---|---|
| `request_id`, `source_bot`/`source_agent` | yes | as §4.1 | Protocol id / alias |
| `goal_id`, `item_id` | no | protocol | Passed through |
| `decision` | yes | object, exact keys `id, title, revision?, url?` | Decision identity |
| `decision.id` | yes | string 1–128 `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` | Subject id source |
| `decision.title` | yes | string 1–300, single-line | Card/summary title |
| `decision.revision` | no | string 1–128 same safe pattern | When present → `subject_revision` |
| `decision.url` | no | http(s) URL ≤ 2000 | Summary link |
| `requested_resource` | yes | string 1–300, single-line | Requested resource/quota/dependency |
| `owning_team` | yes | string 1–120, single-line | Owning team/service |
| `urgency_note` | yes | string 1–1000, single-line | Urgency & deadline context |
| `impact_scope` | yes | string 1–2000, multiline | Impact scope and affected work; used as `request.summary` |
| `allocation_options` | yes | dense array 2–8 objects, exact keys `name, summary?, pros, cons, risk?` | Comparison table rows |
| `allocation_options[].name` | yes | string 1–120, trimmed, unique case-sensitive | Option name |
| `allocation_options[].pros` / `.cons` | yes | dense string arrays 1–10 items, each 1–500 | Bullet lines |
| `allocation_options[].summary` | no | string 1–1000 | Optional summary column |
| `allocation_options[].risk` | no | string 1–500 | Risk column line |
| `fallback_plan` | no | string 1–2000, multiline | Fallback/degradation option |
| `wait_queue` | no | dense string array ≤ 20 items each 1–1000 | Wait queue |
| `constraints`, `risks` | no | dense string arrays ≤ 20 items each 1–1000 | Bullet lists |
| `evidence_markdown`, `images`, `tables` | no | as §4.1 | Evidence/blocks |
| `options`, `urgency`, `expires_at`, `allow_input` | no | as §4.1 | Options/behavior |

### 8.2 DecisionRequest mapping

```
{
  request_id: input.request_id,
  source_bot: sourceBot,
  kind: 'approval',
  title: truncateText(`${decision.id}: ${decision.title}`, 200),
  summary: impact_scope,                          // 1..2000 => protocol-valid
  subject_id: `resource-coordination:${decision.id}`, // 22 + <=128 = <=150 < 200
  ...(decision.revision ? { subject_revision: decision.revision } : {}),
  options: input.options ?? DEFAULT_RESOURCE_COORDINATION_OPTIONS,
  allow_input: input.allow_input ?? false,
  ...optional goal_id/item_id/urgency/expires_at/images/tables
}
```

`DEFAULT_RESOURCE_COORDINATION_OPTIONS`:

```json
[
  { "id": "approve_allocation", "label": "✅ 批准资源分配", "style": "primary" },
  { "id": "propose_alternative", "label": "🔁 提出替代方案", "style": "default" },
  { "id": "defer_allocation", "label": "⏸️ 暂缓分配", "style": "default" }
]
```

### 8.3 Blocks & card

| # | Block | Condition | Content |
|---|---|---|---|
| 1 | `summary` | always | `**Resource Coordination · <decision.id>** — <decision.title>`, optional revision/url line, blank line, `impact_scope` |
| 2 | `callout` info | always | title `资源与归属`, markdown `requested_resource` + `\n\n归属团队/服务：<owning_team>` + optional `\n\n紧急度：<urgency_note>` |
| 3 | `callout` warning | `wait_queue.length > 0` | title `等待队列`, `- ` bullet lines, chunked |
| 4 | `table` | always | title `分配方案对比`; columns `option` (`方案`), `summary` (`概述`) if any, `pros` (`优点`), `cons` (`缺点`), `risk` (`风险`) if any; rows = options in order |
| 5 | `callout` info | `fallback_plan !== null` | title `降级与备选方案`, markdown `fallback_plan` |
| 6 | `callout` warning | `risks.length > 0` | title `风险提示` / `(i/n)`, chunked |
| 7 | `collapsible` | `evidence_markdown !== null` | title `查看完整证据` / `(i/n)`, `expanded:false` |
| 8 | `image` × n, `table` × n, `actions` | as §4.3 | Rendered blocks + normalized request |

The `分配方案对比` table applies the same locked aggregate length rule as
§4.3: per option, `prosCell.length + consCell.length` must not exceed
`MAX_TABLE_CELL_CHARS = 10_000`; violation emits `INVALID_TEMPLATE_INPUT`
`{field:'allocation_options', code:'INVALID_LENGTH', ...}` during input
validation (never compile stage, never silent truncation).

### 8.4 Schema

`RESOURCE_COORDINATION_JSON_SCHEMA` mirrors §8.1 with nested `decision`/
`allocation_options`, required list
`['request_id','decision','requested_resource','owning_team','urgency_note',
'impact_scope','allocation_options']` + `anyOf` source_bot/source_agent.
`getResourceCoordinationSchema()` deep clones + sanitizes; minimal example
compiles `ok:true`.

## 9. Registry, CLI, MCP, Skill (Slice 1 + Slice 2)

### 9.1 Built-in registry (`src/templates/index.mjs`)

- Imports and registers all five new built-ins beside the existing three
  (Slice 1 registers the first three; Slice 2 adds the last two and performs
  the final sync).
- `export const BUILTIN_TEMPLATE_NAMES = Object.freeze(['contract-change',
  'execution-blocked', 'info-request', 'pr-review', 'release-approval',
  'resource-coordination', 'risk-authorization', 'tech-decision']);`
- `listTemplates()` remains `[...registry.keys()].sort()`, returning the
  eight built-ins plus any programmatic registrations.
- `registerTemplate()` duplicate/reserved attempts keep
  `.code='TEMPLATE_NAME_CONFLICT'`; `createTemplateCatalog()` external
  overlays reject the eight reserved names — external declarative templates
  cannot shadow any built-in.

### 9.2 CLI template modes (`src/decision-send.mjs`)

- No new flags. `--list-templates` prints all registered templates sorted
  (six after Slice 1, eight after Slice 2) as descriptors;
  `--template <name> --schema` resolves all registered templates;
  compile/send dry-run resolves all registered templates.
- Unknown template keeps the structured `UNKNOWN_TEMPLATE` envelope with
  sorted `available_templates` and exit 2.
- Usage text and examples updated to document all five new templates:
  **Slice 1** updates usage text for the first three; **Slice 2** performs
  the final usage-text sync covering all five (both slices hold
  `src/decision-send.mjs` in write scope; no functional CLI behavior
  changes).

### 9.3 MCP integration (`src/mcp-server.mjs`)

- 9 tool names and input schemas byte-compatible.
- `list_decision_templates` returns sorted descriptors with `source`
  (`builtin` for all built-ins: six after Slice 1, eight after Slice 2).
- `get_decision_template_schema` / `send_decision_card` resolve catalog
  templates; `available_templates` lists all sorted names.
- Descriptor guidance/instructions text updated to document all five new
  templates: **Slice 1** updates for the first three; **Slice 2** performs
  the final sync covering all five (both slices hold `src/mcp-server.mjs`
  in write scope; no functional MCP behavior changes).

### 9.4 Skill & drift locks (final sync in Slice 2)

- Generate and commit `skills/agent-lark-ui/references/` JSON for all five
  new templates, equal to runtime `getSchema()` outputs (2-space pretty +
  trailing newline).
- `test/skill-drift.test.mjs` updated: line count 35–50 enforced; required
  tokens include all eight `references/<template>.json` paths and the five
  `--template <name> --schema` route tokens; deep-equal checks for all eight
  template references + `blocks-schema.json`.
- `SKILL.md` gains five route rows and concise entrypoint/guardrail notes
  while staying within 50 lines (rewrite tersely; verify line count test).
- Slice 1 adds `examples/execution-blocked-request.json`,
  `examples/risk-authorization-request.json`,
  `examples/release-approval-request.json`; Slice 2 adds
  `examples/info-request-request.json` and
  `examples/resource-coordination-request.json`; example tests compile all
  five.

## 10. Compatibility matrix

| Surface | Before (`v0.7.0`) | After (Slice 1) | After (Slice 2) |
|---|---|---|---|
| Built-in template list | 3 sorted names | 6 sorted names | 8 sorted names |
| `pr-review` / `contract-change` / `tech-decision` output | byte-compatible | unchanged | unchanged |
| CLI flags | unchanged | unchanged (list/schema contents grow) | unchanged |
| MCP tools | 9 tools, schemas unchanged | unchanged | unchanged |
| `allow_input` default | `false` (Path 1) | `false` on three new templates | `false` on all five (Path 1 locked for `info-request`) |
| External template collisions | 3 reserved names | 6 reserved names | 8 reserved names |
| `specs/` in npm tarball | 0 entries | 0 entries | 0 entries |
| Dependencies / version | unchanged | unchanged | unchanged |
