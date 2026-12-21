---
name: agent-lark-ui
description: Send Feishu/Lark human-in-the-loop decision cards (Card 2.0) from agents using templates, safe semantic blocks, or raw agent_hitl_v1 requests.
---

# agent-lark-ui

Progressive disclosure index: read only the reference for the task at hand.

## Route by task

| Scenario | Read this first | Emit / preview |
| --- | --- | --- |
| PR Review / Gate 2 approval | `references/pr-review.json` | `--template pr-review --schema` (optional `--layout-hint compact\|executive\|detailed`, `--capability-profile <name>`, `--composer-timeout <ms>`; input fields `review_bug_matrix`, `review_links`) |
| Contract Change / Gate 1 approval | `references/contract-change.json` | `--template contract-change --schema` |
| Tech Decision approval | `references/tech-decision.json` | `--template tech-decision --schema` |
| Execution Blocked (unblock plan) | `references/execution-blocked.json` | `--template execution-blocked --schema` |
| Info Request (information gathering) | `references/info-request.json` | `--template info-request --schema` |
| Resource Coordination (resource allocation) | `references/resource-coordination.json` | `--template resource-coordination --schema` |
| Risk Authorization (production risk) | `references/risk-authorization.json` | `--template risk-authorization --schema` |
| Release Approval (gate + rollback) | `references/release-approval.json` | `--template release-approval --schema` |
| External templates (declarative JSON v1) | `references/blocks-schema.json` + `README.md` format | `--list-templates --template-file <path>` |
| Any other or custom card | `references/blocks-schema.json` | `--blocks-schema` |
| Authorized decision (card-level allowlist) | No reference; `--allowed-approvers ou_x,ou_y` post-compilation attach | Send + restrict callbacks to listed open_ids |
| Direct one-off decision | No reference | Raw `agent_hitl_v1` DecisionRequest |

## Two entrypoints

- **Authorization / feed guard (v0.8.0)**: `--allowed-approvers <ou_list>` (CLI) or `allowed_approvers` (MCP) attaches a card-level open_id allowlist **after** template compilation — only listed users may act; omitted means open-chat approval, and a superseding card never inherits the old card's restrictions. Feed dedup/coalescing (`--feed-dedup-path` / `AGENT_LARK_FEED_DEDUP_PATH`, CLI only) suppresses/coalesces noisy non-priority sends and surfaces `FEED_SUPPRESSED` / `FEED_COALESCED` warnings; priority `approval`/`critical` always bypasses. MCP `get_decision_metrics` is pure-read.

- **CLI**: `agent-lark-send --list-templates` lists eight template descriptors; `--template contract-change --schema`, `--template tech-decision --schema`, `--template execution-blocked --schema`, `--template info-request --schema`, `--template resource-coordination --schema`, `--template risk-authorization --schema`, and `--template release-approval --schema` print template schemas (`--blocks-schema` prints the safe blocks catalog). Compile with `--template <name> --request input.json --dry-run --json`, then optionally `--chat-id oc_...` to send. Lock stale pending decisions with `--invalidate <request_id>` / `--cancel <request_id>` (optional `--reason`); record outcomes with `--apply <id>` / `--fail <id>` (`--summary`, `--execution-id`, `--reported-by`) and query with pure-read `--status <id>`. External templates: `--template-file <path>` / `--templates-dir <dir>` (or `AGENT_LARK_TEMPLATES_DIR` when neither flag is set) load declarative JSON v1 only in `--list-templates`, `--schema`, and `--template`; explicit flags override env, and name collisions fail closed `TEMPLATE_NAME_CONFLICT`. Durable inbox: `agent-lark-ui inbox pull [--peek|--claim] [--chat-id <id>] [--limit <n>] [--json]` and `agent-lark-ui inbox ack --message-id <id> [--message-ids a,b] [--lease-id <id>] [--json]`.
- **Local MCP (stdio)**: `agent-lark-mcp` (binary `bin/agent-lark-mcp.mjs`). Tools (14): `list_decision_templates`, `get_decision_template_schema`, `get_ui_blocks_schema`, `send_decision_card`, `invalidate_decision_card`, `cancel_decision_card`, `mark_decision_applied`, `mark_decision_failed`, `get_decision_status`, `get_decision_metrics` (pure-read; optional `since` ISO bound and `reconcile` backfill; reads real outbox counts via a read-only store when `AGENT_OUTBOX_PATH` is configured), `wait_for_decision` (pure-local polling of the shared store; no network or credentials), plus `peek_inbound_inbox`, `claim_inbound_batch`, and `ack_inbound_messages` (local durable inbox, same semantics as `agent-lark-ui inbox pull|ack`). Call `send_decision_card` with `dry_run: true` before any live send. Feed-dedup/coalescing is CLI-only (`--feed-dedup-path` / `AGENT_LARK_FEED_DEDUP_PATH`) — the MCP server has no feedDedup argument.

