# 05 — Quality & Verification Evidence

- **Feature**: `reliable-inbound-delivery`
- **Status**: Phase 0 spec-anchor evidence. No implementation exists yet, so
  all runtime evidence is the Phase 0 baseline verification of the six-file
  capsule against the shipped `v0.9.0` tree (base
  `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc`).
- **Branch**: `feat/v091-reliable-inbound-spec`
- **Base**: `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` (`origin/main`,
  `v0.9.0`)
- **Date**: 2026-12-20
- **Revision**: Round 5 review closure (Codex REQUEST_CHANGES — 0 P0 + 2 P1 +
  0 P2, all closed inside the capsule; see §0)
- **04-contract.md raw SHA-256**: recorded in §6 after the final write

This file records only commands actually executed and their observed output.
No Gate 1 or Gate 2 approval is claimed here.

## 0. Round 5 review closure (Codex REQUEST_CHANGES — 0 P0 + 2 P1 + 0 P2)

The Round 5 verdict was REQUEST_CHANGES at HEAD
`283db3f330124b1637c1a283376a411fa4b2f036`. All mechanical Phase 0 gates were
confirmed pass. Every Round 5 finding was verified against the capsule, then
closed by editing the six capsule files only (zero `src/` / `bin/` / `test/` /
`package.json` edits):

| ID | Finding (as raised) | Verification | Closure |
|---|---|---|---|
| P1-1 | Stale unconditional clauses still required the ORIGINAL `batch_id` / SAME `Idempotency-Key` on every requeue while the new per-payload rule requires a FRESH key for a partially-ACKed subset: `04-contract.md`'s P1-1 retry paragraph and the group-lock bullet, `04-contract.md` REQ-RID-008's claim-group bullet and §8's lease review point, and `03-tasks.md` S1-T1's unacked-retry bullet and S1-T5's retry bullet all said "keep the ORIGINAL batch_id / SAME key" unconditionally — for `[m1, m2]` with only m1 ACKed these sentences and the new rule cannot both hold | Grepped every `batch_id` / `Idempotency-Key` sentence across all six files after the Round 4 edits — confirmed the surviving unconditional clauses in 04-contract (P1-1 retry paragraph, group-lock bullet, REQ-RID-008 claim-group bullet, §8 lease review point) and 03-tasks (S1-T1 unacked-retry bullet, S1-T5 retry bullet) | Every stale clause is now qualified to the per-payload rule: `requeueUnacked` derives the `batch_id` of its EXACT re-queued membership — a FULL-batch retry keeps the SAME key; a PARTIALLY-ACKed batch re-queues only its remaining unacked subset under a FRESH key; REQ-RID-002's P1-1 paragraph, the group-lock bullet, REQ-RID-008's claim-group bullet, §8's lease review point, S1-T1's and S1-T5's bullets all carry the same conditional wording; a final grep across all six files confirms zero unconditional reuse clauses remain |
| P1-2 | `S1-T1`'s enrichment bullet still required `failEnrichment` to go unconditionally `claimed → failed` while the adjacent bullet required the conditional split — the same RED task could not satisfy both, and the unconditional clause would let the dispatcher dispatch a transiently-failed record | Re-read S1-T1's enrichment bullets — confirmed the unconditional `claimed → failed` clause surviving next to the transient/terminal bullet | S1-T1's three-step API bullet now defers to the conditional split (`failEnrichment` transitions conditionally — below the bound re-queues, only at the bound terminal `failed`); the transient/terminal bullet gains the `enrichment_attempts` increment point (at `claimEnrichment`) and the `maxRetries = 0` boundary (the first enrichment failure is terminal immediately, one attempt total, then the record dispatches with the raw text + failure note); a final grep confirms no unconditional `failEnrichment` → `failed` clause remains in any of the six files |

## 0b. Round 4 review closure (Codex REQUEST_CHANGES — 1 P0 + 1 P1 + 1 P2)

The Round 4 verdict was REQUEST_CHANGES at HEAD
`6b364992aedd3dde4def56c905fe29ea0afeac98`. All mechanical Phase 0 gates were
confirmed pass. Every Round 4 finding was verified against the capsule, then
closed by editing the six capsule files only (zero `src/` / `bin/` / `test/` /
`package.json` edits):

