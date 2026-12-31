# Agent Onboarding

## What this guide is for

This guide lets a human paste one safe prompt into an autonomous coding agent
so the agent can configure `agent-lark-ui` without leaking credentials and
without sending anything to Feishu without consent.

Install the published `v1.2.2` release from the npm registry
(`npm install -g agent-lark-ui`), or use the pinned tag tarball
(`https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz`)
or an existing clone.

## For Human

Copy the block below to your agent as-is:

````text
Set up agent-lark-ui for me.

1. Install it from the npm registry (npm install -g agent-lark-ui), or from
   the pinned tag tarball
   https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz,
   or use my existing clone.
2. Ask me for exactly three values and nothing else:
   - FEISHU_APP_ID
   - FEISHU_APP_SECRET
   - FEISHU_CHAT_ID (the target chat id, e.g. oc_example_chat_001)
   Do not ask for tenant tokens, user tokens, or admin credentials.
3. Write FEISHU_APP_ID and FEISHU_APP_SECRET into an operator-owned env file
   at /absolute/path/to/agent-lark-ui.env, create it with `umask 077` and
   `chmod 600`, and never write it inside a repository. Set AGENT_ENV_FILE to
   that path. Never echo the secret or any credential in chat, logs, or
   command output. FEISHU_CHAT_ID (fallback LARK_CHAT_ID) is only an optional
   default used when --chat-id (CLI) or chat_id (MCP tool) is omitted; an
   explicit --chat-id or chat_id always wins, so prefer passing --chat-id on
   the live CLI command or chat_id on the MCP tool. Env files resolve as
   --env-file, then AGENT_ENV_FILE, FEISHU_ENV_FILE, FEISHU_BRIDGE_ENV_FILE,
   .env in the current working directory, then the package .env; process
   environment values win over file values.
4. First run a non-destructive dry-run preview from any working directory
   with agent-lark-send and this self-contained request on stdin:

   ```sh
   agent-lark-send --request - --dry-run --json <<'JSON'
   {"request_id":"req_onboarding_demo_001","source_bot":"assistant","goal_id":"goal_onboarding","item_id":1,"kind":"single_choice","title":"Onboarding dry-run check","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
   JSON
   ```

   Or call the agent-lark-mcp tool send_decision_card with dry_run: true and
   the same request object. Send nothing to Feishu yet. The dry-run JSON
   reports request_id req_onboarding_demo_001.
5. Show me the exact live command with the chat id and the request id
   (req_onboarding_demo_001) visible, reusing the same request and heredoc
   without --dry-run, with the secret redacted, then wait for my explicit
   confirmation before running it.
6. Report the installed version, the dry-run result, and these v1.2.2
   limitations: default card-click completion needs agent-lark-bridge with a
   reachable AGENT_WEBHOOK_URL, while a zero-webhook local loop runs
   agent-lark-bridge --local-hitl (or AGENT_HITL_LOCAL_ONLY=1) and awaits the
   click with the MCP tool wait_for_decision; FEISHU_DOMAIN defaults to feishu
   (open.feishu.cn) and accepts lark for the international domain
   (open.larksuite.com); and FEISHU_CHAT_ID is only an optional default that
   an explicit --chat-id always overrides.

Never echo FEISHU_APP_SECRET. Stop and ask me if anything is unclear.
````

## For Agent

Follow these steps in order:

1. **Confirm the install mode.** Check whether `agent-lark-send` is already on
   `PATH` (global install from `npm install -g agent-lark-ui`); otherwise use
   `npx --yes --package agent-lark-ui -- agent-lark-send` or the pinned
   tarball fallback
   `npx --yes --package https://github.com/JustinIanAI/agent-lark-ui/archive/refs/tags/v1.2.2.tar.gz -- agent-lark-send` (keep `--` before the bin on Node.js 26+ so `--env-file` reaches the bin).
   Record the installed version (`package.json#version`).
2. **Collect exactly three values.** Ask only for `FEISHU_APP_ID`,
   `FEISHU_APP_SECRET` and `FEISHU_CHAT_ID`. Never request app tokens,
   tenant tokens, or admin credentials.
