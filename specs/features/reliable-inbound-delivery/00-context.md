# 00 — Context & Problem Framing

- **Feature**: `reliable-inbound-delivery`
- **Repository**: `JustinIanAI/agent-lark-ui`
- **Base commit**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`origin/main`, `v0.9.0`)
- **Spec branch**: `feat/v091-reliable-inbound-spec`
- **Phase**: Phase 0 — Spec Anchor (DRAFT; Gate 1 human approval pending)
- **Date**: 2026-12-20
- **Revision**: Round 1 review closure (Codex REQUEST_CHANGES — 2 P0 + 5 P1 +
  4 P2, all closed inside the capsule; see `05-evidence.md` §0)
- **Direction**: Direction D — reliable inbound delivery (`v0.9.1`): a
  zero-dependency durable local inbound inbox (`src/inbound-inbox.mjs`) with
  coalesced batching, single-flight per-chat dispatch, end-to-end ACK, watermark
  reconciliation sweeps, and PR #24's non-blocking P2 cleanup in
  `src/ui-composer.mjs` — all strictly opt-in and 100% backward compatible when
  unconfigured, on top of the shipped `v0.9.0` bridge, config, reply, webhook
  adapter and composer stack.

> **Phase 0 boundary.** This capsule is specification only. It ships zero
> production code changes, does not bump the package version (`package.json`
> and `MCP_SERVER_VERSION` stay `0.9.0`), does not register or mutate LoopX
> goals, does not touch the live registry file, and does not self-approve Gate 1
> or Gate 2. Exactly six files under
> `specs/features/reliable-inbound-delivery/` are added.

## 1. Why this feature exists

`agent-lark-ui` `v0.9.0` already ships a hardened inbound path:

- the fail-closed inbound handler (`src/bridge.mjs` `createIncomingHandler`) —
  non-user senders ignored, empty `ALLOWED_USER_IDS` rejects every message,
  sender/chat allowlists, group-mention requirement, `event_id` + `message_id`
  dedupe (`dedupeKeysForEvent`), merge_forward expansion behind every gate,
  best-effort image download, best-effort ack reaction, then one synchronous
  `forwardWebhook` call with bounded retries and a stable
  `Idempotency-Key`;
- the clean generic inbound payload (`buildIncomingMessagePayload` in
  `src/adapters/webhook.mjs`) plus the optional `orca-inbound` pick-field
  adapter (`src/adapters/orca-inbound.mjs`);
- the proven zero-dependency atomic store discipline the repo already trusts:
  `HitlRequestStore` (`src/hitl-store.mjs`, v0.6.1) publishes immutable
  revisions with `openSync(temp, 'wx', 0o600)` + `linkSync` CAS under a
  `0700` directory; `createOutboxStore` (`src/outbox-store.mjs`) and
  `createFeedDedup` (`src/feed-dedup.mjs`, v0.8.0) reuse the same
  temp + fsync + hard-link CAS shape with mandatory post-publish re-reads;
- secret scrubbing (`scrubConfiguredSecrets` in `src/hitl-store.mjs`) that
  keeps `webhookUrl` / `appSecret` / `appId` out of every persisted string;
- the deterministic UI Composer (`src/ui-composer.mjs`) with the
  `ComposerAdapter` seam and the schema-limit cap
  (`capBlocksAtSchemaLimit`).

What is missing is **durability and delivery semantics on the INBOUND leg** —
the half of the pipeline that, today, is a fire-and-forget HTTP call inside
one event handler:

1. **A crash between Feishu delivery and webhook delivery loses the message
   forever.** `createIncomingHandler` awaits `forwardWebhook` synchronously
   inside the WS event handler; there is no local record of the inbound event
   before the forward is attempted. If the process dies mid-forward — or the
   webhook receiver is down — the message is gone: Feishu does not redeliver
   `im.message.receive_v1` (unlike card callbacks, inbound pushes are
   best-effort), and the in-memory `DedupeCache` dies with the process. There
   is no `received` → `dispatched` → `acked` record anywhere on disk (verified:
   zero `inbox` / `received` / `dispatched` / `acked` state handling in
   `src/`, `bin/`, or `test/`).
2. **Fast bursts are forwarded as N separate webhook calls.** A user pasting
   ten messages, or a chat receiving a burst, produces ten sequential
   `forwardWebhook` round trips from one handler invocation; each carries its
   own `Idempotency-Key`. Receivers that rate-limit per-call see ten calls
   instead of one batched payload, and there is no `messages: [...]` batch
   shape on the wire at all (verified: `buildIncomingMessagePayload` emits
   exactly one message's fields — `sender_open_id`, `chat_id`, `message_id`,
   `root_id`, `message_type`, `text`, `received_at` — with no array).