| ID | Finding (as raised) | Verification | Closure |
|---|---|---|---|
| P1-1 | `requeueUnacked` preserved a single record's `batch_id`, but the next group could still change the `Idempotency-Key`: a new message arriving between requeue and re-claim could be merged into the re-claim, deriving a new key | Re-read REQ-RID-002/007/008 — confirmed the grouping algorithm was unstated, so a merged re-claim was a legal reading | REQ-RID-002 gains the **group lock**: a requeued batch is a FIXED membership set — `claimBatch` partitions a chat's claimable records by existing non-null `batch_id` and claims each partition as ONE group under that `batch_id` (the SAME derived `Idempotency-Key`); a message arriving after the requeue (no `batch_id`) forms its own NEW batch and NEVER joins a requeued group; REQ-RID-008 adds the batch_id-partitioned claim-group bullet; AC-13, ADR-RID-003/006, 02-design §2.3 and S1-T1/S1-T5 RED tests synced (a red test asserts both keys and both memberships) |
| P1-2 | The enrichment CAS API was declared but the locked envelope could not store it: the envelope still said `enrichment ∈ pending \| done \| failed` with no `claimed`, no lease id/expiry, no attempt count; `02-design.md`'s envelope/API and `01-decisions.md` still listed the three-state shape | Re-read the envelope in 04/02/01 — confirmed the schema mismatch and the divergent field names (`enrichment` vs `enrichment_state`) | REQ-RID-001's locked envelope gains `enrichment_lease_id`, `enrichment_lease_expires_at`, `enrichment_attempts` and the four-state `enrichment ∈ pending \| claimed \| done \| failed` (ONE field name — `enrichment` — everywhere); REQ-RID-006's API description now names the same fields; 02-design §2.1 envelope + API surface and 01-decisions ADR-RID-003/009 synced to the identical schema; S1-T1 RED tests pin the lease fields and the attempt bound |
| P1-3 | The corrected sweep rules were still directly contradicted by binding AC/ADR/task text: AC-17 said "GROUP message recovered from the list carries no `mentions` and is dropped"; ADR-008's decision still said "no persisted cursor is NOT swept" right before the bootstrap sentence; its rejected alternative (e) repeated the ban; S1-T7 still required "no cursor → no sweep" | Grepped every `mentions`/`cursor` sentence across all six files — confirmed the stale sentences in AC-17, ADR-008 (decision + rejection (e)) and S1-T7 | AC-17 now evaluates the group-mention gate on the list item's REAL `mentions` via the same `hasBotMention` check (WITH evidence → enqueued; WITHOUT → dropped fail-closed); ADR-008's decision and rejection (e) rewritten (a chat IN either discovery source gets the bounded first-cursor bootstrap; a chat in NEITHER is never swept); S1-T7's discovery + gate bullets aligned; REQ-RID-010, AC-16 and the evidence tables carry the single consistent rule |
| P2-1 | The two new sweep env keys (`AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS`, `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES`) had no boundary RED tests — S1-T2 asserted only the original keys | Re-read S1-T2 — confirmed the gap | S1-T2's RED list gains both keys' unset/default/`0`/fail-closed boundaries (bootstrap default `86_400_000`, `0` = no look-back; max pages default `20`, `0` = unbounded; non-integer/negative/whitespace-padded → `ConfigError`) plus the all-eight-keys `describeConfig` assertion |
| P2-2 | Round 2 closure metadata was stale: 00/01/02/03/04 still said "Round 1 review closure"; §5's note said "four new source/test files" while 19 entries contain six new files; this file's Round 2 table claimed 01/02 were synced where they were not | Grepped the revision headers and the §5 note — confirmed all three | All five files' revision headers now say Round 3 closure; §5's note says six new files (one source module + five test files); this file's §0 now leads with the Round 3 table and the Round 2 table is demoted to §0b with its claims corrected to what actually happened |
| P0-1 | Per-message partial ACK conflicted with the batch-level `Idempotency-Key` invariant: the contract allowed `ackInboundMessages` to ACK records one-by-one, so a batch `[m1, m2]` with key `inbound:<B>` could leave m1 acked and m2 unacked; `requeueUnacked` then re-queued only m2 under the ORIGINAL batch B — a changed payload (`[m2]` not `[m1, m2]`) under the same key, which receivers deduplicating by key could reject or mis-apply, stranding m2; re-sending `[m1, m2]` would drag the acked m1 back or dedupe the whole batch again | Re-read REQ-RID-002/008/009 + the migration matrix — confirmed the "batch membership immutable + original key" combination cannot close a partially-acked batch reliably | REQ-RID-002 gains the **per-payload identity rule (P0-1)**: `batch_id` is derived from the EXACT sorted `message_ids` of the dispatched batch, so a key is never reused for a changed payload — a full-batch retry (no partial ACK) re-derives the SAME `message_ids` → SAME `batch_id` / `Idempotency-Key`; after a partial ACK the remaining unacked subset is a strictly smaller payload → FRESH `batch_id` / `Idempotency-Key` for that exact subset; `requeueUnacked` re-queues only the remaining unacked subset and the re-claim re-derives its identity; REQ-RID-008, ADR-RID-003/006, 02-design §2.3 and AC-13 synced; S1-T1/S1-T5 RED tests pin both cases (same key on full-batch retry; fresh key on partial-ACK retry) |
| P1-1 | `failEnrichment` was locked as `claimed → failed` while prose said failed enrichment retries until the bound — the first failure wrote `failed`, the dispatcher dispatched it immediately with a failure note (no retry), or a retry had no legal transition/API | Re-read REQ-RID-006 + the migration matrix + the dispatcher dispatch condition — confirmed the transient/terminal split was missing | REQ-RID-006 + the migration matrix split `failEnrichment` into two transitions: `claimed` → `pending` while `enrichment_attempts < max_retries` (transient — re-queued for retry, `enrichment_attempts` incremented, scrubbed error persisted, re-claimed on the next tick, never dispatched early) and `claimed` → `failed` only when `enrichment_attempts >= max_retries` (terminal — dispatchable with raw text + failure note); ADR-RID-003/009, 02-design §2.1/§2.3, AC-08 and S1-T1 RED tests synced |
| P2-1 | `listByChat` was declared a pure read (REQ-RID-001 purity line, 03-tasks S1-T1 purity test) but was absent from the locked API surface in 04-contract §2 and 02-design §2.1 — an undeclared read the dispatcher would have to use to enumerate pending enrichment and chat records | Read REQ-RID-001's API list + 02-design §2.1 + S1-T1's purity bullet — confirmed the omission | `listByChat(chatId)` added to the locked API surface in REQ-RID-001's API list and 02-design §2.1 (PURE read: the chat's records, newest first, never writes — the dispatcher's enumeration surface for pending enrichment + chat records); ADR-RID-001's returned-handle list synced; S1-T1's purity test now pins the declared API |