## Guardrails

- Templates fail closed with structured `MISSING_REQUIRED_EVIDENCE`; add the listed required evidence and retry, never invent evidence.
- External declarative JSON v1 templates are pure data (no JS), compile only into safe blocks/DecisionRequest/Card 2.0, default `allow_input: false`, and fail with `MISSING_REQUIRED_EVIDENCE` when required fields are absent; loader/security failures fail closed with sanitized diagnostics.
- Only the 11 semantic block types in `references/blocks-schema.json` (`summary`, `table`, `callout`, `collapsible`, `image`, `divider`, `actions`, `metric_row`, `checklist`, `diff_summary`, `review_bug_matrix`) are allowed; templates emit a neutral Card 2.0 with no raw Card JSON. `--layout-hint compact` folds callouts/tables/collapsibles away (summary → metric_row if KPI evidence → actions), `executive` folds review/risks/evidence into one logical fold (a single collapsible, or per-chunk collapsibles when evidence exceeds one block's markdown limit), `detailed` keeps the evidence-dense layout; `--capability-profile` and `--composer-timeout` compile against the named capability profile and bound async adapter composition.
- Raw `agent_hitl_v1` requests keep protocol compatibility; `allow_input` defaults to `false` (plain one-click callbacks on mobile), set it `true` only when a deliberate free-text/input control is needed.
- Active secrets are scrubbed from template outputs and diagnostics; control characters are rejected or normalized; clean URLs and schema literals stay intact.
- Missing templates return structured `UNKNOWN_TEMPLATE` plus available templates.
- `resolved` is not execution success: report actual outcomes with `mark_decision_applied` / `mark_decision_failed` (or CLI `--apply` / `--fail`); conflicting `execution_id` returns `EXECUTION_CONFLICT`.
- Live sends/receipts need Feishu credentials; `dry_run: true` needs none; errors/logs never include app secrets or webhook URLs.
- **Local zero-webhook loop / domain**: `agent-lark-bridge --local-hitl` (or `AGENT_HITL_LOCAL_ONLY=1`) commits card clicks directly to the shared local `AGENT_HITL_STORE` without `AGENT_WEBHOOK_URL`; call MCP `wait_for_decision` (summary timeout default 30000 ms, cap 600000 ms) to await the resolved choice. `FEISHU_DOMAIN=feishu|lark` selects the SDK domain (`feishu` default → `open.feishu.cn`; `lark` → `open.larksuite.com`).
- **Doorbell + Pull/Ack**: the gateway stays a v0.9.1 Doorbell (no `Idempotency-Key`/`batch_id` rotation; at-least-once). Drain the local inbox via `agent-lark-ui inbox pull|ack` or the three inbox MCP tools: peek is read-only, claim is shared-lease whole-group all-or-nothing, ACK is idempotent and lease-fenced for `in_flight`, and missing config returns `INBOX_NOT_CONFIGURED` with zero writes; errors are scrubbed, `inbound_dispatch`/`inbound_dead_letter` logs are structured, and GC keeps the newest two revisions per record by default (active leases deferred).

## References

- `references/pr-review.json`, `references/contract-change.json`, `references/tech-decision.json`, `references/execution-blocked.json`, `references/info-request.json`, `references/resource-coordination.json`, `references/risk-authorization.json`, `references/release-approval.json`, and `references/blocks-schema.json`: runtime generated, drift-locked by `test/skill-drift.test.mjs`.