3. **HTTP 200 from the webhook is treated as delivery success, but it is
   only receiver-receipt.** The agent downstream of the webhook may never act
   on the message (crash, queue loss, receiver bug). Today nothing distinguishes
   "the receiver got the POST" from "the agent actually processed it" — the
   inbound leg has no end-to-end ACK concept, so an agent that silently drops
   an inbound message is indistinguishable from one that processed it.
4. **WebSocket-missed messages are unrecoverable.** `im.message.receive_v1`
   pushes are best-effort: a WS reconnect gap can drop messages with no
   local trace and no reconciliation path. `im.message.list` is never called
   on the inbound path today (verified: the only `im.message.*` calls in
   `src/bridge.mjs` are `im.message.get` for merge_forward expansion and
   `im.message.patch` for card updates).
5. **PR #24 shipped one non-blocking P2 defect** in
   `src/ui-composer.mjs:631-657` `capBlocksAtSchemaLimit`: its doc comment
   claims non-markdown control blocks are "appended verbatim after the merged
   markdown tail", but the implementation only re-appends the `actions` block
   — `image` / `table` / `metric_row` / `review_bug_matrix` /
   `checklist` / `diff_summary` blocks inside the overflow tail are dropped
   silently (their `markdown` is `''`, so they contribute nothing to the
   merged tail and are never re-emitted).

### 1.1 The five gaps (grounded in the current tree)

1. **No durable inbound inbox** — `src/inbound-inbox.mjs` does not exist; the
   only durable stores on disk are the HITL request store, the outbox, and
   the feed-dedup guard (all outbound-side).
2. **No batching / single-flight** — no coalescing window, no per-chat
   dispatch serialization, no batch payload shape; `forwardWebhook` is called
   once per message, synchronously, from inside the event handler.
3. **No E2E ACK** — no `ackInboundMessages` API, no `acked` state, no
   unacked-batch retry; `agent-lark-reply.mjs` acks nothing inbound.
4. **No reconciliation sweep** — no watermark, no `im.message.list` read on
   startup/reconnect/interval; WS gaps are silent.
5. **One composer overflow defect** — `capBlocksAtSchemaLimit` drops
   non-markdown blocks past the 64-block cap instead of preserving them.

## 2. What v0.9.1 delivers

One implementation slice (Slice 1), TDD, gated by this contract:

1. **Zero-Dependency Durable Local Inbound Inbox
   (`src/inbound-inbox.mjs`)** — no SQLite, no native dependencies, no new
   npm package. It reuses the repo's proven atomic per-file discipline — the
   exact primitive `src/outbox-store.mjs:388-433` proves: immutable hash-named
   revision files (`i-<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`)
   plus per-chat sweep cursors (`watermarks/<sha256_hex(chat_id)>.json`),
   directory `0700` / files `0600`, temp + fsync + `linkSync` CAS (`rename`
   is an unconditional replace, NOT CAS — two concurrent writers would
   silently clobber each other) with mandatory post-link re-reads. State
   machine `received` → `in_flight` → `dispatched` → `acked` (plus
   `dead_letter` after the retry bound); idempotent `enqueue` keyed by
   `message_id`; persist-first RAW event + background enrichment; bounded
   retention GC of old `acked` files; whole-envelope secret scrubbing at the
   write path (webhook URL + app credentials never land in an inbox file).