## 0c. Round 2 review closure (Codex REQUEST_CHANGES — 0 P0 + 4 P1 + 3 P2)

The Round 2 verdict was REQUEST_CHANGES at HEAD `40d8259da4e42d317bc127d94c6308ae73685c4b`.
The Round 1 P0s and mechanical gates were confirmed closed. Every Round 2
finding was verified against the shipped tree BEFORE rewriting, then closed
by editing the six capsule files only (zero `src/` / `bin/` / `test/` /
`package.json` edits):

| ID | Finding (as raised) | Verification against the tree | Closure |
|---|---|---|---|
| P1-1 | The ACK-timeout retry had no legal transition or API: the locked matrix only allowed `claimBatch: received → in_flight`, so a `dispatched` record could neither be re-claimed nor persist advancing `attempts` — AC-13's auto-retry was unimplementable | Re-read the matrix + API in the Round 1 contract — confirmed the gap | REQ-RID-002 gains the explicit `requeueUnacked` transition (`dispatched` → `received`, re-claims under the SAME derived `batch_id`; `attempts` increments per re-dispatch; `maxRetries = 0` = one attempt total → terminal `dead_letter` on the first failed dispatch; illegal pre-states throw `INBOX_INVALID_TRANSITION`); ADR-RID-003/006, 02-design §2.3, AC-13 and S1-T1/S1-T5 RED tests synced |
| P1-2 | "RAW persist + background enrichment" lacked the raw fields and the CAS update API: the envelope had no `raw_content`/`mentions` (image download needs the raw `image_key`), and no API could select a `pending` enrichment or CAS-update enrichment fields | Re-read REQ-RID-006 + the envelope — confirmed both gaps | REQ-RID-001 envelope gains the immutable `raw_content` snapshot + `mentions` (captured once at enqueue, never rewritten); REQ-RID-006 gains the explicit three-step enrichment CAS API (`claimEnrichment` pending→claimed with its own lease, `completeEnrichment` claimed→done updating text/attachments, `failEnrichment` claimed→failed with scrubbed error; bounded by `max_retries`; dispatcher never dispatches pending/claimed); ADR-RID-009 and AC-08 synced (the 01/02 envelope/API schema alignment to the four-state lease shape completed in Round 3 — see §0 P1-2) |
| P1-3 | The sweep's first-cursor rule was self-contradictory ("no cursor → not swept" AND "cursor created by the first recovered message" — a chat could never get its first cursor), and the "list items carry no `mentions`" claim was factually wrong | Read `node_modules/@larksuiteoapi/node-sdk/types/index.d.ts:264068-264073` — confirmed list items DO carry `mentions?: { key, id, id_type, name }[]` | REQ-RID-010 + ADR-RID-008 + 02-design §2.3 lock a bounded first-cursor bootstrap (a chat with no cursor is swept ONCE with `start_time = now − AGENT_LARK_INBOUND_SWEEP_BOOTSTRAP_MS`, default 24 h, `0` disables) and the normalized sweep record carries the real `mentions` so the group-mention gate runs the SAME `hasBotMention` check the WS path uses (`src/messages.mjs`, called from `src/bridge.mjs:157`) — a recovered GROUP message WITH mention evidence is enqueued, one WITHOUT is dropped fail-closed; AC-16/AC-17 + S1-T7 RED tests synced |
| P1-4 | The composer formula's `otherBlocks` was defined as "the overflow's non-markdown blocks", but the core emits checks-table / `metric_row` / `review_bug_matrix` BEFORE the evidence markdown (`src/ui-composer.mjs:562-588`) — those early blocks would be silently deleted; and `MAX_BLOCKS - 2 - otherBlocks.length` goes negative instead of failing closed when `otherBlocks.length > 62` | Read `src/ui-composer.mjs:562-588` — confirmed the early non-markdown blocks | REQ-RID-011 + ADR-RID-012 + 02-design §2.5 lock `otherBlocks` = EVERY non-markdown block of the input in input order (a block is in exactly one set, so nothing can be mis-classified away), `keep = markdownBlocks.slice(0, Math.max(0, MAX_BLOCKS - 2 - otherBlocks.length))`, and `otherBlocks.length > MAX_BLOCKS - 2` throws `ComposerError` (`CAP_OVERFLOW_NON_MARKDOWN`) — fail-closed, never silently truncating; AC-18 + S1-T8 RED tests synced |
| P2-1 | The ACK envelope had no `dead_letter` bucket and the `ok` rule ("at least one record moved") made a fully-idempotent ACK `ok: false` even though the CLI must exit 0 | Re-read REQ-RID-009 — confirmed both | REQ-RID-009 + ADR-RID-007 + 02-design §2.4 lock the full envelope with `dead_letter` (acking a dead-letter record is a successful no-op; every id lands in exactly one bucket) and `ok` = "no unexpected failure occurred" — a fully-idempotent call is `ok: true`, CLI exit 0; AC-14 + S1-T6 RED tests synced |
| P2-2 | The sweep claimed bounded paging but set no page-count / repeated-token / failure bound — an unbounded `has_more` loop could hang | Re-read REQ-RID-010 — confirmed no bound | REQ-RID-010 + ADR-RID-008 lock `AGENT_LARK_INBOUND_SWEEP_MAX_PAGES` (default 20 pages = 1 000 messages; `0` = unbounded by explicit operator choice), a repeated `page_token` aborts that chat's sweep without advancing its cursor, and a page read failure likewise aborts — every bound fail-closed, never a hang; AC-16 + S1-T7 RED tests synced |
| P2-3 | Residual inconsistencies: 03-tasks mapped S1-T3 only to REQ-RID-005 (AC-08 is REQ-RID-006) and REQ-RID-006 to S1-T4; the doctor row claimed only a branch-protection warning while the exact HEAD also reports missing `typecheck`/`lint`/`build` scripts; `00-context.md` still described a single `watermark.json` | Re-ran `loopx-flow doctor` verbatim — confirmed the extra WARNs; re-read the traceability table — confirmed the mapping error; grepped `00-context.md` — confirmed the stale layout | 03-tasks traceability re-cut (S1-T3 → REQ-RID-005 + REQ-RID-006; S1-T4 → REQ-RID-007); the doctor row now records all observed warnings verbatim; `00-context.md` §2.2 now describes the per-chat cursors + bootstrap window; the two new sweep env keys added to REQ-RID-004's table |

