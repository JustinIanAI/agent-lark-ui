---
name: agent-lark-ui
description: Send Feishu/Lark human-in-the-loop decision cards (Card 2.0) from agents using templates, safe semantic blocks, or raw agent_hitl_v1 requests.
---

# agent-lark-ui

Progressive disclosure index: read only the reference for the task at hand.

## Route by task

| Scenario | Read this first | Emit / preview |
| --- | --- | --- |
| PR Review / Gate 2 approval | `references/pr-review.json` | `--template pr-review --schema` |
| Any other or custom card | `references/blocks-schema.json` | `--blocks-schema` |
| Direct one-off decision | No reference | Raw `agent_hitl_v1` DecisionRequest |

## Two entrypoints

- **CLI**: `node bin/agent-lark-send.mjs --template pr-review --schema` prints the
  template schema; `--blocks-schema` prints the safe blocks catalog. Compile
  with `--template pr-review --request input.json --dry-run --json`, then
  optionally `--chat-id oc_...` to send. Lock stale pending decisions with
  `--invalidate <request_id>` / `--cancel <request_id>` (optional `--reason`);
  record outcomes with `--apply <id>` / `--fail <id>` (`--summary`,
  `--execution-id`, `--reported-by`) and query with pure-read `--status <id>`.
- **Local MCP (stdio)**: `agent-lark-mcp` or `node bin/agent-lark-mcp.mjs`.
  Tools: `list_decision_templates`, `get_decision_template_schema`,
  `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`,
  `cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`,
  `get_decision_status`. Call `send_decision_card` with `dry_run: true` before any live send.

## Guardrails

- Templates fail closed with structured `MISSING_REQUIRED_EVIDENCE`; add the
  listed required evidence and retry, never invent evidence.
- Only the 7 semantic blocks in `references/blocks-schema.json` are allowed;
  templates emit a neutral Card 2.0 with no raw Card JSON.
- Raw `agent_hitl_v1` requests keep protocol compatibility; `allow_input`
  defaults to `false` (plain one-click callbacks on mobile), set it `true`
  only when a deliberate free-text/input control is needed.
- Missing templates return structured `UNKNOWN_TEMPLATE` plus available templates.
- `resolved` is not execution success: report actual outcomes with
  `mark_decision_applied` / `mark_decision_failed` (or CLI `--apply` /
  `--fail`); conflicting `execution_id` returns `EXECUTION_CONFLICT`.
- Live sends/receipts need Feishu credentials; `dry_run: true` needs none;
  errors/logs never include app secrets or webhook URLs.
## References

- `references/pr-review.json` / `references/blocks-schema.json`: runtime generated, drift-locked by `test/skill-drift.test.mjs`.