2. **Coalesced Batching + Single-Flight Dispatch + End-to-End ACK**
   (`src/bridge.mjs`, `src/config.mjs`, `src/reply.mjs`,
   `bin/agent-lark-reply.mjs`, `src/index.mjs`) — **100% backward compatible
   when unconfigured**: with `AGENT_LARK_INBOUND_INBOX_DIR` unset, the existing
   direct-forward behavior is byte-for-byte preserved so all existing 1 207
   tests remain green without breaking callers. When the durable inbox is
   configured:
   - the Feishu WS handler persists the inbound event atomically to disk and
     returns immediately — a fast ACK to Feishu WS well under 50 ms;
   - a short coalescing window (`AGENT_LARK_INBOUND_COALESCE_MS`, default
     `1500` ms when the inbox is enabled; `0` disables coalescing) merges
     rapid bursts in the same chat into a single batch webhook payload
     (`messages: [...]` alongside the backward-compatible top-level
     summary/first-message fields);
   - single-flight per-chat dispatch: one in-flight batch per `chat_id`, and
     the dispatcher NEVER marks `acked` on bare HTTP 200 — it awaits the
     explicit E2E ACK (`ackInboundMessages` library API;
     `agent-lark-reply.mjs` auto-acks when `--message-id` succeeds and the
     inbox is configured, plus a standalone `--ack-message-id` flag); unacked
     batches are retried after `AGENT_LARK_INBOUND_ACK_TIMEOUT_MS` (default
     `60000` ms) with capped backoff up to `AGENT_LARK_INBOUND_MAX_RETRIES`.
   - **Watermark Reconciliation Sweep**: optional
     `AGENT_LARK_INBOUND_SWEEP_MS` (default `60000` ms when the inbox is
     enabled and the sweep is enabled; `0` disables) calling read-only
     `im.message.list` on startup / reconnect / interval with per-chat
     cursors (`watermarks/<sha256_hex(chat_id)>.json`) and a bounded first
     sweep bootstrap window to recover any WS-missed messages newer than
     the cursor — strictly routed through ALL existing inbound security
     gates (`allowedChatIds`, `allowedOpenIds`, bot self-filter, real
     `mentions` evidence for the group-mention gate, `message_id` dedup).
3. **PR #24 Non-Blocking P2 Cleanup (`src/ui-composer.mjs`)** —
   `capBlocksAtSchemaLimit` preserves non-markdown `image` / `table` /
   `metric_row` / `review_bug_matrix` / `checklist` / `diff_summary` blocks
   cleanly when a tiny profile (`>64`-block) overflow occurs (matching its
   comment), keeps `validateBlocks === true`, and keeps `actions` preserved.

## 3. Constraints carried from v0.9.0 (locked, non-negotiable)

- **Backward compatibility is the headline invariant.** With
  `AGENT_LARK_INBOUND_INBOX_DIR` unset, the shipped behavior is byte-for-byte
  unchanged: same handler order, same payload shape, same webhook call
  pattern, same 1 207-test green floor. Every new surface is opt-in and
  additive.
- **Zero new runtime dependency.** The inbox is pure `node:fs` /
  `node:path` / `node:crypto` — the same surface `hitl-store.mjs`,
  `outbox-store.mjs` and `feed-dedup.mjs` already use. No SQLite, no native
  module, no package.json change.
- **Security posture is inherited unchanged.** The inbox never bypasses a
  gate: sweep-recovered and WS-delivered messages pass the identical
  sender-allowlist → chat-allowlist → group-mention → dedup sequence (one
  shared gate function, two entry points — including the `sender_type ===
  'user'` bot self-filter and the fail-closed group-mention drop for
  sweep-recovered list items) before anything is persisted or forwarded.
  Persisted errors are scrubbed with the configured service secrets.
- **Secrets never reach disk.** `webhookUrl`, `appSecret`, `appId` (and any
  configured secret list) are scrubbed from EVERY string field of every inbox
  envelope — the scrubber is required at inbox construction and applied to
  the whole serialized record before write, the same
  `scrubConfiguredSecrets` discipline the outbox and audit log use.
- **Determinism where it matters.** The coalescing window, batch formation,
  backoff schedule and sweep pagination are functions of injected clocks and
  config — no wall-clock reads inside pure helpers; tests inject `now` and
  `sleep`.
- **No version bump inside the slice.** `package.json` stays `0.9.0`;
  `MCP_SERVER_VERSION` stays `0.9.0` until the separate release-prep commit.

## 4. Out of scope

- Any durable-store engine beyond the local file inbox (no SQLite, no
  Redis, no native module) — the inbox is the whole store.
- Outbound-side semantics: outbox compensation, audit log, feed-dedup guard,
  HITL store lifecycle, card rendering and the `ComposerAdapter` seam are
  consumers here, not subjects, of this feature.
- Multi-process inbox clustering / network replication — the inbox is
  single-host; cross-process safety comes from the same immutable-revision +
  `linkSync` version-CAS discipline the HITL store and outbox store already
  use.
- Gateway-level delivery retries, Feishu-side redelivery configuration, and
  any change to the webhook receiver contract beyond the additive
  `messages: [...]` batch shape.
- Gate 1 / Gate 2 self-approval, LoopX registry mutation, merge, or release
  in Phase 0.
