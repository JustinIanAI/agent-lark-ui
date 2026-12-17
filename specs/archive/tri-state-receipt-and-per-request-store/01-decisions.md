# 01 — Architecture Decisions

- **Status**: DRAFT (Pending Human Approval — Gate 1 not requested in Phase 0)
- **Feature**: `tri-state-receipt-and-per-request-store`
- **Base**: `agent-lark-ui` `v0.6.0` (`ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf`)
- **Revision**: addresses Codex Round 1 findings F1–F10, Round 2 findings R2-F1..R2-F5, and the final 2 Round 3 edges (post-link highest-revision re-scan; duplicate-unbound-`r000001` race + no generation pruning)

All decisions below are proposals for the two implementation slices. IDs are
stable and referenced by `04-contract.md`.

---

## ADR-TRI-001 — Model execution receipt as a top-level status extension plus an immutable `execution` object

- **Status**: PROPOSED
- **Context**: `resolved` currently means “human choice forwarded”. Downstream
  execution happens later and can fail. Consumers need an unambiguous enum and
  a small structured receipt without breaking existing records or cards.
- **Decision**:
  1. Extend `record.status` with two new terminal values: `applied` and
     `failed`. The lifecycle becomes
     `pending → processing → resolved → applied | failed`, alongside existing
     `expired`, `invalidated`, `cancelled`.
  2. `resolved` remains the only status written by the callback handler after
     webhook 2xx. `applied` / `failed` are written only by explicit execution
     reporting (`HitlRequestStore.recordExecution`, CLI `--apply`/`--fail`,
     MCP `mark_decision_applied`/`mark_decision_failed`).
  3. Add a nullable `execution` object to the record:
     ```json
     {
       "outcome": "applied",
       "summary": "Merged PR #42 at abc1234",
       "execution_id": "exec_pr42_abc1234",
       "reported_by": "pr-review-worker",
       "reported_at": "2026-12-17T08:15:00.000Z",
       "card_patched_at": "2026-12-17T08:15:01.000Z",
       "card_patch_error": null
     }
     ```
     Records before receipt reporting (including legacy imports) expose
     `execution: null`; a missing key is normalized to `null` on read.
  4. A helper predicate `isDecisionResolved(record)` is true for `resolved`,
     `applied`, and `failed`; consumers that only need “did the human decide”
     use it instead of `status === 'resolved'`.
  5. Existing `record.resolution` is preserved byte-for-byte across
     `resolved → applied | failed`.
- **Consequences**:
  - Additive change to persisted records; old records without `execution`
    read cleanly.
  - Code checking strict `status === 'resolved'` treats `applied`/`failed` as
    not-resolved; intentional and documented in `docs/protocol.md`.
  - Callback duplicate-click handling, lifecycle lock checks, supersede, and
    query projections treat `applied`/`failed` as resolved terminals.
- **Alternatives rejected**:
  - Keeping `status: 'resolved'` and adding only `execution_status`: hides
    receipt state from status filters and `get_decision_status`.
  - Separate execution event log: extra storage/migration surface for a single
    small receipt.
  - Asking the webhook to synchronously wait for execution: breaks the <50ms
    fast ACK and risks Feishu 200672 callback timeouts.

---

## ADR-TRI-002 — Strict transition graph, idempotency truth table, terminal guard order, and fencing

- **Status**: PROPOSED
- **Context**: A single decision card may be clicked, reported, retried, or
  raced by multiple processes. The receipt must never be overwritten or
  double-applied inconsistently, and guard evaluation order must be uniform
  across every mutation method (Round 1 F6/F8).