## 0d. Round 1 review closure (Codex REQUEST_CHANGES — 2 P0 + 5 P1 + 4 P2)

The review verdict was REQUEST_CHANGES. Every finding was verified against
the shipped tree BEFORE rewriting, then closed by editing the six capsule
files only (zero `src/` / `bin/` / `test/` / `package.json` edits):

| ID | Finding (as raised) | Verification against the tree | Closure |
|---|---|---|---|
| P0-1 | The contract claimed `renameSync(temp, target)` + re-read is lockless CAS; rename is an UNCONDITIONAL replace — two concurrent writers both rename v2, the later writer silently clobbers the earlier one, and both re-reads agree on v2 | `src/outbox-store.mjs:388-433` (`publish`) and `src/hitl-store.mjs:796-830` (`#publishRevision`) use `openSync(temp, 'wx', 0o600)` + fsync + **`linkSync`** with EEXIST conflict + mandatory post-link re-scan — `linkSync` is the kernel-atomic claim primitive the repo actually trusts; the draft's rejected-alternative (d) inverted the truth | ADR-RID-002 rewritten: immutable hash-named revision files (`i-<sha256_hex(canonicalJSON([message_id]))>.r<NNNNNN>.json`) published with `linkSync` CAS; `renameSync` appears nowhere in the inbox; REQ-RID-001 / AC-02 / S1-T1 pin a two-real-concurrent-writers RED test (two real handles on one dir, interleaved — not a sequentially constructed "external v2") |
| P0-2 | `formatOrcaInboundPayload` (`src/adapters/orca-inbound.mjs:34-49`) rebuilds the payload field-by-field and silently drops `messages[]`; the contract's §5 omitted the adapter file entirely | Read `src/adapters/orca-inbound.mjs:33-50` — confirmed: the `im.message.receive_v1` branch copies `chat_id`/`chat_type`/`message_id`/`root_id`/`parent_id`/`sender_open_id`/`message_type`/`text`/`received_at` and never touches `messages`; `src/adapters/webhook.mjs`'s `generic` adapter is an identity formatter (`format: (payload) => payload`, `:100-104`) and needs no edit | `src/adapters/orca-inbound.mjs` + `test/orca-inbound-batch.test.mjs` added to §5 (19 entries); REQ-RID-007 pins the exact orca-inbound serialization (every existing pick field copied from the first message + `attachments` when present + `messages` verbatim; non-batched output unchanged); AC-11 / S1-T4 carry the RED test |
| P1-1 | Retry/state transitions contradicted each other: ADR-RID-006 said records are marked `dispatched` only AFTER the webhook POST returns 2xx, but 02-design ordered `markDispatched` BEFORE `forwardWebhook`; no lease/in-flight state existed | Read `src/bridge.mjs` handler + dispatcher wiring — confirmed the ordering defect and the missing recovery states | ADR-RID-003/006 + 02-design §2.1/§2.3 locked an explicit lease machine: `claimBatch` (`received` → `in_flight` + persisted lease) → POST → `markDispatched` ONLY on 2xx; non-2xx `releaseClaim`; crash/lease-expiry `reclaimExpiredLease`; full migration matrix in REQ-RID-002; AC-03/AC-12/AC-13 + S1-T5 pin every row and the crash window |
| P1-2 | Enrichment (merge_forward expansion, image download) conflicts with persist-first `<50ms`: the draft persisted then dispatched without any enrichment stage or `attachments`/expansion fields on the record | Read `src/bridge.mjs:173-253` — merge_forward expansion is a network call; the draft's persist-first claim could not hold for it | ADR-RID-009 + 02-design §2.1/§2.3 define persist-first of the RAW event (`enrichment: 'pending'`, no network in the handler) → background retryable enrichment (`done` + `attachments`, or `failed` + scrubbed error, still dispatchable); record envelope gains `enrichment`/`attachments`/`enriched_at`/`enrichment_error`; AC-08 + S1-T3 pin it |
| P1-3 | The sweep used a single shared watermark (a fast chat's cursor would skip a slow chat's window), had no chat discovery for an empty `ALLOWED_CHAT_IDS`, no list-item normalization, and omitted the `sender_type === 'user'` bot self-filter from its gate list | Read `src/bridge.mjs` gates + SDK `im.message.list` item shape — confirmed the gates read WS-event fields (`sender.id_open_id`, `mentions`) that list items do not carry | ADR-RID-008 + REQ-RID-010 lock per-chat cursors (`watermarks/<sha256_hex(chat_id)>.json`), chat discovery = allowlist ∪ persisted inbox chat_ids with the bounded first-cursor bootstrap (a chat IN either source is swept once; a chat in NEITHER is never swept), list-item normalization to the WS shape, and the IDENTICAL shared gate sequence including `sender.sender_type === 'user'` and the group-mention gate on the list item's real `mentions` evidence; AC-16/AC-17 + S1-T7 pin every gate with no-watermark-bypass tests |
| P1-4 | The composer budget `MAX_BLOCKS - 1 - n` produces 65 blocks whenever the overflow contains markdown; ADR-RID-010's block order also contradicted 02-design | Arithmetic: `(64 - 1 - n) + 1 + n + 1 = 65` — over the schema limit | ADR-RID-012 + 02-design §2.5 + REQ-RID-011 lock `keep = markdownBlocks.slice(0, MAX_BLOCKS - 2 - otherBlocks.length)` (slots reserved for BOTH the merged collapsible AND `actions`) and one fixed order (kept markdown → verbatim non-markdown → merged collapsible → `actions` last); AC-18/AC-19 + S1-T8 pin the ≤64 proof |
| P1-5 | The secret-at-rest invariant was over-broad: the draft scrubbed only error strings, so an inbound `text` carrying the webhook URL or an app secret would persist it | Read `scrubConfiguredSecrets` usage in the outbox store (`src/bridge.mjs:370-372`) — the triple is available at inbox construction | ADR-RID-010 + REQ-RID-003 lock a REQUIRED scrubber (`INBOX_SCRUBBER_REQUIRED` if absent) applied to the ENTIRE serialized envelope before write — every string field scrubbed; AC-05 + S1-T1 assert the file on disk |
| P2-1 | `safe_msg_id` sanitization is non-injective and could reach reserved names | Read the draft's substitution rule — distinct ids could collide; reserved names were only "unreachable in practice" | REQ-RID-001 / AC-02 / S1-T1: hash-named files (`sha256_hex(canonicalJSON([message_id]))`) + strict `message_id` shape validation (`INBOX_INVALID_MESSAGE_ID` pre-hash) — collision and reserved-name reachability are structurally impossible |
| P2-2 | ADR-RID-005 said the coalesce default is `0` when the inbox is disabled, contradicting 02/04 (`null`) | Read the draft ADR — confirmed the contradiction | ADR-RID-005 + REQ-RID-004 lock per-key exact semantics: unset = `null` (all eight keys when the inbox is off); `0` (only reachable when enabled) disables exactly its own mechanism; AC-06 + S1-T2 pin both rows with boundary tests |
| P2-3 | The ACK envelope was incomplete: prose promised "already-acked / received / unknown are reported" but the example shape only had `{ ok, acked, unknown }` | Read the draft REQ-RID-009 — confirmed the divergence risk | ADR-RID-007 + REQ-RID-009 lock the FULL envelope `{ ok, acked, already_acked, received, unknown, errors }` with partial-success semantics (per-record CAS, failures in `errors`, record untouched) and CLI conflict rules (`--ack-message-id` mutually exclusive with `--message-id`/`--chat-id`/`--text`/`--text-file`/`--dry-run`, exit 2 `USAGE` before any Feishu call); AC-14 + S1-T6 pin it |
| P2-4 | The verifier returned 18 scope entries including the phantom `"**Slice 1**:"` (the `- **Slice 1**:` list header sat inside the parsed list); 03-tasks mapped S1-T4 (batching) to REQ-RID-006 (batching is REQ-RID-007); `test/bridge-inbox.test.mjs` was in §5 but no task created it; the leak-scan count in this file was stale | Re-ran the verifier on the draft — confirmed 18 entries; re-read the traceability table — confirmed the off-by-one; confirmed no task created the sweep test file | §5 restructured: the list-header prose moved into a blockquote note above the list (the verifier skips `>` lines, so prose is never parsed as a scope entry) and the orca-inbound entries added → the true count is **19**; 03-tasks traceability re-cut to the new REQ/AC IDs (S1-T4 → REQ-RID-006/007); S1-T7 now creates `test/bridge-inbox.test.mjs`; leak-scan count synced to the observed `208 tracked`; counts synced across 03/04/05 and the PR body |