3. **Create the env file safely.** Use an operator-owned path outside any
   repository, for example `/absolute/path/to/agent-lark-ui.env`, with
   `umask 077` and `chmod 600` (or run `agent-lark-ui init --env-file
   /absolute/path/to/agent-lark-ui.env`, which writes mode 0600 atomically).
   Write `LARK_APP_ID`/`FEISHU_APP_ID` and `LARK_APP_SECRET`/`FEISHU_APP_SECRET`
   (and `AGENT_WEBHOOK_URL` if the user provides one) into it. `FEISHU_CHAT_ID`
   (fallback `LARK_CHAT_ID`) may be written as an optional default, but prefer
   passing `--chat-id` (CLI) or `chat_id` (MCP tool) on live sends because an
   explicit value always wins.
4. **Take the credential-free path for the live command.** Export
   `AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env` for the command, or
   pass `--env-file /absolute/path/to/agent-lark-ui.env` to any bin (CLI
   tools, bridge, `agent-lark-mcp` and `agent-lark-ui` all accept it). Env
   files resolve as explicit `--env-file`, then `AGENT_ENV_FILE`,
   `FEISHU_ENV_FILE`, `FEISHU_BRIDGE_ENV_FILE`, `.env` in the current working
   directory, then the package `.env`; non-empty process environment values
   win over file values. Never echo the secret or print file contents; when
   reading configuration back, report only key names and `set`/`unset`.
5. **Validate with a dry run first.** From any working directory, run the
   self-contained request on stdin:

   ```sh
   agent-lark-send --request - --dry-run --json <<'JSON'
   {"request_id":"req_onboarding_demo_001","source_bot":"assistant","goal_id":"goal_onboarding","item_id":1,"kind":"single_choice","title":"Onboarding dry-run check","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
   JSON
   ```

   Or call `send_decision_card` through `agent-lark-mcp` with `dry_run: true`
   and the same JSON object. Show the JSON result (it includes `dry_run: true`
   and `request_id: "req_onboarding_demo_001"`). Both are non-destructive and
   send nothing to Feishu.
6. **Ask for explicit confirmation.** Show the exact live command reusing the
   same request heredoc without `--dry-run`, with `--chat-id` (CLI) or
   `chat_id` (MCP tool) and the request id visible and the secret redacted:

   ```sh
   AGENT_ENV_FILE=/absolute/path/to/agent-lark-ui.env agent-lark-send --request - --chat-id oc_example_chat_001 --json <<'JSON'
   {"request_id":"req_onboarding_demo_001","source_bot":"assistant","goal_id":"goal_onboarding","item_id":1,"kind":"single_choice","title":"Onboarding dry-run check","summary":"Pick one option.","urgency":"normal","options":[{"id":"a","label":"Option A","style":"primary"},{"id":"b","label":"Option B","style":"default"}]}
   JSON
   ```

   Replace the example `--chat-id` with the human-supplied `FEISHU_CHAT_ID`
   and keep the request id `req_onboarding_demo_001`. Wait for explicit
   confirmation before running the command without `--dry-run`.
7. **Register MCP only if requested.** Configure `agent-lark-mcp` in the
   client with `AGENT_ENV_FILE` in the env block, following
   [`INTEGRATIONS.md`](INTEGRATIONS.md).