- **Decision**:
  1. **Transition table**:
     | From | Trigger | To | Guard / result |
     |---|---|---|---|
     | `resolved` | report `applied` | `applied` | allowed |
     | `resolved` | report `failed` | `failed` | allowed |
     | `applied` | report `applied` | `applied` | idempotent ONLY when `existing.execution_id === incoming.execution_id` (both `null` matches); else `{ok:false, reason:'execution_conflict'}` |
     | `failed` | report `failed` | `failed` | same rule; mismatch → `execution_conflict` |
     | `applied` | report `failed` | `applied` | rejected `{ok:false, reason:'already_applied'}` |
     | `failed` | report `applied` | `failed` | rejected `{ok:false, reason:'already_failed'}` |
     | any non-terminal or non-`resolved` terminal status | report | unchanged | `{ok:false, reason:'not_resolved'}` (`pending`, `processing`, `expired`, `invalidated`, `cancelled`) |
     | unknown id | report | — | `{ok:false, reason:'not_found'}` |
  2. **`execution_id` truth table (F8)**: `execution_id` is an optional
     **receipt deduplication / correlation ID** persisted in
     `execution.execution_id`. It is NOT an execution-authorization or
     fencing token; local filesystem permissions (`0700` dir / `0600` files)
     are the authorization boundary, and webhook delivery is fenced only by
     `processing.lease_id`. Repeat receipt truth table:
     | Current status | Incoming outcome | `existing.execution_id` vs `incoming.execution_id` | Result |
     |---|---|---|---|
     | `applied` | `applied` | equal (including both `null`) | `{ok:true, idempotent:true, already:true}`, zero writes |
     | `applied` | `applied` | not equal (including `null` vs `"exec-1"`) | `{ok:false, reason:'execution_conflict'}`, zero writes |
     | `failed` | `failed` | equal (including both `null`) | `{ok:true, idempotent:true, already:true}`, zero writes |
     | `failed` | `failed` | not equal (including `null` vs `"exec-1"`) | `{ok:false, reason:'execution_conflict'}`, zero writes |
     | `applied` | `failed` | any | `{ok:false, reason:'already_applied'}`, zero writes |
     | `failed` | `applied` | any | `{ok:false, reason:'already_failed'}`, zero writes |
  3. **Unified terminal guard order (F6/R2-F4)**: EVERY mutation method —
     `resolve`, `beginProcessing`, `commitResolved`, `rollbackPending`,
     `markExpired`, `invalidate`, `cancel`, `recordExecution`,
     `recordExecutionPatch`, and each record in `reclaimStaleProcessing` —
     evaluates guards in this fixed order:
     1. existence → `not_found` (an internal `compacted` tombstone read by a
        write path fails closed with `compacted`);
     2. **terminal status guard first**, BEFORE evaluating `expires_at`,
        `processing.lease_id`, revision, or input-specific rules. The default
        is to reject ALL terminal statuses (`resolved`, `applied`, `failed`,
        `expired`, `invalidated`, `cancelled`) with zero writes. There are
        **ONLY THREE explicit exceptions** that can succeed with a change:
        (a) `recordExecution` transitioning `resolved → applied|failed`;
        (b) `recordExecution` idempotent replay when `(status, execution_id)`
        matches (both `null` equal) returning `{ok:true, idempotent:true,
        already:true}` with zero writes; (c) `recordExecutionPatch` updating
        patch metadata (`card_patched_at` / `card_patch_error`) only on
        `applied`/`failed`. Exact expected reason codes per method:
        | Method | `resolved` | `applied` | `failed` | `expired` | `invalidated` | `cancelled` |
        |---|---|---|---|---|---|---|
        | `resolve` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
        | `beginProcessing` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
        | `commitResolved` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
        | `rollbackPending` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `cancelled` |
        | `markExpired` | `already_resolved` | `already_applied` | `already_failed` | `already_expired` | `invalidated` | `cancelled` |
        | `invalidate` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `{ok:true}` existing no-op, zero writes | `cancelled` |
        | `cancel` | `already_resolved` | `already_applied` | `already_failed` | `expired` | `invalidated` | `{ok:true}` existing no-op, zero writes |
        | `recordExecution` | exception (a): transition `applied`/`failed` | exception (b) truth table; else `already_applied`/`execution_conflict` | exception (b) truth table; else `already_failed`/`execution_conflict` | `not_resolved` | `not_resolved` | `not_resolved` |
        | `recordExecutionPatch` | `not_resolved` | exception (c): metadata-only update allowed | exception (c): metadata-only update allowed | `not_resolved` | `not_resolved` | `not_resolved` |
        | `reclaimStaleProcessing` | skip, zero writes | skip, zero writes | skip, zero writes | skip, zero writes | skip, zero writes | skip, zero writes |
        The two existing same-target no-ops (`invalidate` on `invalidated`,
        `cancel` on `cancelled`) are read-only idempotent responses, not
        transitions; no terminal record is ever mutated except exceptions
        (a)–(c). An internal `compacted` tombstone rejects every method with
        `compacted` (zero writes, no resurrection).
     3. for non-terminal `pending`/`processing` only, evaluate method-specific
        rules: `expires_at` (for `resolve`, `beginProcessing`, `markExpired`),
        `processing.lease_id` match (`commitResolved`, `rollbackPending`),
        then status/state guard (`not_processing`, etc.).
     Invariant: a terminal record whose `expires_at` is in the past MUST be
     rejected by its terminal reason, never converted to `expired` and never
     treated as an active/expirable record. A full 9-status × method matrix
     (including `applied` past `expires_at`) is a mandatory test.
  4. **Lease fencing**: `processing.lease_id` is generated on
     `pending/stale-processing → processing`; `commitResolved` /
     `rollbackPending` require the matching lease id against the record's
     current revision. Missing/mismatched lease fails closed with
     `lease_mismatch` and zero writes.
  5. **Single winner under races**: every transition publishes an immutable
     revision file via `fs.linkSync(tmp, r-<hash>.r<k+1>.json)` (ADR-TRI-005/006).
     The kernel guarantees at most one creator for `(request_id, k+1)`; all
     contenders that lose with `EEXIST` re-read the highest valid revision and
     return the state-derived result (`already_processing`,
     `already_resolved`, `already_applied`, `already_failed`,
     `execution_conflict`, `lease_mismatch`, `not_processing`) or fail closed
     with `conflict`; they never overwrite an existing revision.
  6. **`recordExecutionPatch` concurrency**: metadata-only update on terminal
     `applied`/`failed`; if CAS publish loses (`EEXIST`), re-read current
     highest rev; re-apply metadata only if status still matches and persist as
     the next revision (bounded to one fresh attempt), otherwise return the
     current state result / `conflict`. Status/outcome never change.
  7. **No automatic downgrade / no retry-in-place**: Once `applied` or
     `failed`, `invalidate`/`cancel`/`markExpired`/`beginProcessing`/
     `rollbackPending`/`commitResolved` never modify status; they return the
     terminal reason in step 3. Retrying an execution in the real world requires
     a new `DecisionRequest` (new `request_id`).
  8. **Backward-compatible reasons**: existing `not_found`, `not_processing`,
     `already_resolved`, `lease_mismatch`, `expired`, `invalidated`,
     `cancelled` keep their meaning. New reasons: `not_resolved`,
     `already_applied`, `already_failed`, `execution_conflict`,
     `invalid_execution`, `conflict`.
- **Consequences**:
  - Deterministic, auditable receipts; duplicate reports from retried CLI/MCP
    calls are safe; race losers cannot corrupt state or double-patch cards.
  - Callback duplicate clicks on `applied`/`failed` cards return a locked card
    and never re-forward the webhook.
- **Alternatives rejected**:
  - Allow `failed → applied` retry in place: loses failure history and makes
    idempotency ambiguous.
  - Treat `null` vs non-null `execution_id` as idempotent: hides conflicting
    duplicate reporters; rejected in Round 1 F8.
  - Check `expires_at` before terminal status: lets a stale clock expiry rewrite
    or misreport an `applied` receipt; rejected in Round 1 F6.

---

## ADR-TRI-003 — Optional second card patch with scrubbed, single-line summaries

- **Status**: PROPOSED
- **Context**: Operators should see execution outcome on the original card, but
  the card patch is best-effort and must never leak secrets or stack traces.
