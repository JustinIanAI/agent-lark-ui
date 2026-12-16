# Changelog

All notable changes to `agent-lark-ui` are documented here. Each release
leads with **Why** the change exists and **What** changed for users.

## v0.5.1 — 2026-12-16

### Card 2.0 `inForm` buttons now send their callback payload

**Why.** On Feishu Card 2.0 (`schema: "2.0"`), buttons rendered inside a
`form` (for example an `approval` card with `allow_input: true`, or a
`single_choice` card with more than 4 options and a `submit_choice` button)
only set the legacy `button.value` field. Clicking them sent an empty
`action.value: {}` (`protocol: null`), so approvals and dropdown selections
could not be resolved.

**What.** Every interactive button rendered by `src/hitl-card.mjs` — inside
or outside a form, across `approval`, `single_choice` option buttons,
`single_choice` `submit_choice`, and `action_trigger` — now carries
`behaviors: [{ type: "callback", value }]` alongside `value`. Form buttons
keep `name` and `form_action_type: "submit"` for backward compatibility.
`docs/protocol.md` and `docs/card-previews.md` were updated to match.

### Bounded exponential-backoff retry for transient webhook failures

**Why.** Forwarding inbound messages to `AGENT_WEBHOOK_URL` failed and dropped
the message immediately on a transient network blip (`fetch failed`,
`ECONNRESET`, `ETIMEDOUT`, ...) or an upstream `5xx` / `429` response.

**What.** `forwardWebhook()` now retries transient failures up to
`WEBHOOK_MAX_RETRIES` times (default `2`, i.e. 3 total attempts; `0` disables
retries; accepted digits `0..5` with strict no-whitespace validation at config
load). Backoff is bounded exponential (`500ms * 2^attempt`, capped at `8s`).
Network/transport errors, HTTP `429`, and HTTP `5xx` are retried; other `4xx`
responses (`400`, `401`, `403`, `404`, ...) fail immediately without retry.
Delivery is at-least-once: every attempt for the same logical event carries a
stable `Idempotency-Key` header (inbound messages from `message_id`/`event_id`;
HITL card decisions use the strict logical identity `hitl:<request_id>`, never
`event_id`, so a retry click after rollback reuses the same key), so receivers
should deduplicate on that key. Inbound dedupe keys are released after final
forward failure so a later legitimate Feishu redelivery can recover the
message. Retry logs and errors never expose the `appSecret`, full webhook URL,
URL userinfo, short/percent-encoded query tokens, equivalent encoding variants
(any mixed percent hex case at arbitrary escape count, matched linearly;
`encodeURIComponent(decoded)`; `+`/`%20` interchange) or
secrets crossing the 300-char error-snippet boundary (the full body is scrubbed
before truncation); raw fetch errors are never attached as `WebhookError.cause`.
`forwardWebhook` accepts injectable `sleep` / `retryDelayMs` / `maxRetries` for
deterministic tests.

### Tests

- Added card-rendering tests asserting every button across all card kinds
  carries `behaviors: [{ type: "callback", value }]`.
- Added webhook retry tests for network errors, `503`, `429`, non-retryable
  `4xx`, exhausted retries, `maxRetries=0`, exponential backoff, invalid
  values, and secret-free retry logs.
- Added `WEBHOOK_MAX_RETRIES` config defaults and fail-closed validation tests.