8. **Explain local HITL and inbox options if asked.** Card-click completion
   requires the resident `agent-lark-bridge`: default mode resolves clicks
   through a reachable `AGENT_WEBHOOK_URL`, while
   `agent-lark-bridge --local-hitl` (or `AGENT_HITL_LOCAL_ONLY=1`) commits
   clicks directly to the shared local store without a webhook and the MCP
   tool `wait_for_decision` polls that store locally. If
   `AGENT_LARK_INBOUND_INBOX_DIR` is set, the durable inbox can be drained
   locally with `agent-lark-ui inbox pull|ack` or the MCP
   `peek_inbound_inbox` / `claim_inbound_batch` / `ack_inbound_messages`
   tools; inbox consumers need no Feishu credentials, and the gateway stays a
   Doorbell whose `Idempotency-Key`/`batch_id` never rotate. Derived inbound
   payloads and inbox records carry deterministic `context_hint`
   (`has_explicit_mention`, `thread_root_id`, `related_request_id`), and
   `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` opts into grouping dispatch and
   inbox peek/claim by trimmed thread root (claim stays shared-lease
   whole-group, ACK by `message_id`). Card defaults are `{ width_mode: "fill",
   update_multi: true }` with UX-009 tables (native by default; `px_scroll`
   widths in `100px..260px`, `percent_fit` keeps the `UX-008` damped weights
   and largest-remainder percentages, `auto` omits auto widths, explicit
   widths verbatim; `freeze_first_column` auto at 3+ columns; pagination
   default/max 10; no default `row_max_height`; `header_lines: 2`;
   `lark_md` rich cells; `kv_cards` only for explicit mode, unsupported
   profiles, or > 50 columns / > 100 rows / > 5 tables per card / code
   fences), `scale_type: "fit_horizontal"` images, semantic
   `intent` headers, `recommended` first-wins primary, `button_label`
   attenuation over 28 visual units in `row_split`, and unified L4 pipeline
   warnings (for multi-line `agent-lark-reply` Markdown, prefer
   `--text-file <path>` or stdin `--text-file -`; v1.2.2 isolates fenced code
   blocks and surfaces non-blocking `MALFORMED_TABLE`,
   `TITLE_HEADING_MISMATCH`, `MULTIPLE_H1_HEADINGS`,
   `LITERAL_ESCAPED_NEWLINE`, and `LONG_UNSTRUCTURED_MARKDOWN` warnings, while
   unreleased builds additionally emit `FULLWIDTH_PIPE_PSEUDO_TABLE`; put
   comparison matrices in `request.tables[]` for decision/receipt cards or a
   narrow ASCII GFM table for Markdown replies). Live sends read back the persisted store and fail closed with
   `STORE_PERSIST_FAILED` / `STORE_READBACK_FAILED` orphan-card locking. Set
   `FEISHU_DOMAIN=lark` for the international Lark domain; the default `feishu`
   uses `open.feishu.cn`. When the inbox is enabled, subscribe the bot to
   `im.message.recalled_v1` and let the bridge mark matching inbound records
   terminal `recalled` (never `acked`; both MCP `ack_inbound_messages` and CLI
   `agent-lark-ui inbox ack` report a `recalled` bucket in JSON and text
   output); outbound recall is
   `agent-lark-ui recall --message-id <id> [--json]` (calls `im.message.delete`
   once, fails closed with sanitized `FEISHU_API_ERROR`). Live card sends can
   close the inbox record in one step with
   `agent-lark-send --ack-message-id <id> [--ack-lease-id <id>]` (ACK last,
   fail-closed); inbound records gain additive `context_hint.delivery_intent`
   (`steer` | `queue`) and `append_of`, and recall records are one-way: do not
   share the inbox directory with an older reader or downgrade in place — drain
   or archive first.
9. **Report actual outcomes only.** If a command fails, show the sanitized
   error and stop.
10. **State the `v1.2.2` limits.** `FEISHU_CHAT_ID`
    is only an optional default that an explicit `--chat-id` overrides;
    `FEISHU_DOMAIN` defaults to `feishu` (`open.feishu.cn`) and accepts `lark`
    for international Lark (`open.larksuite.com`); default card-click
    completion still needs `agent-lark-bridge` with a reachable
    `AGENT_WEBHOOK_URL`, while `agent-lark-bridge --local-hitl` (or
    `AGENT_HITL_LOCAL_ONLY=1`) plus MCP `wait_for_decision` completes the loop
    locally without a webhook (inbound message forwarding still requires a
    valid `AGENT_WEBHOOK_URL`, and a configured `AGENT_LARK_INBOUND_INBOX_DIR`
    is drained with `agent-lark-ui inbox pull|ack` or the three inbox MCP
    tools; the gateway idempotency key does not rotate). MCP feed dedup is
    opt-in live-only via `send_decision_card.feed_dedup`: never enabled by env
    or config, rejected with `dry_run: true`, returns `FEED_SUPPRESSED` /
    `FEED_COALESCED` warnings with no `message_id` and no store write;
    omitted defaults (`allow_input: false`, primary option style, explicit
    styles preserved) are shared by templates, CLI and MCP; MCP
    `send_decision_card.intent` and CLI `--intent` accept
    `success|info|warning|error`, and option `recommended: true` highlights
    the first flagged option as primary without reordering.

## Verified onboarding research boundary

