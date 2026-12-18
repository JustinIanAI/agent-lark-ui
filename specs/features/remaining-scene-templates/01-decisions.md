# 01 — Architecture Decisions

- **Status**: DRAFT (Pending Human Approval — Gate 1 not requested in Phase 0)
- **Feature**: `remaining-scene-templates`
- **Base**: `agent-lark-ui` `v0.7.0` (`ec5778d24f39ce74cffe1febab776cd0f48cef6d`)
- **Revision**: Initial Phase 0 Spec Anchor

All decisions below are proposals for the two implementation slices. IDs are
stable and referenced by `02-design.md`, `03-tasks.md`, and `04-contract.md`.

---

## ADR-RST-001 — Split the five templates into two cohesive vertical slices that reuse the existing safe pipeline

- **Status**: PROPOSED
- **Context**: The five remaining PRD v2 business scenes split naturally into
  high-urgency engineering operations (§10.4–10.6) and collaboration &
  coordination (§10.7–10.8). Both must reuse the existing `blocks[]` IR,
  `DecisionRequest` validator, Card 2.0 renderer, shared sanitizer, and
  CLI/MCP surfaces without destabilizing the three shipped built-ins.
- **Decision**:
  1. **Slice 1 (PR #13 — high-urgency engineering operations)**:
     `execution-blocked`, `risk-authorization`, `release-approval`, each a
     self-contained single-source module matching `pr-review.mjs` /
     `tech-decision.mjs` conventions, registered in the built-in registry and
     exposed through CLI/MCP/schema/Skill drift locks.
  2. **Slice 2 (PR #14 — collaboration & coordination + final sync)**:
     `info-request`, `resource-coordination`, plus the final registry →
     CLI → MCP → Skill/docs sync for all five templates (one consolidated
     drift-lock pass instead of per-slice churn).
  3. Both slices compile **only** to the existing allowlisted `blocks[]` IR
     and `DecisionRequest` schema, and render cards only through
     `renderBlocksToElements()` + shared Card 2.0 construction conventions.
  4. No new runtime dependency; Node.js built-in modules only.
- **Consequences**:
  - Slice 1 lands the three highest-urgency scenes first; Slice 2 lands the
    two collaboration scenes and performs the final docs/SKILL sync once.
  - Every template shares the same evidence error shape, `allow_input: false`
    default, safe blocks validation, protocol check, and sanitizer wiring.
- **Alternatives rejected**:
  - One monolithic slice of five templates: review surface too large to
    audit in one pass.
  - Five independent PRs: fragments registry/docs sync and multiplies drift
    risk across partial built-in lists.
  - Hand-building raw `DecisionRequest`s for these scenes: loses structured
    self-healing and scene-accurate evidence contracts.

---

## ADR-RST-002 — `execution-blocked` is an operations recovery template with a decision object, error evidence, and unblock options

- **Status**: PROPOSED
- **Context**: PRD v2 §10.4 执行阻塞: when the agent cannot continue executing,
  a human chooses the recovery path. Key materials: blocker reason, failed
  step, error logs, attempted operations, current status, candidate
  solutions, and per-solution impact. Raw `DecisionRequest`s vary per agent
  and cannot self-heal missing evidence.
- **Decision**:
  1. Add single-source module `src/templates/execution-blocked.mjs` exporting:
     `EXECUTION_BLOCKED_TEMPLATE = 'execution-blocked'`,
     `EXECUTION_BLOCKED_SCHEMA_VERSION = '1.0'`,
     `DEFAULT_EXECUTION_BLOCKED_OPTIONS`,
     shared `TemplateValidationError` (imported from
     `src/templates/pr-review.mjs`), `executionBlockedTemplate`,
     `validateExecutionBlockedInput`, `assertValidExecutionBlockedInput`,
     `compileExecutionBlockedInput`, `EXECUTION_BLOCKED_JSON_SCHEMA`,
     `EXECUTION_BLOCKED_MINIMAL_EXAMPLE`, `getExecutionBlockedSchema`.
     All methods accept the optional `{secrets}` context (ADR-RST-010).
  2. Required evidence:
     - `request_id` matching `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`;
     - `source_bot` (or `source_agent` alias) 1–64 chars;
     - `decision` object with required `id` (1–128 chars,
       `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300 chars);
       optional `revision` (1–128 chars, same safe charset) and `url`
       (http(s), ≤ 2000 chars);
     - `blocker_summary` (1–4000 chars, multiline);
     - `blocked_stage` (1–300 chars, single-line) — the task/stage that is
       blocked;
     - `root_cause` (1–4000 chars, multiline) — root cause / error evidence;
     - `impact` (1–2000 chars, multiline) — blast radius, timeout risk,
       affected users/services;
     - `attempted_steps` (dense string array ≤ 20 items, each 1–1000 chars,
       single-line) — recovery steps already tried;
     - `unblock_options` (dense array of 2–8 objects, exact keys
       `name`, `summary?`, `pros`, `cons`, `risk?`) where `name` is 1–120
       chars unique after trim, `pros`/`cons` are dense string arrays 1–10
       items each 1–500 chars, `summary` 1–1000 chars, `risk` 1–500 chars;
     - `recommended_option` (1–120 chars) that must exactly match one
       trimmed `unblock_options[].name` (mismatch is a self-healing
       `MISSING_REQUIRED_EVIDENCE` entry; duplicate trimmed names fail
       `INVALID_TEMPLATE_INPUT` with locked code `DUPLICATE_ALTERNATIVE_NAME`
       at `unblock_options[i].name`).
  3. Optional evidence: `reversibility` (1–2000 chars, multiline),
     `constraints` (dense string array ≤ 20 items each 1–1000 chars),
     `risks` (same), `evidence_markdown` (1–20000 chars), `images` (≤ 5
     protocol `ImageSpec`s), `tables` (≤ 3 protocol `TableSpec`s), `options`
     (2–4 valid `agent_hitl_v1` options), `goal_id`, `item_id`, `urgency`,
     `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`;
     `DEFAULT_EXECUTION_BLOCKED_OPTIONS = [{id:'retry_execution',
     label:'🔁 重试执行', style:'primary'}, {id:'switch_approach',
     label:'🔀 更换方案', style:'default'}, {id:'escalate_manual',
     label:'📞 转人工处理', style:'danger'}, {id:'abort_operation',
     label:'⏹️ 终止当前操作', style:'default'}]`; `allow_input` defaults
     `false`.
  5. Subject auto-binding: `subject_id = execution-blocked:<decision.id>`
     (prefix `execution-blocked:` is 18 chars + decision.id ≤ 128 =
     **≤ 146 < protocol limit 200**) and `subject_revision = decision.revision`
     is set only when `decision.revision` is provided (no fabricated revision).
  6. Validation mirrors `tech-decision`: missing/blank/wrong-type/over-
     limit/control-invalid required evidence returns
     `{ok:false, code:'MISSING_REQUIRED_EVIDENCE', template,
     missing:[{field,why,hint}], errors?}`; optional malformed values and
     unknown fields return `INVALID_TEMPLATE_INPUT` with
     `{field, code, why, hint}`; inputs are never mutated; inputs are read
     as plain objects only; `scanForbiddenKeys` rejects
     `__proto__`/`constructor`/`prototype` recursively; unknown top-level
     keys fail `UNKNOWN_FIELD` at `field:'$'` with zero raw key/value echo.
- **Consequences**:
  - Blocked executions get stable supersede semantics keyed by decision id
    and optional revision.
  - The recommended unblock option can never reference an option absent
    from the comparison table.
  - `attempted_steps` keeps the operator informed before choosing, and
    bounded arrays keep cards within safe block limits.
- **Alternatives rejected**:
  - Free-text blocker notes only: loses structured recovery comparison and
    consistency checks.
  - Requiring `decision.revision` always: many blocked executions are keyed
    by a stable decision id before a revision exists.
  - Echoing unknown field names in diagnostics: leak/ambiguity channel.

---

## ADR-RST-003 — `execution-blocked` compiles to a bounded safe blocks layout with timeline, error evidence, and option comparison table

- **Status**: PROPOSED
- **Context**: Operators need a readable single card: blocker summary, blocked
  stage, root cause/error evidence, impact/timeout risk, attempted steps, an
  unblock-options comparison table, and one-click actions. The layout must
  stay within the safe block IR limits and match existing conventions.
- **Decision**:
  1. Card header: `schema: '2.0'`,
     `config: {wide_screen_mode:true, update_multi:true}`; header title
     `truncateText("[Execution Blocked · " + source_bot + "] " + request.title, 200)`;
     request `title = truncateText(decision.id + ": " + decision.title, 200)`;
     header template = `headerTemplateFor(request)` (approval → orange;
     critical urgency → red).
  2. Blocks, in deterministic order:
     - `summary` — `**Execution Blocked · <decision.id>** — <decision.title>`,
       optional revision/url line, blank line, `blocker_summary`;
     - `callout` (`tone:'warning'`, title `阻塞环节`, markdown
       `blocked_stage`);
     - `callout` (`tone:'danger'`, title `根因与错误证据`, markdown
       `root_cause`);
     - `callout` (`tone:'warning'`, title `影响与超时风险`, markdown
       `impact`);
     - if `attempted_steps` non-empty: chunked `callout` (`tone:'info'`,
       title `已尝试的恢复步骤` / `已尝试的恢复步骤 (i/n)`) with `- ` bullet
       lines;
     - if `reversibility` present: `callout` (`tone:'info'`, title
       `可逆性`, markdown `reversibility`);
     - `table` (title `解除阻塞方案对比`) built from `unblock_options`:
       columns `option` (`方案`, name), `summary` (`概述`) only if any option
       has a summary, `pros` (`优点`, bullet lines), `cons` (`缺点`, bullet
       lines), `risk` (`风险`) only if any option has a risk; row keys match
       column names; recommended option row rendering unchanged (table stays
       neutral; recommendation lives in the summary/actions context);
     - if `risks` non-empty: chunked `callout` warning `风险提示`;
     - if `evidence_markdown` present: chunked `collapsible` (`title`
       `查看完整证据` / `查看完整证据 (i/n)`, `expanded:false`, markdown
       `evidence_markdown`, chunks concatenated with `\n\n---\n\n`);
     - each protocol `images` entry as `image` block; each extra `tables`
       entry as `table` block;
     - final `actions` block `{type:'actions', request}` with the normalized
       protocol request.
  3. Every block list passes through `renderBlocksToElements()` (fail closed
     on unknown/sparse/over-limit/control/nesting errors); final
     DecisionRequest passes `validateDecisionRequest()`; block count over
     `MAX_BLOCKS` fails closed with `TEMPLATE_COMPILE_ERROR` (never
     truncates evidence).
  3b. **Comparison-table aggregate length limit (locked)**: for each
     `unblock_options[]` option, the `pros` cell is produced by the exact
     expression below (identical to `tech-decision.mjs`), and the `cons`
     cell is the same expression over `cons` — at the locked maximum
     (10 items × 500 chars each) a single cell is ~5,029 chars — below
     `MAX_CELL_TEXT_LENGTH = 10_000`, so per-cell `TableSpec` validation
     will NOT fire. The binding guard is therefore the **aggregate check**,
     exactly mirroring `tech-decision.mjs` (`MAX_TABLE_CELL_CHARS = 10_000`):
     during **input validation** (before block compilation), compute
     `prosCell.length + consCell.length` per option; if it exceeds 10,000,
     emit `INVALID_TEMPLATE_INPUT` error
     `{field:'unblock_options', code:'INVALID_LENGTH',
     why:'comparison table cells exceed safe table limits',
     hint:'Shorten unblock_options[].pros/cons values so the comparison
     table fits TableSpec limits.'}`. This fails closed at the input-
     validation stage — never at compile stage, never silently truncated;
     render-stage `TableSpec` errors remain a fail-closed backstop for
     pathological cases.

     ```js
     pros.map((item) => `- ${item}`).join('\n')
     ```
  4. `getExecutionBlockedSchema()` returns a fresh defensive copy of
     `{template:'execution-blocked', schema_version:'1.0', json_schema,
     minimal_example}`; schema is JSON Schema draft 2020-12 with
     `additionalProperties:false`, explicit required fields, `anyOf`
     source_bot/source_agent, and bounded properties; `minimal_example`
     compiles `ok:true` through `compileExecutionBlockedInput`.
- **Consequences**:
  - Card layout is deterministic and testable via block type sequences and
    tags.
  - Large optional evidence fails closed at block limits instead of
    producing an invalid card.
- **Alternatives rejected**:
  - Skipping self-healing errors and throwing raw exceptions: breaks the
    agent retry contract.
  - Rendering the unblock comparison as raw markdown: bypasses the adaptive
    table renderer and its wide fallback.
  - Custom card renderer per template: bypasses shared Card 2.0 controls.

---

## ADR-RST-004 — `risk-authorization` is a high-risk operation authorization template with blast-radius evidence and explicit scope options

- **Status**: PROPOSED
- **Context**: PRD v2 §10.5 风险授权: judge whether to allow an agent to
  execute a risky operation. Key materials: operation content, impact scope,
  target object, risk level, rollback plan, expected result, and consequences
  of not executing. High-risk scenes may use combination UI; the template
  stays template-UI-first with structured evidence.
- **Decision**:
  1. Add single-source module `src/templates/risk-authorization.mjs`
     exporting `RISK_AUTHORIZATION_TEMPLATE = 'risk-authorization'`,
     `RISK_AUTHORIZATION_SCHEMA_VERSION = '1.0'`,
     `DEFAULT_RISK_AUTHORIZATION_OPTIONS`, `riskAuthorizationTemplate`,
     `validateRiskAuthorizationInput`, `assertValidRiskAuthorizationInput`,
     `compileRiskAuthorizationInput`, `RISK_AUTHORIZATION_JSON_SCHEMA`,
     `RISK_AUTHORIZATION_MINIMAL_EXAMPLE`, `getRiskAuthorizationSchema`.
  2. Required evidence:
     - `request_id` and `source_bot`/`source_agent` as ADR-RST-002;
     - `operation` object with required `id` (1–128 chars,
       `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`), `title` (1–300 chars,
       single-line), `summary` (1–2000 chars, multiline — operation
       content); optional `revision` (1–128 chars, same safe charset) and
       `url` (http(s), ≤ 2000 chars);
     - `target_scope` (1–500 chars, single-line) — target resource/scope;
     - `risk_level` (enum `low|medium|high|critical`, single token);
     - `blast_radius` (1–2000 chars, multiline) — blast radius & affected
       systems/users;
     - `rollback_plan` (1–4000 chars, multiline) — rollback/mitigation plan;
     - `compliance_ref` (1–300 chars, single-line) — compliance/audit
       reference (e.g. ticket/regulation id); optional `compliance_notes`
       (1–2000 chars, multiline) when extra audit context is needed.
  3. Optional evidence: `expected_result` (1–2000 chars, multiline),
     `not_executing_consequence` (1–2000 chars, multiline),
     `mitigations` (dense string array ≤ 20 items each 1–1000 chars),
     `constraints` (same), `evidence_markdown` (1–20000 chars), `images`
     (≤ 5), `tables` (≤ 3), `options` (2–4 valid protocol options),
     `goal_id`, `item_id`, `urgency`, `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`;
     `DEFAULT_RISK_AUTHORIZATION_OPTIONS = [{id:'approve_scoped',
     label:'✅ 批准（限定范围）', style:'primary'}, {id:'deny_operation',
     label:'❌ 拒绝执行', style:'danger'}, {id:'defer_decision',
     label:'⏸️ 暂缓决定', style:'default'}]`; `allow_input` defaults `false`.
  5. Subject auto-binding: `subject_id = risk-authorization:<operation.id>`
     (prefix `risk-authorization:` is 19 chars + operation.id ≤ 128 =
     **≤ 147 < protocol limit 200**); `subject_revision = operation.revision`
     is set only when `operation.revision` is provided.
  6. Validation mirrors ADR-RST-002 envelopes; `risk_level` wrong enum fails
     as a required `MISSING_REQUIRED_EVIDENCE` entry on `risk_level` with
     hint `Use one of low, medium, high, critical.` (semantic required
     mismatch follows the same self-healing pattern as
     `recommended_option`).
- **Consequences**:
  - High-risk operations get stable supersede semantics keyed by operation
    identity; approvers always see blast radius, rollback, and compliance
    reference before authorizing.
  - `risk_level` is a closed enum so cards and downstream routing can rely
    on it.
- **Alternatives rejected**:
  - Free-text risk description only: loses machine-readable risk level.
  - Approving without scope boundaries: the default option explicitly binds
    approval to a scoped operation.
  - Fabricating `subject_revision` when absent: breaks supersede honesty.

---

## ADR-RST-005 — `risk-authorization` compiles to a bounded safe blocks layout with risk callouts and a mitigation checklist

- **Status**: PROPOSED
- **Context**: Approvers need a readable single card: operation summary, risk
  level, target scope, blast radius, rollback plan, compliance reference,
  mitigations, and one-click authorization actions.
- **Decision**:
  1. Header/request mapping parallel to ADR-RST-003:
     `request.title = truncateText(operation.id + ": " + operation.title, 200)`;
     header title `[Risk Authorization · <source_bot>] <title>` truncated
     200; `request.summary = operation.summary`; header template =
     `headerTemplateFor(request)`.
  2. Blocks in deterministic order:
     - `summary` — `**Risk Authorization · <operation.id>** — <operation.title>`,
       optional revision/url line, blank line, `operation.summary`;
     - `callout` (`tone:'danger'`, title `风险等级`, markdown
       `**<risk_level>**\n\n<blast_radius>`);
     - `callout` (`tone:'info'`, title `目标范围`, markdown
       `target_scope` + optional `\n\n补充说明：\n<compliance_notes>` when
       present);
     - `callout` (`tone:'success'`, title `回滚方案`, markdown
       `rollback_plan`);
     - if `mitigations` non-empty: chunked `callout` (`tone:'info'`,
       title `缓解措施`, `- ` bullet lines);
     - if `not_executing_consequence` present: `callout` (`tone:'warning'`,
       title `不执行的后果`, markdown `not_executing_consequence`);
     - `callout` (`tone:'info'`, title `合规与审计`, markdown
       `compliance_ref` + optional `\n\n补充：\n<compliance_notes>`);
     - if `expected_result` present: `callout` (`tone:'info'`, title
       `预计结果`, markdown `expected_result`);
     - if `evidence_markdown` present: chunked `collapsible` `查看完整证据`
       (`expanded:false`);
     - protocol `images`, extra `tables`, final `actions` block with
       normalized request.
  3. Block construction passes through `renderBlocksToElements()`; request
     passes `validateDecisionRequest()`; block count over `MAX_BLOCKS` fails
     closed `TEMPLATE_COMPILE_ERROR`.
  4. `getRiskAuthorizationSchema()` returns a defensive copy of
     `{template:'risk-authorization', schema_version:'1.0', json_schema,
     minimal_example}`; minimal example compiles `ok:true`.
- **Consequences**:
  - Critical-risk cards render a danger header tone and a prominent risk
    callout; the adaptive renderer keeps wide cards readable.
- **Alternatives rejected**:
  - Combining risk level and blast radius into one free-text block: loses
    the closed enum.
  - Dropping compliance reference as optional-only: audit reviewers need it
    in the card even when brief.

---

## ADR-RST-006 — `release-approval` is a release-gating template with identity auto-binding, verification gates, and explicit release options

- **Status**: PROPOSED
- **Context**: PRD v2 §10.6 Release 放行: judge whether the current delivery
  satisfies release conditions. Key materials: PR list, commit, CI results,
  test report, acceptance evidence, unresolved issues, release notes, and
  rollback plan. The template must bind a release subject
  (`subject_id`/`subject_revision`) so supersede works per release target.
- **Decision**:
  1. Add single-source module `src/templates/release-approval.mjs`
     exporting `RELEASE_APPROVAL_TEMPLATE = 'release-approval'`,
     `RELEASE_APPROVAL_SCHEMA_VERSION = '1.0'`,
     `DEFAULT_RELEASE_APPROVAL_OPTIONS`, `releaseApprovalTemplate`,
     `validateReleaseApprovalInput`, `assertValidReleaseApprovalInput`,
     `compileReleaseApprovalInput`, `RELEASE_APPROVAL_JSON_SCHEMA`,
     `RELEASE_APPROVAL_MINIMAL_EXAMPLE`, `getReleaseApprovalSchema`.
  2. Required evidence:
     - `request_id` and `source_bot`/`source_agent` as ADR-RST-002;
     - `release` object with required `project` (1–120 chars,
       `^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$`), `version` (1–64 chars,
       `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`), `title` (1–300 chars,
       single-line), `revision` (7–64 hex chars — commit SHA or tag
       digest, same rule as `contract-change`), `summary` (1–4000 chars,
       multiline — release notes / delivery summary); optional `path`
       (1–400 chars, single-line) and `url` (http(s), ≤ 2000 chars);
     - `verification_gates` (dense array of 2–8 objects, exact keys
       `name`, `status`, `evidence?`) where `name` is 1–120 chars unique
       after trim, `status` is enum `pass|fail|pending`, `evidence` is
       1–1000 chars single-line; duplicate trimmed gate names fail
       `INVALID_TEMPLATE_INPUT` with locked code `DUPLICATE_GATE_NAME` at
       `verification_gates[i].name`;
     - `rollout_plan` (1–2000 chars, multiline);
     - `breaking_changes` (dense string array ≤ 20 items each 1–1000
       chars, single-line) — breaking changes or disclosures.
  3. Optional evidence: `unresolved_issues` (dense string array ≤ 20 items
     each 1–1000 chars), `rollback_plan` (1–4000 chars, multiline),
     `acceptance_evidence` (1–4000 chars, multiline), `constraints` (dense
     string array ≤ 20 items each 1–1000 chars), `risks` (same),
     `evidence_markdown` (1–20000 chars), `images` (≤ 5), `tables` (≤ 3),
     `options` (2–4 valid protocol options), `goal_id`, `item_id`, `urgency`,
     `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`;
     `DEFAULT_RELEASE_APPROVAL_OPTIONS = [{id:'approve_release',
     label:'✅ 放行发布', style:'primary'}, {id:'hold_release',
     label:'⏸️ 暂缓发布', style:'default'}, {id:'rollback_release',
     label:'⏪ 回滚版本', style:'danger'}]`; `allow_input` defaults `false`.
  5. Subject auto-binding: `subject_id = release:<project>@<version>`
     (prefix `release:` is 8 chars + project ≤ 120 + `@` 1 + version ≤ 64 =
     **≤ 193 < protocol limit 200**) and `subject_revision = release.revision`
     (7–64 < 200). Both are always set (release identity
     is required evidence, unlike optional `decision.revision`).
  6. Validation mirrors ADR-RST-002 envelopes; `verification_gates` wrong
     type or <2/>8 is a required structural failure on
     `verification_gates`; gate `status` wrong enum is a required
     `MISSING_REQUIRED_EVIDENCE` entry on `verification_gates[i].status`.
- **Consequences**:
  - Releases get stable supersede semantics keyed by project+version and
    revision; re-approvals of the same release target supersede cleanly.
  - Gate statuses are a closed enum so cards can render pass/fail/pending
    tones deterministically.
- **Alternatives rejected**:
  - Free-text verification notes only: loses structured gate comparison.
  - Deriving `subject_revision` from `release.version`: version strings
    are not content-addressable; revision must be hex.
  - Allowing arbitrary gate names/statuses: breaks deterministic rendering.

---

## ADR-RST-007 — `release-approval` compiles to a bounded safe blocks layout with a verification-gates table and disclosure callouts

- **Status**: PROPOSED
- **Context**: Release approvers need a readable single card: release
  identity and version, verification gates summary, unresolved risks,
  rollout/rollback plan, breaking changes or disclosures, and one-click
  release actions.
- **Decision**:
  1. Header/request mapping parallel to ADR-RST-003:
     `request.title = truncateText(release.project + "@" + release.version + ": " + release.title, 200)`;
     header title `[Release Approval · <source_bot>] <title>` truncated 200;
     `request.summary = release.summary`; header template =
     `headerTemplateFor(request)`.
  2. Blocks in deterministic order:
     - `summary` — `**Release · <project>@<version>** — <title>`,
       optional `` `<revision>` `` + optional ` · [查看发布](<url>)` or
       ` · \`<path>\``, blank line, `release.summary`;
     - `table` (title `验证门禁`) built from `verification_gates`: columns
       `gate` (`门禁`, name), `status` (`状态`, localized
       `通过`/`未通过`/`待验证` for `pass`/`fail`/`pending`), `evidence`
       (`证据`) only if any gate has evidence; row keys match column names;
     - if `unresolved_issues` non-empty: chunked `callout` warning
       `未解决问题` with `- ` bullet lines;
     - if `breaking_changes` non-empty: chunked `callout` warning
       `破坏性变更 / 披露` with `- ` bullet lines;
     - `callout` (`tone:'info'`, title `发布计划`, markdown `rollout_plan`);
     - if `rollback_plan` present: `callout` (`tone:'info'`, title
       `回滚方案`, markdown `rollback_plan`);
     - if `acceptance_evidence` present: `callout` (`tone:'success'`,
       title `验收证据`, markdown `acceptance_evidence`);
     - if `risks` non-empty: chunked `callout` warning `风险提示`;
     - if `evidence_markdown` present: chunked `collapsible` `查看完整证据`
       (`expanded:false`);
     - protocol `images`, extra `tables`, final `actions` block with
       normalized request.
  3. Block construction passes through `renderBlocksToElements()`; request
     passes `validateDecisionRequest()`; block count over `MAX_BLOCKS` fails
     closed `TEMPLATE_COMPILE_ERROR`.
  4. `getReleaseApprovalSchema()` returns a defensive copy of
     `{template:'release-approval', schema_version:'1.0', json_schema,
     minimal_example}`; minimal example compiles `ok:true`.
- **Consequences**:
  - The gates table uses the shared adaptive table renderer; failing gates
    are visible at a glance via the `状态` column.
- **Alternatives rejected**:
  - Rendering gates as bullet callouts only: loses side-by-side comparison.
  - Localizing status inside evidence text: enum stays machine-readable and
    the renderer localizes deterministically.

---

## ADR-RST-008 — `info-request` is a structured missing-information template with candidate choices and Path 1 `allow_input: false` default

- **Status**: PROPOSED
- **Context**: PRD v2 §10.7 信息补充: the agent is missing necessary
  information and needs the human to supply it. Key materials: current
  problem, missing information, why it is needed, usage purpose, existing
  information, and candidate answer modes. Per Path 1, `allow_input` defaults
  `false`: the user either clicks a fast one-click choice or replies directly
  in chat/voice with free text — no added input form.
- **Decision**:
  1. Add single-source module `src/templates/info-request.mjs` exporting
     `INFO_REQUEST_TEMPLATE = 'info-request'`,
     `INFO_REQUEST_SCHEMA_VERSION = '1.0'`,
     `DEFAULT_INFO_REQUEST_OPTIONS`, `infoRequestTemplate`,
     `validateInfoRequestInput`, `assertValidInfoRequestInput`,
     `compileInfoRequestInput`, `INFO_REQUEST_JSON_SCHEMA`,
     `INFO_REQUEST_MINIMAL_EXAMPLE`, `getInfoRequestSchema`.
  2. Required evidence:
     - `request_id` and `source_bot`/`source_agent` as ADR-RST-002;
     - `decision` object with required `id` (1–128 chars,
       `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300 chars);
       optional `revision` (1–128 chars, same safe charset) and `url`
       (http(s), ≤ 2000 chars);
     - `question` (1–2000 chars, multiline) — concise question /
       missing-context summary;
     - `missing_context` (1–2000 chars, multiline) — what is needed and
       why the task is blocked;
     - `usage_purpose` (1–1000 chars, multiline) — information usage
       purpose;
     - `candidate_choices` (dense array of 2–8 objects, exact keys
       `label`, `when`) where `label` is 1–200 chars single-line and `when`
       is 1–1000 chars single-line describing when the choice applies;
       duplicate trimmed labels fail `INVALID_TEMPLATE_INPUT` with locked
       code `DUPLICATE_CHOICE_LABEL` at `candidate_choices[i].label`.
  3. Optional evidence: `existing_info` (dense string array ≤ 20 items each
     1–1000 chars), `default_assumption` (1–2000 chars, multiline — the
     default assumption if the human does not reply),
     `evidence_markdown` (1–20000 chars), `images` (≤ 5), `tables` (≤ 3),
     `options` (2–4 valid protocol options), `goal_id`, `item_id`,
     `urgency`, `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`;
     `DEFAULT_INFO_REQUEST_OPTIONS = [{id:'choose_option_1',
     label:'💡 选择候选 1', style:'primary'}, {id:'choose_option_2',
     label:'💡 选择候选 2', style:'default'}, {id:'reply_in_chat',
     label:'💬 直接在聊天/语音回复', style:'default'}]`; `allow_input`
     defaults `false` and MUST NOT default to `true` (Path 1); with
     `allow_input:false` the third button is a one-click callback whose
     option id signals free-text reply — no remark form is rendered on
     desktop.
  5. Subject auto-binding: `subject_id = info-request:<decision.id>`
     (prefix `info-request:` is 13 chars + decision.id ≤ 128 =
     **≤ 141 < protocol limit 200**); `subject_revision = decision.revision`
     is set only when `decision.revision` is provided.
  6. Validation mirrors ADR-RST-002 envelopes; the three default option
     ids are stable callback identifiers (the agent maps the clicked id to
     the chosen candidate or a free-text instruction); explicit `options`
     override defaults and must still be 2–4 valid protocol options.
- **Consequences**:
  - Information requests get stable supersede semantics keyed by decision
    id; agents can distinguish "user picked candidate 1" from "user replied
    in chat" by option id without free-text form plumbing.
  - Path 1 semantics are locked: default `allow_input:false` keeps mobile
    one-click behavior; free text arrives through chat/voice replies.
- **Alternatives rejected**:
  - Defaulting `allow_input:true` to collect free text on desktop: violates
    Path 1 and changes mobile behavior.
  - Rendering candidates as a dynamic form: adds an input control Path 1
    explicitly avoids; candidates are one-click choices plus a chat reply.
  - Free-text `question` only: loses structured candidate comparison.

---

## ADR-RST-009 — `info-request` compiles to a bounded safe blocks layout with question, missing-context, and candidate-choice callouts

- **Status**: PROPOSED
- **Context**: Information providers need a readable single card: the
  concise question, what is missing and why, usage purpose, existing
  information, candidate choices, and the default assumption.
- **Decision**:
  1. Header/request mapping parallel to ADR-RST-003:
     `request.title = truncateText(decision.id + ": " + decision.title, 200)`;
     header title `[Info Request · <source_bot>] <title>` truncated 200;
     `request.summary = question`; header template =
     `headerTemplateFor(request)`.
  2. Blocks in deterministic order:
     - `summary` — `**Info Request · <decision.id>** — <decision.title>`,
       optional revision/url line, blank line, `question`;
     - `callout` (`tone:'warning'`, title `缺失信息`, markdown
       `missing_context`);
     - `callout` (`tone:'info'`, title `信息用途`, markdown
       `usage_purpose`);
     - if `existing_info` non-empty: chunked `callout` (`tone:'info'`,
       title `已有信息`, `- ` bullet lines);
     - `callout` (`tone:'success'`, title `候选选择`, markdown built by
       joining candidate lines `- **<label>**：<when>` with `\n`);
     - if `default_assumption` present: `callout` (`tone:'info'`, title
       `默认假设`, markdown `default_assumption`);
     - if `evidence_markdown` present: chunked `collapsible` `查看完整证据`
       (`expanded:false`);
     - protocol `images`, extra `tables`, final `actions` block with
       normalized request.
  3. Block construction passes through `renderBlocksToElements()`; request
     passes `validateDecisionRequest()`; block count over `MAX_BLOCKS` fails
     closed `TEMPLATE_COMPILE_ERROR`.
  4. `getInfoRequestSchema()` returns a defensive copy of
     `{template:'info-request', schema_version:'1.0', json_schema,
     minimal_example}`; minimal example compiles `ok:true`.
- **Consequences**:
  - The card stays compact: question first, missing context second, choices
    clearly enumerated, default assumption visible.
- **Alternatives rejected**:
  - Rendering candidates as a table: candidates are short prose choices,
    not comparable columns; callout bullets read better on mobile.
  - Omitting the default assumption: the agent needs a documented fallback
    when the human does not reply.

---

## ADR-RST-010 — `resource-coordination` is an allocation/priority template with owning-team evidence and explicit allocation options

- **Status**: PROPOSED
- **Context**: PRD v2 §10.8 资源协调: help the human judge how resources are
  allocated and priorities adjusted. Key materials: resource usage, current
  task, wait queue, impact scope, resource cost, and candidate adjustment
  plans.
- **Decision**:
  1. Add single-source module `src/templates/resource-coordination.mjs`
     exporting `RESOURCE_COORDINATION_TEMPLATE = 'resource-coordination'`,
     `RESOURCE_COORDINATION_SCHEMA_VERSION = '1.0'`,
     `DEFAULT_RESOURCE_COORDINATION_OPTIONS`,
     `resourceCoordinationTemplate`, `validateResourceCoordinationInput`,
     `assertValidResourceCoordinationInput`,
     `compileResourceCoordinationInput`,
     `RESOURCE_COORDINATION_JSON_SCHEMA`,
     `RESOURCE_COORDINATION_MINIMAL_EXAMPLE`,
     `getResourceCoordinationSchema`.
  2. Required evidence:
     - `request_id` and `source_bot`/`source_agent` as ADR-RST-002;
     - `decision` object with required `id` (1–128 chars,
       `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and `title` (1–300 chars);
       optional `revision` (1–128 chars, same safe charset) and `url`
       (http(s), ≤ 2000 chars);
     - `requested_resource` (1–300 chars, single-line) — requested
       resource/quota/dependency;
     - `owning_team` (1–120 chars, single-line) — owning team/service;
     - `urgency_note` (1–1000 chars, single-line) — urgency & deadline
       context;
     - `impact_scope` (1–2000 chars, multiline) — impact scope and affected
       work;
     - `allocation_options` (dense array of 2–8 objects, exact keys
       `name`, `summary?`, `pros`, `cons`, `risk?`) where `name` is 1–120
       chars unique after trim, `pros`/`cons` are dense string arrays 1–10
       items each 1–500 chars, `summary` 1–1000 chars, `risk` 1–500 chars;
       duplicate trimmed names fail `INVALID_TEMPLATE_INPUT` with locked
       code `DUPLICATE_ALLOCATION_NAME` at `allocation_options[i].name`.
  3. Optional evidence: `fallback_plan` (1–2000 chars, multiline —
     fallback/degradation option), `wait_queue` (dense string array ≤ 20
     items each 1–1000 chars), `constraints` (same), `risks` (same),
     `evidence_markdown` (1–20000 chars), `images` (≤ 5), `tables` (≤ 3),
     `options` (2–4 valid protocol options), `goal_id`, `item_id`,
     `urgency`, `expires_at`, `allow_input`.
  4. Defaults: `kind: 'approval'`;
     `DEFAULT_RESOURCE_COORDINATION_OPTIONS = [{id:'approve_allocation',
     label:'✅ 批准资源分配', style:'primary'}, {id:'propose_alternative',
     label:'🔁 提出替代方案', style:'default'}, {id:'defer_allocation',
     label:'⏸️ 暂缓分配', style:'default'}]`; `allow_input` defaults `false`.
  5. Subject auto-binding: `subject_id = resource-coordination:<decision.id>`
     (prefix `resource-coordination:` is 22 chars + decision.id ≤ 128 =
     **≤ 150 < protocol limit 200**); `subject_revision = decision.revision`
     is set only when `decision.revision` is provided.
  6. Validation mirrors ADR-RST-002 envelopes.
- **Consequences**:
  - Resource decisions get stable supersede semantics keyed by decision id;
    the owning team and requested resource are always visible before
    allocation.
- **Alternatives rejected**:
  - Free-text allocation notes only: loses structured option comparison.
  - Requiring `decision.revision` always: coordination requests are often
    keyed by a stable decision id first.

---

## ADR-RST-011 — `resource-coordination` compiles to a bounded safe blocks layout with an allocation-comparison table and wait-queue context

- **Status**: PROPOSED
- **Context**: Resource owners need a readable single card: requested
  resource, owning team, urgency/deadline, impact scope, allocation option
  comparison, wait queue, fallback plan, and one-click allocation actions.
- **Decision**:
  1. Header/request mapping parallel to ADR-RST-003:
     `request.title = truncateText(decision.id + ": " + decision.title, 200)`;
     header title `[Resource Coordination · <source_bot>] <title>` truncated
     200; `request.summary = impact_scope`; header template =
     `headerTemplateFor(request)`.
  2. Blocks in deterministic order:
     - `summary` — `**Resource Coordination · <decision.id>** — <decision.title>`,
       optional revision/url line, blank line, `impact_scope`;
     - `callout` (`tone:'info'`, title `资源与归属`, markdown
       `requested_resource` + `\n\n归属团队/服务：<owning_team>` +
       optional `\n\n紧急度：<urgency_note>`);
     - if `wait_queue` non-empty: chunked `callout` (`tone:'warning'`,
       title `等待队列`, `- ` bullet lines);
     - `table` (title `分配方案对比`) built from `allocation_options`:
       columns `option` (`方案`, name), `summary` (`概述`) only if any
       option has a summary, `pros` (`优点`, bullet lines), `cons` (`缺点`,
       bullet lines), `risk` (`风险`) only if any option has a risk; row
       keys match column names;
     - if `fallback_plan` present: `callout` (`tone:'info'`, title
       `降级与备选方案`, markdown `fallback_plan`);
     - if `risks` non-empty: chunked `callout` warning `风险提示`;
     - if `evidence_markdown` present: chunked `collapsible` `查看完整证据`
       (`expanded:false`);
     - protocol `images`, extra `tables`, final `actions` block with
       normalized request.
  3. Block construction passes through `renderBlocksToElements()`; request
     passes `validateDecisionRequest()`; block count over `MAX_BLOCKS` fails
     closed `TEMPLATE_COMPILE_ERROR`.
  3b. **Comparison-table aggregate length limit (locked)**: identical to
     ADR-RST-003 §3b, applied to `allocation_options[]`: per option,
     `prosCell.length + consCell.length > 10_000` during **input
     validation** (before block compilation) emits `INVALID_TEMPLATE_INPUT`
     error `{field:'allocation_options', code:'INVALID_LENGTH',
     why:'comparison table cells exceed safe table limits',
     hint:'Shorten allocation_options[].pros/cons values so the comparison
     table fits TableSpec limits.'}` — never compile stage, never silently
     truncated.
  4. `getResourceCoordinationSchema()` returns a defensive copy of
     `{template:'resource-coordination', schema_version:'1.0', json_schema,
     minimal_example}`; minimal example compiles `ok:true`.
- **Consequences**:
  - Allocation options are compared side by side through the shared
    adaptive table renderer; the owning team is prominent.
- **Alternatives rejected**:
  - Rendering allocation options as callouts only: loses side-by-side
    comparison.
  - Hiding the wait queue: coordination decisions need queue context.

---

## ADR-RST-012 — Extend the built-in registry to eight names with automatic collision protection, and do the final CLI/MCP/Skill/docs sync once in Slice 2

- **Status**: PROPOSED
- **Context**: Templates are only useful if discoverable through existing
  entrypoints and if docs/schemas cannot silently drift. Slice 1 lands three
  templates; Slice 2 lands two more and must perform one consolidated sync so
  the registry, CLI, MCP, Skill index, references, README, and docs describe
  the complete eight-template platform.
- **Decision**:
  1. `src/templates/index.mjs` imports and registers all five new
     built-ins beside the existing three; `BUILTIN_TEMPLATE_NAMES` is locked
     as the sorted eight
     `['contract-change', 'execution-blocked', 'info-request', 'pr-review',
     'release-approval', 'resource-coordination', 'risk-authorization',
     'tech-decision']`. `listTemplates()` returns those eight sorted plus any
     programmatic registrations.
  2. Collision protection is automatic: `registerTemplate()` duplicate
     attempts and `createTemplateCatalog()` external overlays keep throwing
     `TemplateRegistryError` with `.code='TEMPLATE_NAME_CONFLICT'`; external
     declarative templates cannot shadow any of the eight built-in names.
  3. `src/index.mjs` re-exports the new template objects/functions/schemas/
     constants under distinct names (`executionBlockedTemplate`,
     `compileExecutionBlockedInput`, `getExecutionBlockedSchema`, etc.); no
     duplicate `getSchema` binding is re-exported.
  4. CLI (`src/decision-send.mjs`): `--list-templates` lists all eight sorted
     descriptors; `--template <name> --schema` resolves all registered
     templates; unknown name remains structured `UNKNOWN_TEMPLATE` with
     sorted `available_templates` and exit 2; compile/send dry-run resolves
     all registered templates; usage text and examples updated.
  5. MCP (`src/mcp-server.mjs`): existing 9 tools keep names and strict
     `additionalProperties:false` input schemas; `list_decision_templates`
     returns sorted descriptors with `source`; `get_decision_template_schema`
     and `send_decision_card` resolve all catalog templates;
     `available_templates` lists all sorted names.
  6. Skill/docs drift (final sync, Slice 2):
     - generate and commit `skills/agent-lark-ui/references/execution-blocked.json`,
       `risk-authorization.json`, `release-approval.json`,
       `info-request.json`, `resource-coordination.json` equal to runtime
       `getSchema()` outputs;
     - update `skills/agent-lark-ui/SKILL.md` progressive disclosure rows
       and flags for all five new templates while staying within the
       drift test's 35–50 line limit (rewrite tersely; verify line count);
     - extend `test/skill-drift.test.mjs` to drift-lock all eight template
       references + `blocks-schema.json` and require the new Skill route
       tokens;
     - update `README.md`, `docs/protocol.md`, `CHANGELOG.md`, and add five
       minimal request examples (`examples/execution-blocked-request.json`,
       `examples/risk-authorization-request.json`,
       `examples/release-approval-request.json`,
       `examples/info-request-request.json`,
       `examples/resource-coordination-request.json`).
  7. Existing three built-ins' behavior, errors, blocks, card output,
     schema, and reference JSON stay unchanged.
  8. **Intentional built-in list expectation updates**: five existing test
     files hardcode the exact three-name built-in list and must be updated
     intentionally so full `npm test` stays green without write-scope
     violations: `test/templates-pr-review.test.mjs`,
     `test/template-catalog.test.mjs`, `test/mcp-external-template.test.mjs`,
     `test/review-round1.test.mjs`, `test/review-round2.test.mjs`. All five
     are added to the allowed write scope of both slices (Slice 1 updates
     them to the six-name list; Slice 2 updates them to the eight-name
     list). Their updates are limited to built-in list /
     `available_templates` expectations; every other assertion in those files
     stays intact.
  9. **CLI/MCP sync scope (locked)**: `src/decision-send.mjs` and
     `src/mcp-server.mjs` are in the write scope of **both** slices.
     Slice 1 updates usage text/descriptors to document the first three new
     templates; Slice 2 performs the final sync covering all five (usage
     text, descriptor guidance, and docs describing the complete
     eight-template surface). No functional CLI/MCP behavior changes — only
     discovery content and usage text grow.
- **Consequences**:
  - Agents discover all eight scene templates through existing
    schema/list/send flows.
  - Existing tests asserting the three-name built-in list change
    intentionally to the eight sorted built-ins; all other baseline
    assertions stay intact.
- **Alternatives rejected**:
  - Syncing docs per template inside each slice: repeated churn and higher
    drift risk; one consolidated sync in Slice 2.
  - Only documenting templates in README: agents rely on schema/list
    tooling and drift tests.
  - Renaming existing built-ins: breaking change with no benefit.

---

## ADR-RST-013 — All five templates reuse the v0.7.0 shared sanitizer and safe-example helpers with zero regressions

- **Status**: PROPOSED
- **Context**: v0.7.0 proved the shared sanitizer under active configured
  secrets: configured-secret-first scrubbing, non-colliding `[REDACTED]`
  marker reconciliation, domain-separated URL sanitization with
  `#fragment`/redirect stripping and non-URL full free-text fallback, and
  pre-URL C0/C1 rejection. The five new templates must inherit every one of
  those guarantees without re-implementing or weakening them.
- **Decision**:
  1. Every new template module imports and uses `src/templates/sanitize.mjs`
     exactly like `tech-decision.mjs`:
     - `sanitizeInput` clones all input strings through
       `sanitizeTemplateText` (free-text domain) before validation;
       schema-confirmed URL fields (`decision.url`, `operation.url`,
       `release.url`) pass through `sanitizeTemplateUrl` before URL
       validation (valid http(s) only: clear userinfo, remove sensitive
       query and `#fragment` params, sanitize nested redirect URLs;
       invalid/non-http(s) values fall back to the full free-text pipeline);
     - `sanitizeDiagnostics` maps every `missing`/`errors` entry's
       `field`/`code`/`why`/`hint` through `sanitizeTemplateDiagnostic`;
     - success payloads pass through `sanitizeTemplatePayload` before return;
       `getSchema()` re-sanitizes schema + minimal example with active
       secrets on every call.
  2. `get*Schema(context?)` builds minimal examples through
     `src/templates/example-safe.mjs` (`safeText`, `pickCandidate`,
     `generateCandidate`, `isSafeHttpUrlValue`, `pickSafeUrl`) with a
     repair pass mirroring `repairTechDecisionExample`: even under active
     configured secrets overlapping `http`/`https` or `[REDACTED]`, the
     returned minimal example compiles `ok:true` and contains no secret
     fragment; a full fallback example is used when repair fails.
  3. Bounded string/list lengths match v0.7.0 caps: request identifiers
     ≤ 128, titles ≤ 300, single-line text fields per-field ≤ 64–1000
     (exact per-field bounds are locked in `02-design.md` §4.1/§5.1/§6.1/
     §7.1/§8.1 — e.g. `blocked_stage` ≤ 300, `target_scope` ≤ 500,
     `requested_resource` ≤ 300, `owning_team` ≤ 120, `urgency_note` ≤ 1000,
     `compliance_ref` ≤ 300), multiline text fields per-field ≤ 1000–20000
     (exact per-field bounds locked; only `evidence_markdown` is 20000),
     dense string arrays ≤ 20 items × ≤ 1000 chars, option arrays 2–4,
     images ≤ 5, tables ≤ 3. Oversized inputs fail closed with
     `INVALID_LENGTH`/`MISSING_REQUIRED_EVIDENCE`.
  4. Per-kind `options` alignment: omitting `options` uses the template's
     frozen default options (approval kinds only); explicit arrays are
     validated via `validateDecisionRequest()` rules (2–4 options, unique
     ids, non-blank labels, `style ∈ {primary, danger, default}`); explicit
     invalid options fail closed — never silently defaulted.
  5. Compilation strictly via `src/blocks.mjs` + `validateDecisionRequest()`:
     blocks pass `validateBlocks`/`renderBlocksToElements`; the candidate
     request passes the protocol validator (probe + final); sanitized output
     is re-validated fail-closed (`SANITIZED_BOUNDS_ERROR` →
     `TEMPLATE_COMPILE_ERROR`) like `tech-decision`.
  6. `FORBIDDEN_KEYS` recursive rejection, `UNKNOWN_FIELD` folded no-echo
     diagnostics (`'$'` or container path, zero raw key/value echo),
     `MISSING_REQUIRED_EVIDENCE` self-healing hints, dense-array checks, and
     `source_bot` own-property precedence over `source_agent` alias all
     mirror the shipped templates exactly.
- **Consequences**:
  - No new sanitizer code is written; the five templates inherit the
    audited v0.7.0 pipeline, and Codex R1 finds zero ambiguity or security
    holes in sanitizer wiring.
- **Alternatives rejected**:
  - Per-template local scrubbing: duplicates logic and invites divergence.
  - Skipping `sanitizeTemplatePayload` on success results: outward leak
    channel.
  - Weakening URL-domain rules for new URL fields: reintroduces fragment/
    redirect token leaks.

---

## ADR-RST-014 — Phase 0 is a pure six-file spec anchor; implementation slices preserve backward compatibility and packaging

- **Status**: PROPOSED
- **Context**: LoopX flow requires Gate 1 human approval before
  implementation; the prior capsule established strict Phase 0 boundaries
  and evidence capture.
- **Decision**:
  1. **Phase 0 scope**: only the six files
     `specs/features/remaining-scene-templates/{00-context.md,
     01-decisions.md, 02-design.md, 03-tasks.md, 04-contract.md,
     05-evidence.md}` are added on `feat/remaining-scene-templates-spec`
     branched from `origin/main` `ec5778d24f39ce74cffe1febab776cd0f48cef6d`
     (`v0.7.0`). Zero changes to `src/`, `bin/`, `test/`, `skills/`,
     `examples/`, `docs/`, `README.md`, `CHANGELOG.md`, `package.json`,
     `package-lock.json`, or `~/.loopx/registry.global.json`. Contract
     remains `DRAFT`; Gate 1/Gate 2 are not self-approved; LoopX goal
     binding is `PENDING-GATE1-REGISTRATION`; no merge/release/registry
     write.
  2. **Backward compatibility in slices**:
     - existing built-ins' compile output, blocks, card, schema, reference
       JSON, and defaults stay unchanged (regression tests assert
       behavior; only global built-in list/available-template expectations
       intentionally gain the five new names);
     - raw `agent_hitl_v1` requests, store/lifecycle/receipt tools,
       callback protocol, Card 2.0 renderer, and table renderer are
       untouched;
     - existing 9 MCP tools retain names and input schemas;
     - no new runtime dependency (`package.json` dependency set unchanged);
       template code uses Node built-ins only; no package version bump
       inside the feature slices.
  3. **Packaging & hygiene**: `specs/` remains excluded from the npm
     tarball (`package.json.files` unchanged); `npm pack --dry-run --json`
     must show zero `specs/` entries; leak scan remains 0 findings;
     docs/Skill updates respect drift tests.
  4. **Slice gates** (detailed in `03-tasks.md`/`04-contract.md`): each
     slice requires RED tests before implementation, then full
     `npm test`, `npm run check:leaks`, `npm pack --dry-run --json` (0
     specs), `loopx-flow doctor`, `loopx-flow pre-review --l0-only --json`
     (0 violations), and registry SHA-256 unchanged; implementation
     begins only after human Gate 1 approval.
- **Consequences**:
  - Phase 0 can be reviewed/merged as documentation only without side
    effects.
  - Slices are independently reviewable and preserve existing
    integrations.
- **Alternatives rejected**:
  - Implementing any template code in Phase 0: violates the spec-anchor
    gate.
  - Changing package metadata/dependencies during Phase 0: unnecessary
    and blocks auditability.
  - Altering existing built-in list-dependent assertions silently:
    updates must be explicit and reviewed.