## 1. Base verification (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Base commit | `git fetch origin` + `git rev-parse origin/main` | `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc` — matches the required v0.9.0 head; branch `feat/v091-reliable-inbound-spec` created from it |
| Registry before | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` (recorded before any capsule work; re-verified unchanged in §8) |
| Starting tree | `git status --porcelain` | clean at `4f8a74b` on `JustinIanAI/ribboneel` |
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 1207`, `pass 1207`, `fail 0` — see §8 |
| Inbox absence | grep over `src/`, `bin/`, `test/` | zero `inbound-inbox`, `enqueue`, `ackInboundMessages`, `watermark`, `INBOX_*` references — the whole v0.9.1 inbox surface is genuinely absent at base |
| Sweep absence | grep over `src/` | the only `im.message.*` calls in `src/bridge.mjs` are `im.message.get` (merge_forward) and `im.message.patch` (card updates) — no `im.message.list` anywhere |
| Composer defect | `src/ui-composer.mjs:631-657` | `capBlocksAtSchemaLimit` re-appends ONLY the `actions` block; its comment claims non-markdown control blocks are appended verbatim — `image`/`table`/`metric_row`/`review_bug_matrix`/`checklist`/`diff_summary` in the overflow are dropped (their `markdown` is `''`, so they contribute nothing to the merged tail) — the P2 is real |
| CAS primitive | `src/outbox-store.mjs:388-433`, `src/hitl-store.mjs:796-830` | the repo's real atomic primitive is `openSync(temp, 'wx', 0o600)` + fsync + **`linkSync`** with EEXIST conflict + mandatory post-link re-scan — the primitive P0-1's rewrite adopts (this read is what inverted the draft's rejected-alternative (d)) |
| Adapter drop | `src/adapters/orca-inbound.mjs:33-50` | `formatOrcaInboundPayload` rebuilds the `im.message.receive_v1` payload field-by-field and never copies `messages` — the P0-2 drop (this read is what added the adapter to §5) |

## 2. Grounding reads (executed before writing the capsule)

| What | Command surface | Finding |
|---|---|---|
| Bridge handler | `src/bridge.mjs` (full read) | `createIncomingHandler` runs the fail-closed gates then merge_forward → media → ack reaction → `buildIncomingMessagePayload` → one synchronous `forwardWebhook` — no persistence, no batching, no ACK concept |
| Inbound payload | `src/adapters/webhook.mjs:72-95` | `buildIncomingMessagePayload` emits exactly one message's fields — no `messages[]` array exists |
| Adapters | `src/adapters/webhook.mjs:97-106`, `src/adapters/orca-inbound.mjs` | `generic` is an identity formatter (no edit needed); `orca-inbound` rebuilds pick fields field-by-field (the P0-2 drop) |
| Atomic store discipline | `src/hitl-store.mjs:730-800`, `src/outbox-store.mjs:388-433`, `src/feed-dedup.mjs:360-440` | `mkdirSync(dir, { recursive: true, mode: 0o700 })` + `openSync(temp, 'wx', 0o600)` + write + `linkSync` + mandatory post-publish re-read; `ORPHAN_TMP_MAX_AGE_MS = 600_000` orphan-temp reclamation |
| Secret scrubbing | `src/hitl-store.mjs:135-146` | `scrubConfiguredSecrets(value, secrets)` = `replaceConfiguredSecrets(value, secrets, REDACTED)`; the outbox store scrubs `[webhookUrl, appSecret, appId]` — the exact triple the inbox reuses |
| Config | `src/config.mjs` (full read) | `parsePositiveInt` rejects non-integers/negatives; the inbox keys need their own `0`-legal parsing; `describeConfig` is the no-secret summary surface |
| Reply CLI | `src/reply.mjs` (full read) | `parseReplyArgs` VALUE/BOOLEAN flag sets; `assertTargetShape('message', id)` validates the `om_` prefix; `main` loads config, sends, then the reaction lifecycle — the natural place for the auto-ack branch and the `--ack-message-id` flag |
| Reply bin shim | `bin/agent-lark-reply.mjs` | 8 lines: `import { main } from '../src/reply.mjs'; process.exitCode = await main(...)` — no edit needed |
| Composer cap | `src/ui-composer.mjs:612-657` | see §1 — the P2 defect and its locked fix shape |
| Composer tests | `test/ui-composer.test.mjs:373-519` | the tiny-profile probes assert `blocks.length <= 64`, `actions` present, `validateBlocks` true — the regression floor |
| Bridge tests | `test/bridge.test.mjs` (full read) | `makeConfig` / `makeEvent` / `makeFetch` harnesses; `startBridge` tested with FakeClient/FakeEventDispatcher/FakeWSClient — the harness for the inbox + sweep appended cases |
| Config tests | `test/config.test.mjs` (full read) | `tempDir(t)` + `writeEnv(dir, contents)` helpers; per-key default + fail-closed tests — the pattern the eight new keys follow |
| Reply tests | `test/reply.test.mjs` (full read) | `mockClient` / `capture` harnesses; `parseReplyArgs` rejection table — `--ack-message-id` joins it |
| SDK surface | `node_modules/@larksuiteoapi/node-sdk/types/index.d.ts` | `im.message.list({ params: { container_id_type, container_id, start_time, sort_type, page_size, page_token } })` → `{ data: { has_more, page_token, items: [{ message_id, create_time, chat_id, sender: { id, sender_type }, ... }] } }` — the read-only sweep cursor shape (and why list items need normalization + the `sender_type` gate) |
| Inbound text | `src/messages.mjs:129-190` | `extractMessageText(message)` → `{ messageType, text, supported, images }` — the same extraction both the WS path and the sweep path use |
| Archive capsule | `specs/archive/compositional-ui-runtime/00..05.md` | exact capsule structure, contract-spec verifier format, precision level matched |
| Verifier | `/tmp/loopx-flow-v124/lib/contract-spec.js` | `verify --contract <path> --json` returns `{ok, goal_id, story_ids, zero_story, allowed_write_scopes, allowed_write_scopes_declared, errors}` |

## 3. Phase 0 baseline (executed on the clean base commit)

Environment: macOS (darwin 24.3.0), Node.js `v26.3.0`, npm `11.16.0`,
worktree at `4f8a74bf39a3f0a5b0ebd9f9fcb0002c4b7755fc`.

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Starting tree | `git status --porcelain` | clean; branch `feat/v091-reliable-inbound-spec` created from `4f8a74b` | PASS |
| Registry integrity | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS (matches the locked hash) |
| Baseline tests (UTC) | `TZ=UTC npm test` | `tests 1207`, `pass 1207`, `fail 0` | PASS (baseline floor for Slice 1) |

## 4. REQ/AC existence check (re-run after the review closure)

Every REQ-RID-001..REQ-RID-014 and AC-01..AC-23 named in the
03-tasks.md traceability table was checked to exist as a real heading/row in
`04-contract.md`:

- REQ headings present: REQ-RID-001..REQ-RID-014 (14 headings, no gaps);
- AC rows present: AC-01..AC-23 (23 rows, no gaps);
- zero references to REQ-RID-015+ or AC-24+ anywhere in the capsule.

## 5. Write-scope integrity (§5 of the contract, all real paths)

Slice 1 (19 entries): `src/inbound-inbox.mjs` (new), `src/config.mjs`,
`src/bridge.mjs`, `src/reply.mjs`, `src/index.mjs`, `src/ui-composer.mjs`,
`src/adapters/orca-inbound.mjs` (edited — P0-2), `test/inbound-inbox.test.mjs`
(new), `test/bridge-inbox.test.mjs` (new, created by S1-T7), `test/reply-ack.test.mjs`
(new), `test/ui-composer-cap.test.mjs` (new),
`test/orca-inbound-batch.test.mjs` (new, P0-2), `test/bridge.test.mjs`,
`test/config.test.mjs`, `test/reply.test.mjs`, `test/ui-composer.test.mjs`,
`.env.example`, `README.md`, `docs/protocol.md`.

Every pre-existing path was verified to exist on disk before being written
into the contract (`src/adapters/orca-inbound.mjs` read in full — see §1).
The new source/test files are the Slice 1 NEW files — they do not exist yet
at base, which is expected: the contract enumerates what the slice will
CREATE, and the verifier accepts new paths. No wildcards, no brace-expansion
phantom paths. `bin/agent-lark-reply.mjs` needs no edit (thin shim over
`main`); `src/adapters/webhook.mjs` needs no edit (the `generic` adapter is
an identity formatter and carries `messages` through unchanged);
`package.json`, `package-lock.json`, `CHANGELOG.md`, `skills/` are out of
scope.

## 6. Contract hash

```
shasum -a 256 specs/features/reliable-inbound-delivery/04-contract.md
```

Observed (recorded after the final write of the Round 5 review-closure
revision — the last content change to 04-contract.md; the PR body quotes
this hash verbatim):

```
27e04669ee104723cdfa2a616de62314d078f23a768caff85af5334d641d421e
```

## 7. Phase 0 diff discipline (to be re-verified on the committed tree)

- `git diff --name-only origin/main...HEAD` → EXACTLY the six files
  `specs/features/reliable-inbound-delivery/{00-context,01-decisions,02-design,03-tasks,04-contract,05-evidence}.md`.
- No `src/`, `bin/`, `test/`, `package.json`, `package-lock.json`,
  `README.md`, `CHANGELOG.md`, `skills/`, or specs-archive change.
- `MCP_SERVER_VERSION` stays `0.9.0`; `~/.loopx/registry.global.json`
  SHA-256 stays `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932`.

## 8. Final committed-tree verification (executed after the final commit)

All rows below were executed on the final committed tree of
`feat/v091-reliable-inbound-spec` (head SHA recorded in the PR body).

| Check | Command | Observed | Verdict |
|---|---|---|---|
| Diff scope | `git diff --name-only origin/main...HEAD` | exactly the six capsule files | PASS |
| Tests (UTC) | `TZ=UTC npm test` | `tests 1207`, `pass 1207`, `fail 0` | PASS |
| Tests (Shanghai) | `TZ=Asia/Shanghai npm test` | `tests 1207`, `pass 1207`, `fail 0` | PASS |
| Leak scan | `npm run check:leaks` | `check:leaks passed: 208 files scanned, 208 tracked, 0 findings` | PASS |
| Packaging | `npm pack --dry-run --json` | 0 `specs/` entries | PASS |
| Doctor | `loopx-flow doctor` | exit 0; warnings observed verbatim: (1) branch protection not configured on `main` (an environment property of the repo, not a capsule defect) and (2) missing gate scripts `typecheck` / `lint` / `build` (the repo ships no such scripts — the doctor degrades to the light external-repo mode and warns, exit 0 either way) | PASS |
| Pre-review | `loopx-flow pre-review --l0-only --json` | exit 0, `ok: true`, `violations: []` | PASS |
| Registry | `shasum -a 256 ~/.loopx/registry.global.json` | `9311db0795c0811b725fb2b061ebf4e04001186b0b4686c0f28e2e7031639932` | PASS |
| Contract verifier | `contract-spec.js verify --contract …/04-contract.md --json` | `ok:true`, `0 errors`, 19 write-scope entries | PASS |
| Contract hash | `shasum -a 256 …/04-contract.md` | see §6 | PASS |
| Character hygiene | hygiene scan of the six capsule files | zero `U+FFFD`, zero raw NUL/C0/C1 control bytes other than `\n`/`\t` | PASS |

The PR body records the exact `04-contract.md` raw SHA-256 from §6's final
run. Phase 0 claims no Gate 1 / Gate 2 approval and no implementation.