- **Decision**:
  1. Add two locked, non-interactive Card 2.0 renderers in
     `src/hitl-card.mjs`:
     - `renderAppliedDecisionCard(request, info)` — title prefix
       `[已执行 · <source_bot>] `, green header, body shows `✅ 已执行`, the
       resolved choice label (when present), the scrubbed summary (when
       present), and timestamp.
     - `renderFailedDecisionCard(request, info)` — title prefix
       `[执行失败 · <source_bot>] `, red/orange header, body shows
       `⚠️ 执行失败`, resolved choice label, scrubbed failure summary, and
       timestamp. No stack traces, raw error objects, or interactive controls.
  2. Both renderers reuse existing `escapeMarkdownText`, metadata/detail
     helpers, and `baseCard`; summary is validated/scrubbed before storage and
     escaped again at render time. Renderer defensively truncates to ≤500
     characters and strips CR/LF (should already be none).
  3. **Patch flow**: after a successful state transition (or an idempotent
     retry whose previous patch did not succeed), if `record.message_id` is
     present and a Feishu client is available, call `client.im.message.patch`
     once (best-effort). HTTP/network/API errors become
     `{patched:false, patch_error:<scrubbed single-line>}` and never roll back
     the committed receipt or change the CLI exit code. Patch error text is
     normalized to its first line, scrubbed, then validated (≤500, no control
     chars) before `recordExecutionPatch`.
  4. **Scrubbing boundary and order (F9)**:
     - All free-text fields (`summary`, `reported_by`, `patch_error`) are
       scrubbed **before** length (`≤500` / `≤128`) and control-char validation.
     - **Service layer** (CLI/MCP): scrubs with loaded config/env secrets first
       (`LARK_*`, `FEISHU_*`, `AGENT_WEBHOOK_URL`, `appSecret`, `appId`,
       `webhookUrl`, plus percent-encoded variants) replacing with
       `[REDACTED]`.
     - **Store layer**: applies its built-in token/URL redaction (e.g.
       `Bearer <token>`, `token|secret|password|authorization|api_key` key/value
       assignments, `https?://...` URLs) plus an optional injected `scrubber`
       callback (the service layer's secret scrubber) **before** disk write and
       before length/control-char validation. Validation therefore runs on the
       scrubbed text: `[REDACTED]` expansion can push a value over the limit
       (rejected), while a long secret can shrink under the limit (accepted).
     - Control-char validation then rejects any remaining C0/C1 characters
       (`\u0000-\u001f`, `\u007f-\u009f`), including newlines; raw multi-line
       stack traces cannot be persisted or rendered.
     - Tests must cover direct store calls, CLI, MCP, logs, JSON outputs, and
       card patch payloads: no raw secret/token/URL/stack appears anywhere.
  5. Store patch metadata (`execution.card_patched_at`,
     `execution.card_patch_error`) is persisted via `recordExecutionPatch`
     (metadata-only, terminal `applied`/`failed` only).
  6. `dry_run` (CLI/MCP) previews the exact card JSON and transition result
     without reading credentials, mutating the store, or calling Feishu.
- **Consequences**:
  - Cards stay useful when patch fails; retry can repatch without changing
    state.
  - Scrubbing is defense-in-depth at both layers; no raw error text on disk.
- **Alternatives rejected**:
  - New message instead of patching: spams chat and splits the decision thread.
  - Patch-before-commit: could show `applied` when persistence failed.
  - Scrubbing only in renderer/CLI: persisted state and MCP JSON would still
    leak secrets.
  - Validate length/control chars before scrubbing: rejected in Round 1 F9
    because redaction changes length and may remove/leave newlines.

---

## ADR-TRI-004 — Public CLI and MCP surface for receipts

- **Status**: PROPOSED
- **Context**: Agents and operators need symmetric report/query entry points
  consistent with existing lifecycle tools and zero-credential dry runs.
- **Decision**:
  1. **CLI (`bin/agent-lark-send.mjs` / `src/decision-send.mjs`)** adds value
     flags:
     - `--apply <request_id>` — report successful execution (`applied`).
     - `--fail <request_id>` — report failed execution (`failed`).
     - `--status <request_id>` — read-only status query; pure-read path: never
       loads credentials, never calls Feishu, never creates directories/writes
       files/imports/compacts.
     - `--summary <text>` — optional, only with `--apply` / `--fail`; ≤ 500
       chars after scrubbing, no control characters.
     - `--execution-id <id>` — optional receipt deduplication/correlation ID,
       only with `--apply` / `--fail` (same pattern as `request_id`).
     - `--reported-by <label>` — optional reporter label, only with
       `--apply` / `--fail` (≤ 128 chars after scrubbing, no control chars).
     `--apply`, `--fail`, `--status`, `--invalidate`, `--cancel` are mutually
     exclusive; `--request` is not required for these modes and is rejected
     when combined with them. `--dry-run` previews `--apply`/`--fail` without
     mutation or Feishu; `--status` is inherently read-only.
     Exit codes: `0` success/idempotent/found; `1` lifecycle/conflict/not-found
     /store failure; `2` usage/validation failure. `--json` emits one JSON
     object.
  2. **MCP (`src/mcp-server.mjs`)** registers three new tools in `MCP_TOOLS`
     with `additionalProperties: false` schemas:
     - `mark_decision_applied` — `{ request_id, summary?, execution_id?,
       reported_by?, store_path?, dry_run? }`.
     - `mark_decision_failed` — same shape.
     - `get_decision_status` — `{ request_id, store_path? }`; strict pure-read,
       no credentials, no network, no disk writes.
     Error envelopes follow existing style:
     `{ ok:false, code, tool, request_id, message }` with secrets scrubbed and
     messages reduced to one line. Conflict codes include
     `EXECUTION_CONFLICT` (mapped from `execution_conflict`).
  3. **Read-only projection** (`getDecisionStatus` service + store
     `getStatus`):
     ```json
     {
       "ok": true,
       "found": true,
       "request_id": "req_...",
       "status": "applied",
       "decision_resolved": true,
       "resolution": { "...": "..." },
       "execution": { "...": "..." },
       "message_id": "om_...",
       "chat_id": "oc_...",
       "created_at": "...",
       "expires_at": "...",
       "updated_at": "..."
     }
     ```
     Not-found returns `{ok:false, code:'NOT_FOUND', found:false, ...}` for
     CLI/MCP consistent with lifecycle behavior; store `getStatus` returns
     `{found:false, status:null, ...}`.
  4. **Dry-run matrix**: `--apply`/`--fail` and MCP mark tools support
     `dry_run: true` (credential-free card preview, `dry_run: true` in output);
     `--status`/`get_decision_status` are always credential-free pure reads.
- **Consequences**:
  - `DECISION_SEND_USAGE` and `skills/agent-lark-ui/SKILL.md` must be updated
    in Slice 2; README tool list updated. Existing `mcp-server.test.mjs`
    assertions on tool count/names need additive updates (6 → 9 tools).
- **Alternatives rejected**:
  - Separate new binaries for receipts: fragments CLI discoverability and
    packaging.
  - Generic `update_decision_status` MCP tool: hides the two legal outcomes
    and invites invalid transitions.

---

## ADR-TRI-005 — Immutable monotonic per-request revision files (kernel-atomic CAS)

- **Status**: PROPOSED
- **Context**: The single shared JSON file is the contention point, and
  check-then-rename or separate mutable claim files have TOCTOU races across
  processes (Round 1 F1/F2/F3). Recycling an active revision slot (unlinking
  an old `r(k)` while a lagging writer might still target it) would turn a
  guaranteed `EEXIST` into `ENOENT`/recreation and break CAS (Round 2 R2-F1).
- **Decision**:
  1. **Layout**: For a configured store path `filePath` (e.g.
     `.runtime/hitl-requests.json`), per-request records live in the sibling
     directory `<dirname(filePath)>/<basename(filePath)>.d/`
     (default: `.runtime/hitl-requests.json.d/`). Each state transition writes
     one immutable revision file:
     ```
     r-<sha256_hex(request_id)>.r<6-digit-revision>.json
     ```
     Example: `r-7f...e2.r000001.json`, `r-7f...e2.r000002.json`. The hash is
     64 **lowercase** hex chars of SHA-256 over the UTF-8 `request_id`
     (80-character total filename, immune to macOS APFS / Windows NTFS
     case-folding collisions). Readers verify
     `record.request_id` hashes to the filename prefix and matches the expected
     id.
  2. **Envelope**:
     ```json
     {
       "store_version": 2,
       "revision": 3,
       "write_id": "b3f1c2d4-...",
       "record": { "request_id": "req_...", "status": "processing", "...": "..." }
     }
     ```
     `STORE_VERSION = 2` is locked (F10). `revision` is a monotonic integer
     starting at 1 that MUST equal the filename revision and `write_id` is a
     unique UUID per publish.
  3. **Publish algorithm (the only CAS primitive)**:
     1. Read the highest valid revision `k` for the request (0 if none).
     2. Compute next record and write a unique sibling temp file
        `.tmp-<pid>-<uuid>` (`wx`, mode `0600`) containing
        `{store_version:2, revision:k+1, write_id, record}`; close it.
     3. Publish with `fs.linkSync(temp, r-<hash>.r<k+1 padded to 6>.json)`,
        then best-effort `unlinkSync(temp)`.
     4. The kernel's link atomicity guarantees **EXACTLY ONE** writer succeeds
        for `(request_id, k+1)`; every other contender gets `EEXIST`.
     5. **Post-link highest-revision re-scan (Round 3)**: after ANY mutation
        succeeds at `fs.linkSync(temp, r-<hash>.r<target>.json)` (every write
        method and the compaction tombstone publish), immediately re-scan
        `r-<hash>.r*.json` and verify `<target>` is strictly the highest
        revision (`max_rev === target` and no `compacted` tombstone exists at
        `> target`). If a higher revision `> target` or `compacted` tombstone
        exists (e.g. a lagging writer recreated a lower slot `≤ k` after
        compaction published `r<k+1>` `compacted` and unlinked `r1..rk`), the
        writer MUST NOT report `ok:true`: return `{ok:false,
        reason:'compacted'}` for a tombstone at `> target` or
        `{ok:false, reason:'revision_conflict'}` for a higher active
        revision, leaving the dominating revision/tombstone intact. The
        writer MAY unlink ONLY its own just-linked `r<target>` file after
        verifying `max_rev > target`, or leave it dominated because readers
        strictly pick `max_rev`; never unlink a higher revision/tombstone.
        Generation-file publishes (`s-*.gG.json`) are not re-scanned.
     6. On `EEXIST`, the loser NEVER overwrites and NEVER treats itself as
        winner: it re-reads from the current highest valid revision and returns
        the state-derived conflict/idempotent result (or `conflict`), and must
        not patch a card it did not win.
  4. **No rename overwrite, no separate claim file (F3)**: no `renameSync` onto
     a rev path; there is no `.claim` path at all. `beginProcessing` is a normal
     immutable revision transition to `status:'processing'` carrying
     `processing.lease_id`, `processing.started_at`, and
     `processing.lease_expires_at`; concurrent clicks race on rev `k+1` and
     lose deterministically with `already_processing`.
  5. **Never recycle active CAS slots (R2-F1)**: ALL published revision files
     `r000001..r(k)` remain intact for the entire active lifecycle of a
     request (roughly 3–6 small ~1 KB files per request). No revision file is
     opportunistically unlinked during normal transitions; a lagging writer
     targeting any slot `≤ k` is 100% guaranteed to receive `EEXIST`, and
     readers never observe `ENOENT`/a missing slot on an active request.
     Compaction (ADR-TRI-008) is the only path that removes old revision files,
     and only after publishing an immutable `status:'compacted'` tombstone
     revision `r<k+1>.json` and unlinking exact enumerated `r000001..r<k>`
     files; the tombstone itself is retained.
  6. **Reader semantics**:
     - Read all `r-<hash>.rNNNNNN.json` for the request and select the highest
       valid revision (validate envelope version, revision matches filename,
       sha256(record.request_id) matches prefix, JSON complete). Corrupt files
       fail closed (`HitlStoreError` containing `corrupt`), never silently
       skipped to a lower rev.
     - Orphan temp files (`.tmp-*`) and non-matching names are ignored by
       readers.
     - A highest revision with `status:'compacted'` is an internal tombstone:
       pure reads treat the request as absent (`get` → `null`, `getStatus`
       `found:false`, excluded from `list`); writes fail closed with
       `compacted`; no lower revision is ever resurrected.
     - A directory scan groups files by hash prefix and validates each parsed
       record; filename hash collisions are cryptographically negligible and
       additionally guarded by `record.request_id` verification.
  7. **Filename safety tests (F2)**: case-folding pair `aaa` vs `aaG` (and
     `req_abc` vs `req_abC`) must map to distinct SHA-256 hex prefixes and
     distinct files; a crafted file whose `record.request_id` hashes to a
     different prefix must be rejected as corrupt.
  8. **Dominated lower-slot publish (Round 3)**: a lagging writer may succeed
     at `linkSync` on a lower slot recreated after compaction unlinked
     `r1..rk`; readers still strictly pick `max_rev` (the `r<k+1>` tombstone)
     and never read the dominated slot, while the writer fails closed via its
     post-link re-scan and never reports `ok:true`.
- **Consequences**:
  - Cross-card writes touch disjoint hash prefixes/files; no shared lock.
  - Every state transition has a single kernel-enforced winner; crash at any
    point leaves complete immutable files plus at most an orphan temp.
  - Existing store tests that assert a literal single `requests.json` file are
    updated in Slice 1 while preserving behavioral intent; revision-file count
    tests replace the old rewrite assertions.
- **Alternatives rejected**:
  - Check-revision-then-`renameSync` optimistic CAS: TOCTOU race where two
    writers both pass the check and the later rename overwrites the winner
    (Round 1 F1).
  - Separate `.claim` file overwritten via `renameSync`: racy reclaim with two
    winners (Round 1 F3).
  - `base64url(request_id)` filenames: case-insensitive filesystem collisions
    possible for IDs differing only by case (Round 1 F2).
  - SQLite/embedded DB or `flock`: new dependency / native surface; violates
    zero-dependency constraint.
  - Request-id as raw filename: unsafe on Windows and path-traversal-prone.

---

## ADR-TRI-006 — Delete userland lockfile/`.reclaim`; no shared lock or sleep loops

- **Status**: PROPOSED
- **Context**: The existing `.lock` + `.reclaim` protocol is the most complex
  and failure-prone code in `hitl-store.mjs`. With immutable per-request
  revision files the kernel enforces CAS directly.
- **Decision**:
  1. **Remove all shared lockfile logic from the store write path.** The new
     `HitlRequestStore` implementation must contain no `.lock`, `.reclaim`,
     `#tryCreateLockFile`, `#acquireReclaimLock`, `#releaseFileLock`,
     `Atomics.wait` sleep loops, and no separate `.claim` files. Cross-card
     operations never coordinate.
  2. **Single-writer semantics per revision** come exclusively from
     `fs.linkSync(temp, targetRev)` (`EEXIST` for losers) as defined in
     ADR-TRI-005. No retries that could overwrite: losers re-read and map to
     conflict/idempotent results; `recordExecutionPatch` may make at most one
     fresh CAS attempt as a metadata-only update.
  3. **Crash safety**: crash before link leaves at most an orphan temp; crash
     after link leaves the new complete immutable revision. Readers ignore
     temps and pick the highest valid revision. Orphan `.tmp-*` older than
     10 minutes are removed only during write-path cleanup.
  4. **Fail-closed**: corrupt target revision, unreadable directory, or
     permission errors raise `HitlStoreError`; no partially written temp is
     ever parsed (`wx` + full write before link).
- **Consequences**:
  - Eliminates cross-card lock timeouts, shared `.lock`/`.reclaim` files, the
    `.reclaim` double-crash regression class, and separate claim races.
  - Slice 1 tests must spawn real child processes and assert strictly one
    winner for concurrent `beginProcessing` on one request and concurrent
    `applied` vs `failed`, zero `*.lock`/`*.reclaim`/`*.claim` artifacts, and
    no `Atomics.wait`/lock code in store source.
- **Alternatives rejected**:
  - Per-request lockfile with stale reclaim: repeats the crash-reclaim hazard.
  - `flock`/`fcntl` bindings: not dependency-free/portable.

---

## ADR-TRI-007 — Clean cutover upgrade with read-only legacy fallback (no concurrent v0.6 writers)

- **Status**: PROPOSED
- **Context**: Live installations already hold records in the single legacy
  file. Claiming zero-downtime rolling coexistence with concurrent v0.6.0
  writers is unsupported: old writers only know the legacy file and cannot
  merge immutable v2 revisions (Round 1 F5).
- **Decision**:
  1. **Clean Cutover is the supported upgrade protocol**:
     1. Stop the legacy v0.6.0 bridge daemon and drain in-flight webhook
        deliveries / callbacks (e.g. stop the resident service and wait for
        pending handlers to settle; on macOS use the service manager, e.g.
        `launchctl kickstart -k <service>` / bootout after drain).
     2. Verify no legacy v0.6.0 CLI/MCP/one-shot writer is running.
     3. Deploy/start v2 (bridge/CLI/MCP).
     4. First v2 write path or explicit `migrate()` imports missing legacy
        records into immutable revision files (`r-<hash>.r000001.json`).
     5. Verify status/read APIs; keep the legacy file untouched as rollback
        snapshot.
     Concurrent v1 and v2 writers are explicitly unsupported and forbidden.
  2. **Legacy file is read-only to v2**: never modified, truncated, renamed,
     or deleted; v2 writes are never mirrored back to legacy.
  3. **Lazy import on write path or explicit `migrate()` only**: constructor
     and pure-read paths NEVER import or create files (see ADR-TRI-008/F7).
     When a write path runs, it scans legacy read-only and imports every
     absent request as revision 1 (`store_version:2, revision:1,
     write_id, record:{...legacyRecord, execution: existing ?? null}`) via
     temp + `fs.linkSync(temp, r-<hash>.r000001.json)` (no-clobber; `EEXIST`
     means already imported/present, keep existing). Import is idempotent and
     crash-safe; re-running imports only missing records.
  4. **Pure-read merge**: read APIs merge immutable per-request revisions and
     the legacy file purely in memory: for a `request_id` present in both, the
     per-request revision file is authoritative (v2 state), and legacy-only
     ids are surfaced as read-only records with `execution:null`; no write
     reconciliation occurs on reads.
  5. **Import marker**: `<storeDir>/.migration-v2.json`
     `{version:2, legacy_fingerprint, imported_count, completed_at}` is written
     ONLY by write-path import or explicit `migrate()` as a non-authoritative
     optimization/observability artifact (missing/corrupt marker → idempotent
     re-scan on next write/migrate; read path ignores marker and never writes).
  6. **Corrupt legacy file**: fail closed with `HitlStoreError` containing
     `corrupt` on both read and write paths before any import/overwrite.
     Corrupt per-request revision fails closed on read/mutation.
  7. **Rollback/downgrade**: stop v2 before restarting v0.6.0; legacy file
     remains intact. Records created only in v2 remain on disk but are
     invisible to v0.6.0 until re-upgrade. Documented in `docs/protocol.md`
     and `README.md`.
- **Consequences**:
  - Honest upgrade story; zero data loss; no unsupported coexistence claims.
  - Read paths are side-effect-free; migration only happens on mutation or
    explicit `migrate()`.
- **Alternatives rejected**:
  - Dual-write/mirroring v2 writes into legacy: reintroduces shared-file
    contention and corruption.
  - Eager import in constructor/reads: violates pure-read query contract and
    makes read-only tools write to disk (Round 1 F7).
  - Offline migration CLI requirement: handled by explicit `migrate()`/first
    write after clean cutover without requiring a separate downtime tool.

---

## ADR-TRI-008 — Pure-read path, deterministic subject generations, and reverified bounded compaction

- **Status**: PROPOSED
- **Context**: Round 1 findings require (F7) strict zero-write read paths,
  (F4) race-free same-subject supersede, and (F10) safe compaction that cannot
  resurrect or over-prune. Round 2 adds (R2-F1) never recycling active CAS
  revision slots, (R2-F2) register-first idempotency with bound-only `Gmax`,
  and (R2-F3) an atomic tombstone fence for compaction. Round 3 adds the
  mandatory post-link highest-revision re-scan and the duplicate
  unbound-`r000001` race with complete removal of generation pruning.
- **Decision**:
  1. **Pure-read path (F7)**: `getStatus()`, `get()`, `list()`, CLI `--status`,
     and MCP `get_decision_status` are pure reads:
     - merge `r-<hash>.rNNNNNN.json` (highest valid rev per request) and legacy
       `hitl-requests.json` in memory;
     - NEVER create `<store>.d/`, NEVER write markers/temps, NEVER import
       legacy records, NEVER compact, NEVER unlink.
     The constructor also performs zero disk writes. Legacy import/migration
     occurs only on write paths or explicit `migrate()`.
  2. **Register-first supersede with bound-only `Gmax` (F4/R2-F2)**:
     - Generation files: `s-<sha256_hex(subject_id)>.g<6-digit-generation>.json`
       with `{store_version:2, generation, subject_id, request_id,
       subject_revision, created_at}`.
     - `registerAndSupersede` (when both `subject_id` and
       `subject_revision` are set):
       1. **Publish rev 1 first**: build the pending record with
          `subject_generation: null` (unbound) and publish
          `r-<hash>.r000001.json` via temp + `fs.linkSync` **FIRST**.
          - On `EEXIST`: do **NOT** allocate a new subject generation. Read
            the existing record (current highest valid revision for that
            `request_id`). If it already carries a bound
            `subject_generation: G_existing` (non-null), reconcile by
            invalidating same-subject pending/processing records with bound
            `subject_generation < G_existing` (strictly older bound
            generations only), then return idempotently
            (`created:false`, existing record) without modifying the existing
            request. If the existing record has `subject_generation: null`
            (crash point CP1: rev 1 created before bind), continue to step 2.
       2. **Allocate + bind only for newly created or unbound rev 1**:
          allocate `s-<subjectHash>.g<G>.json` via temp + `fs.linkSync`.
          Candidate `G` starts at the highest generation number among
          existing `s-...g*.json` filenames + 1 (so orphan files never
          collide); on `EEXIST` increment the candidate and retry (bounded).
          Then bind `subject_generation: G` by publishing the next revision
          (`r000002.json` at the normal/CP2 crash point; next `k+1` if higher
          revisions already exist for a CP3 retry) via `fs.linkSync`. On
          `EEXIST`, re-read the highest revision; if it is already bound,
          adopt its `subject_generation` (`G_winner`); otherwise fail closed
          with bounded retry/conflict.
          - **Duplicate unbound `r000001` race (Round 3)**: even if two
            concurrent duplicate `registerAndSupersede` calls both see
            `r000001` with `subject_generation: null` (e.g. CP1 recovery) and
            allocate distinct `s-*.g*` files, **EXACTLY ONE** wins
            `fs.linkSync` on `r000002.json`, binding `G_winner`. The loser
            receives `EEXIST` on `r000002.json`, re-reads `r000002.json`,
            adopts `G_winner` to run idempotent reconciliation, and leaves
            its unreferenced `g` file as an inert orphan (ignored by
            bound-only `Gmax`, never pruned).
       3. **Bound-only `Gmax`**: compute `Gmax` ONLY over generation files
          `s-<subjectHash>.g<G>.json` whose referenced request record exists
          and whose current highest revision has a matching bound
          `subject_generation === G`. Orphan/unreferenced/mismatched
          generation files from mid-crash are ignored. If `Gmax > G`,
          self-supersede the own record via the next revision with
          `status:'invalidated'`, `superseded_by:<request_id of Gmax>`,
          `invalidated_reason:'对象版本已更新'`; then invalidate ONLY
          same-subject pending/processing records whose bound
          `subject_generation < Gmax` (legacy records without a bound
          generation count as 0; never invalidate `subject_generation >=
          Gmax`).
     - Invariant: the request owning the highest bound generation `Gmax` stays
       `pending` (unless superseded by an even higher bound generation); no
       two concurrent same-subject sends mutually invalidate each other
       (`G1` never invalidates `G2`; `G2` may invalidate `G1`; a late
       registering `G1` sees `Gmax=G2` and invalidates itself). After both
       sends settle, strictly the highest bound generation survives pending.
     - Generation files are immutable and are **NEVER deleted or pruned**
       (Round 3 removes optional orphan-generation pruning completely), so
       generation numbers can never be reused. Orphan `s-*` files are ignored
       by bound-only `Gmax` and never referenced; the highest bound generation
       file per subject is retained as the monotonic counter source.
     - Required tests (R2-F2/Round 3): point-to-point barrier for concurrent
       duplicate `request_id` (exactly one `r000001` creator, one bound
       generation, losers idempotent without allocating a new generation);
       barrier for concurrent duplicate `registerAndSupersede` hitting an
       unbound `r000001` (both may allocate distinct `s-*`, exactly one wins
       `r000002.json` binding `G_winner`, losers adopt `G_winner` on `EEXIST`,
       orphan `g` files remain inert and are never pruned); assert no
       generation file is ever deleted and numbers are never reused; and the
       three crash-point fixtures: CP1 crash after rev 1 before
       generation/bind; CP2 crash after `s-*.gG.json` before rev 2 bind
       (orphan ignored by bound-only `Gmax`; retry binds a fresh `G`); CP3
       crash after rev 2 bind before older-pending invalidation (idempotent
       retry reconciles strictly older pending cards). Also keep the
       same-subject barrier test below.
  3. **Compaction terminal threshold + atomic tombstone fence (F10/R2-F3)**:
     - Threshold `COMPACT_AFTER_RECORDS = 2000` is the **terminal record**
       retention threshold: compaction triggers only when `terminalCount >
       2000`, where `terminalCount` counts records whose current highest
       revision status is terminal (`resolved`, `applied`, `failed`,
       `expired`, `invalidated`, `cancelled`). A mixed `1500 pending + 1000
       terminal` store has `terminalCount = 1000` and MUST NOT compact or
       publish tombstones. Runs on write paths only.
     - Candidates: `excess = terminalCount - 2000`; eligible truly-final
       statuses are `applied`, `failed`, `invalidated`, `cancelled`,
       `expired` — NOT `resolved` unless past a long grace window
       `RESOLVED_COMPACT_MIN_AGE_MS = 86_400_000` (24 h). Every candidate must
       also have `now - updated_at >= COMPACT_MIN_AGE_MS = 60_000`. Order
       oldest `updated_at` first; take up to `excess` candidates.
     - For each candidate:
       1. Re-read current highest valid revision `k`; re-verify status is
          still the same eligible terminal, `updated_at` is unchanged from
          ranking, and the current highest revision/revision set is unchanged.
          If any differs → skip (no write).
       2. Publish an immutable **tombstone** revision
          `r-<hash>.r<k+1>.json` containing
          `{store_version:2, revision:k+1, write_id,
          record:{request_id, status:'compacted', compacted_at}}` via temp +
          `fs.linkSync` **FIRST**.
          - On `EEXIST` (a concurrent writer published `k+1`, e.g. `applied`
            or `recordExecutionPatch`): cleanly abort compaction for that
            request; ZERO lost receipts.
          - On success: first run the mandatory post-link re-scan
            (ADR-TRI-005); if a higher revision exists (`max_rev > k+1`),
            abort without unlinking and fail closed. Otherwise the tombstone
            is the atomic fence. Any lagging writer targeting `k+1` receives
            `EEXIST`, re-reads, sees `status === 'compacted'`, and fails
            closed (`compacted`) — ZERO resurrection ever. A lagging writer
            that recreates a lower slot `≤ k` after `r1..rk` were unlinked
            may win its own `linkSync`, but its mandatory post-link re-scan
            sees `max_rev = k+1` (`compacted`) `> target` and returns
            `{ok:false, reason:'compacted'}` (never `ok:true`); the tombstone
            stays intact; it may unlink only its own just-linked `r<target>`
            after verifying `max_rev > target`, or leave it dominated since
            readers strictly pick `max_rev`.
       3. Only after the tombstone is durable, unlink ONLY the exact
          enumerated old files `r-<hash>.r000001.json .. r-<hash>.r<k>.json`
          (computed by revision number, best-effort `ENOENT`; **never**
          wildcard `r*.json`, never a glob), keeping the tiny ~80-byte
          `r<k+1>` tombstone. Crash between tombstone and unlink leaves the
          tombstone authoritative; the next write-path cleanup unlinks
          enumerated revisions `< tombstoneRev` and never the tombstone.
     - `status:'compacted'` is internal tombstone state, never exposed in
       `DecisionStatus` projections; pure reads treat the request as absent
       and never resurrect lower revisions. Tombstones are retained (never
       unlinked by cleanup/compaction).
     - Zero resurrection/over-pruning: a record updated/changed between
       ranking and tombstone fails re-verify and survives; non-terminal,
       recent (`< 60 s`), and `resolved` within the long grace window are
       never tombstoned; old files are unlinked only after the tombstone fence
       succeeds.
  4. **Orphan cleanup (write paths only)**: remove `.tmp-*` older than 10
     minutes; ignore `.claim` (never created). **Never delete or prune any
     `s-<subjectHash>.g*.json` generation file** (Round 3). All cleanup errors
     non-fatal for the ongoing write except permission/corrupt failures on the
     target request.
  5. **Performance**: get/write O(1) in card count (read few revision files of
     one hash prefix + link one file); `list` O(N) stat/parse with process-local
     cache keyed by filename/mtime; supersede scans only generated subject
     records on sends carrying `subject_id` + `subject_revision`; compaction
     amortized after writes.
- **Consequences**:
  - Concurrent same-subject sends never mutually invalidate; the highest
    bound generation deterministically wins; duplicate `request_id` retries
    never allocate extra generations (register-first).
  - No active revision slot is ever recycled, so winners/losers always meet
    at a guaranteed `EEXIST`, never `ENOENT`; each active request costs only
    a handful of ~1 KB revision files.
  - Read-only tools are truly side-effect-free.
  - Compaction uses an atomic tombstone fence: a concurrent receipt wins via
    `EEXIST` (zero lost receipts) and a lagging writer meets the tombstone
    (zero resurrection); old files are unlinked only by exact enumeration. A
    lagging lower-slot writer that recreates an unlinked slot never reports
    false `ok:true` because every publish re-scans highest revision after
    `linkSync`.
  - Generation files are never deleted or pruned, so generation numbers are
    never reused; duplicate callers racing on unbound `r000001` converge on
    exactly one `r000002` binder and one inert orphan generation file.
- **Alternatives rejected**:
  - Invalidating `generation <= G`: mutual invalidation between concurrent
    same-subject sends (Round 1 F4).
  - Allocating a generation before checking `r000001`: duplicate retries burn
    generations and orphan `s-*` files skew `Gmax` (Round 2 R2-F2).
  - Pruning active revision files `≤ latest - 2`: a lagging writer targeting
    a recycled slot could recreate/overwrite a compacted slot (Round 2 R2-F1).
  - Compaction by wildcard `r-<hash>.r*.json` deletion: races with a
    concurrent receipt writer and can delete the winning revision
    (Round 2 R2-F3).
  - Compaction by snapshot list without re-verify: could delete a record that
    just received a terminal receipt or resurrect an invalidated pending card.
  - Read-time lazy import/compaction: violates pure-read query contract
    (Round 1 F7).
  - Reporting `ok:true` immediately after a lower-slot `linkSync` without
    re-scanning highest revision: a lagging writer recreated a slot after
    compaction unlinked it would falsely claim success (Round 3).
  - Pruning orphan/unbound `s-*` generation files: deleting generation files
    could allow a generation number to be reused and breaks monotonic
    supersede ordering (Round 3).

---

## ADR-TRI-009 — Two-slice delivery with explicit anti-regression gates

- **Status**: PROPOSED
- **Context**: Storage engine replacement and receipt feature are independent
  enough to land sequentially, each with a smaller review blast radius.
- **Decision**:
  1. **Slice 1 — Immutable per-request revision store + clean-cutover
     migration + lock removal**: `src/hitl-store.mjs` rewrite (revision files,
     sha256 filenames, kernel linkSync CAS, subject generations, pure-read
     path vs write-path import, reverified compaction, `STORE_VERSION = 2`),
     `src/index.mjs` exports, store/migration/concurrency/crash tests,
     `docs/protocol.md` store + cutover section, README, CHANGELOG. No new
     statuses, CLI flags, MCP tools, or card renderers.
  2. **Slice 2 — Tri-state receipt + card patch + CLI/MCP + docs**: state
     machine additions, `execution` receipt, unified terminal guard order,
     `execution_id` truth table, renderers, callback handling, `decision-send`
     service/CLI, MCP tools/schemas, scrubbing boundary/order, SKILL/README/
     protocol/CHANGELOG sync, tests.
  3. Each slice keeps the full suite green, leak scan 0 findings, pack dry-run
     52 files with zero `specs/`, and L0 pre-review clean before opening a PR.
     Existing 480 tests are the regression baseline; tests may change only
     physical layout assertions (Slice 1) or additive tool count (Slice 2)
     while preserving behavioral intent.
  4. Gate 1 contract approval precedes implementation; Gate 2 precedes merge.
     Phase 0 does not self-approve either.
- **Consequences**:
  - Two reviewable PRs; Slice 2 depends on Slice 1.
- **Alternatives rejected**:
  - One monolithic PR mixing storage rewrite and protocol API changes.

---

## ADR-TRI-010 — Security, privacy, and path-handling invariants

- **Status**: PROPOSED
- **Context**: Summaries are free text from agents; filenames derive from
  request/subject ids; multiple local processes may touch the store directory.
- **Decision**:
  1. **Validation & scrubbing order (F9)**: all free-text fields (`summary`,
     `reported_by`, `patch_error`) pass through scrubbing FIRST, then length
     limits (`summary`/`patch_error` ≤500 code units; `reported_by`/`execution_id`
     ≤128), then control-char rejection (`\u0000-\u001f`, `\u007f-\u009f`).
     Scrubbing is enforced at both service layer (loaded config/env secrets)
     and store layer (built-in token/URL redaction + optional injected
     scrubber). Never persist raw stack traces, raw Error objects,
     authorization headers, app secrets, webhook URLs, or env secrets.
  2. **Secrets**: service scrubs `LARK_APP_SECRET`, `FEISHU_APP_SECRET`,
     `LARK_APP_ID`, `FEISHU_APP_ID`, `AGENT_WEBHOOK_URL`, loaded config
     `appSecret` / `appId` / `webhookUrl`, percent-encoded variants, replacing
     with `[REDACTED]`. Store built-in redaction covers `Bearer <token>`,
     key/value assignments (`token|secret|password|authorization|api[_-]?key`),
     and `https?://...` URLs. Optional store `scrubber` callback is applied
     before persistence and before length/control checks.
  3. **Card markdown**: `escapeMarkdownText` escapes all user/agent-derived text;
     truncation occurs before wrapping; no raw error/stack content.
  4. **Path handling (F2)**: request ids validated against
     `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$` before hashing; filenames use
     lowercase SHA-256 hex + 6-digit revision (`r-<64hex>.rNNNNNN.json`) or
     subject generation (`s-<64hex>.gNNNNNN.json`); readers verify the parsed
     `record.request_id` / generation payload against the hash prefix and
     revision/generation field. Store paths stay under `storeDir`; no symlinks
     are created; temps opened exclusively (`wx`, mode `0600`); store dir
     `0700`.
  5. **Authorization boundary (F8)**: local store directory/file permissions
     (`0700`/`0600`) are the authorization boundary; `execution_id` is only a
     receipt deduplication/correlation ID and MUST NOT be described or
     implemented as execution fencing/authorization. `processing.lease_id`
     fences webhook delivery state transitions only.
  6. **Error output**: CLI/MCP messages are scrubbed and single-line; internal
     paths appear only in local stderr diagnostics, never in persisted records.
  7. **Query privacy**: `get_decision_status` exposes only stored
     decision/execution metadata; no network call and no credential loading.
- **Consequences**:
  - Defense-in-depth against secret leakage, path traversal, case-folding
    collisions, and misleading authorization claims.
  - Tests include direct store scrub/length/control order, CLI/MCP/log/card
    leak checks, case-folding pairs `aaa`/`aaG`, and POSIX permission checks.
- **Alternatives rejected**:
  - Renderer-only escaping: persisted state/JSON would leak secrets.
  - Store-only redaction with a fixed regex list: misses configured secrets;
    service layer passes them explicitly.
  - Treating `execution_id` as auth/fencing: misleading and not enforceable
    without caller identity (Round 1 F8).