Automated app onboarding is research-only in this release: no `onboard`
command or QR helper ships, and this guide keeps the manual path (create the
app, enable the scopes from [`permissions/feishu-full-bridge.json`](permissions/feishu-full-bridge.json), then have
the agent write the env file as above). Research verified the SDK
`registerApp` API with separate `appPreset` and `addons` parameters:
`appPreset` can pre-fill public app name/description/avatar URL, while
`addons` accepts only `preset`, scopes, events and callbacks (public
scopes/events/callbacks, gray-scale availability in the console), and the flow
returns a URL rather than a QR code. It cannot set sensitive security configuration, long-connection mode
or request URLs, cannot publish/review the app, and adds no automatic
credential write. For reliable recall handling, also subscribe the app to
`im.message.recalled_v1` and read the recall permissions notes in
[`QUICKSTART.md`](QUICKSTART.md); outbound recall itself is
`agent-lark-ui recall --message-id <id>` once the bot can delete its own
messages. Treat any "one-click onboarding" claim as unverified until the
console page is confirmed; keep the manual steps and residual checklist.

## Safety rules

- Never echo, log, paste, or commit `FEISHU_APP_SECRET` or any token.
- Ask only for `FEISHU_APP_ID`, `FEISHU_APP_SECRET` and `FEISHU_CHAT_ID`.
- Run `--dry-run` (CLI) or `dry_run: true` (MCP) first, always.
- Errors and logs are sanitized with a closed whitelist and secret scrubbing
  (including Authorization/Bearer values); never paste raw response headers or
  tokens back to the human.
- Obey the `never echo` rule for every credential and the
  `explicit confirmation` gate before any live Feishu send or patch.
- Do not place the env file inside a git repository; create it with
  `chmod 600`.
- Do not guess chat ids or user ids; use the values the human supplied.
- Install from the npm registry (`npm install -g agent-lark-ui`) or the
  pinned `v1.2.2` tag tarball URL above.

## Expected outputs

Report back:

- the installed version (`1.2.2`) and install mode;
- the env file path (not its contents) and that it is `chmod 600`;
- the dry-run JSON result;
- the live command preview with values redacted, and the actual result only
  after explicit confirmation;
- any `v1.2.2` limitations that apply: MCP `feed_dedup` requires explicit
  per-call live opt-in (no env/config auto-enable, `dry_run: true` rejected);
  default local HITL callbacks need
  bridge + `AGENT_WEBHOOK_URL`, while `agent-lark-bridge --local-hitl` (or
  `AGENT_HITL_LOCAL_ONLY=1`) plus MCP `wait_for_decision` closes the click
  loop without a webhook (inbound forwarding still needs `AGENT_WEBHOOK_URL`);
  `FEISHU_DOMAIN` defaults to `feishu` (`open.feishu.cn`) and accepts `lark`
  (`open.larksuite.com`); `FEISHU_CHAT_ID` is only an optional default
  overridden by an explicit `--chat-id`; a configured
  `AGENT_LARK_INBOUND_INBOX_DIR` is drained with `agent-lark-ui inbox pull|ack`
  or MCP `peek_inbound_inbox` / `claim_inbound_batch` / `ack_inbound_messages`
  without rotating gateway idempotency keys (opt-in
  `AGENT_LARK_INBOUND_BATCH_BY_ROOT=true` partitions dispatch and peek/claim
  by trimmed thread root, with deterministic `context_hint` on inbound
  records); and MCP `feed_dedup` is opt-in live-only (never env/config-enabled
  and rejected for `dry_run: true`).

## Local repository guardrails (Git clones)

When working in a Git clone of `agent-lark-ui` (contributing or running a coding agent on the repository itself):

- Running `npm install` (or `npm ci`) runs the `prepare` script (`node scripts/install-git-hooks.mjs`), which configures Git `core.hooksPath` to `.githooks` automatically unless a custom `core.hooksPath` is already set.
- Published npm installs and non-Git directories skip hook installation cleanly with exit code `0`.
- Every local `git commit` runs `.githooks/pre-commit`, which executes `npm run lint` (`check:leaks`, `check:docs-onboarding`, `check:links`) and `npm run typecheck` (`check:arch`) and blocks the commit if any check exits non-zero.
- To register the hook manually or run the full CI-parity guardrail suite locally, see `AGENTS.md` and run:

```sh
node scripts/install-git-hooks.mjs
npm run lint
npm run typecheck
npm run build
npm test
```
