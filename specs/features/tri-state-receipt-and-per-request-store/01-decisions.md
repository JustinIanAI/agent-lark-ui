# 01 — Architecture Decisions

- **Status**: DRAFT (Pending Human Approval — Gate 1 not requested in Phase 0)
- **Feature**: `tri-state-receipt-and-per-request-store`
- **Base**: `agent-lark-ui` `v0.6.0` (`ffb251f80716eb9cbd67b5674bf31ce92fcb1eaf`)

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
     Legacy and `pending`/`processing`/`resolved` records have `execution: null`
     (missing is equivalent to `null` on read).
  4. A helper predicate `isDecisionResolved(record)` is true for `resolved`,
     `applied`, and `failed`; consumers that only need “did the human decide”
     use it instead of `status === 'resolved'`.
  5. Existing `record.resolution` is preserved byte-for-byte across
     `resolved → applied | failed`.
- **Consequences**:
  - Additive change to persisted records; old per-request files without
    `execution` read cleanly.
  - Code checking strict `status === 'resolved'` will treat `applied`/`failed`
    as not-resolved; this is intentional (new state) and documented in
    `docs/protocol.md`. Callback duplicate-click handling, lifecycle lock
    checks, and supersede checks are updated to treat `applied`/`failed` as
    resolved terminals.
  - `wo`-style consumers that only render `resolved` keep working because
    `resolved` is never auto-promoted; promotion requires an explicit report.
- **Alternatives rejected**:
  - Keeping `status: 'resolved'` and adding only `execution_status`: hides
    receipt state from status filters and `get_decision_status`; forces every
    consumer to read two fields.
  - Separate execution event log: extra storage/migration surface for a
    single small receipt.
  - Asking the webhook to synchronously wait for execution: breaks the <50ms
    fast ACK and risks Feishu 200672 callback timeouts.

---

## ADR-TRI-002 — Strict transition graph, idempotency, fencing, and terminal precedence

- **Status**: PROPOSED
- **Context**: A single decision card may be clicked, reported, retried, or
  raced by multiple processes. The receipt must never be overwritten or
  double-applied inconsistently.
- **Decision**:
  1. **Transition table**:
     | From | Trigger | To | Guard / result |
     |---|---|---|---|
     | `resolved` | report `applied` | `applied` | allowed |
     | `resolved` | report `failed` | `failed` | allowed |
     | `applied` | report `applied` | `applied` | idempotent `{ok:true, idempotent:true, already:true}`; accepted only when `execution_id` is absent on either side or equal; otherwise `{ok:false, reason:'already_applied'}` |
     | `failed` | report `failed` | `failed` | same idempotency rule; `already_failed` on mismatch |
     | `applied` | report `failed` | `applied` | rejected `{ok:false, reason:'already_applied'}` |
     | `failed` | report `applied` | `failed` | rejected `{ok:false, reason:'already_failed'}` |
     | any non-`resolved` non-terminal status | report | unchanged | `{ok:false, reason:'not_resolved'}` (`pending`, `processing`, `expired`, `invalidated`, `cancelled`) |
     | unknown id | report | — | `{ok:false, reason:'not_found'}` |
  2. **No automatic downgrade**: Once `applied` or `failed`, no
     `invalidate`/`cancel`/`markExpired`/`beginProcessing`/`rollbackPending`/
     `commitResolved` can modify the status. Existing lifecycle methods treat
     `applied`/`failed` like `resolved`: they return `{ok:false}` with
     `already_resolved` (or the more specific `already_applied` /
     `already_failed` where the method already discriminates terminal status)
     and write nothing.
  3. **Fencing**: `execution_id` is an optional caller-supplied opaque token
     (same pattern as `request_id`, max 128 chars). It is persisted in
     `execution.execution_id`. Repeated reports:
     - same outcome + same `execution_id` (or both absent) → idempotent;
     - same outcome + different `execution_id` → `already_applied` /
       `already_failed` (records current receipt, no write);
     - opposite outcome → `already_applied` / `already_failed` (no write).
  4. **Single winner under races**: concurrent `applied` vs `applied`,
     `failed` vs `failed`, or `applied` vs `failed` are serialized by the
     per-request optimistic `revision` CAS (ADR-TRI-006). Exactly one report
     performs the transition and the card patch; losers receive a conflict
     and must not patch the card.
  5. **No transition out of `applied`/`failed`**: retrying an execution in the
     real world requires a new `DecisionRequest` (new `request_id`), keeping
     audit state immutable. If operators later need retry-in-place, it is a
     separate feature with explicit audit events.
  6. **Backward-compatible reasons**: existing reasons `not_found`,
     `not_processing`, `already_resolved`, `lease_mismatch`, `expired`,
     `invalidated`, `cancelled` keep their meaning. New reasons are
     `not_resolved`, `already_applied`, `already_failed`, `invalid_execution`,
     and `conflict`.
- **Consequences**:
  - Deterministic, auditable receipts; duplicate reports from retried CLI/MCP
    calls are safe.
  - Callback duplicate clicks on `applied`/`failed` cards return a locked card
    and never re-forward the webhook.
- **Alternatives rejected**:
  - Allow `failed → applied` retry in place: loses the failure history and
    makes idempotency ambiguous without an event log.
  - Last-writer-wins: a late duplicate could flip a successful receipt to
    failed or vice versa.

---

## ADR-TRI-003 — Optional second card patch with scrubbed, single-line summaries

- **Status**: PROPOSED
- **Context**: Operators should see execution outcome on the original card, but
  the card patch is best-effort and must never leak secrets or stack traces.
- **Decision**:
  1. Add two locked, non-interactive Card 2.0 renderers in
     `src/hitl-card.mjs`:
     - `renderAppliedDecisionCard(request, info)` — title prefix
       `[已执行 · <source_bot>] `, green header template, body shows
       `✅ 已执行`, the resolved choice label (when present), the scrubbed
       summary (when present), and timestamp.
     - `renderFailedDecisionCard(request, info)` — title prefix
       `[执行失败 · <source_bot>] `, red/orange header template, body shows
       `⚠️ 执行失败`, the resolved choice label, scrubbed failure summary, and
       timestamp. No stack traces, no raw error objects, no interactive controls.
  2. Both renderers reuse existing `escapeMarkdownText`, metadata/detail
     helpers, and `baseCard`; summary is truncated to 500 characters at the
     input boundary and escaped again at render time.
  3. **Patch flow**: after a successful state transition (or an idempotent
     retry whose previous patch did not succeed), if `record.message_id` is
     present and a Feishu client is available, call
     `client.im.message.patch` once (best-effort, same helper used by
     `updateDecisionLifecycle` / `patchDecisionCard`). HTTP/network/API errors
     become `{patch: {attempted:true, ok:false, error:<scrubbed single-line>}}`
     and never roll back the committed state or fail the CLI exit code.
  4. **Scrubbing invariants**: summary is validated (UTF-8 string, trimmed
     non-empty optional, ≤ 500 code units, no C0/C1 control characters, no
     newlines) and scrubbed of every active secret (config app id/secret,
     webhook URL, env `LARK_*` / `FEISHU_*` / `AGENT_WEBHOOK_URL`, plus
     percent-encoded variants) using the existing `scrubSecrets` / `scrubText`
     approach before persisting, logging, JSON output, and card rendering.
     Stack traces cannot enter because newlines/control chars are rejected and
     the service layer takes only the first line.
  5. Store patch metadata (`execution.card_patched_at`,
     `execution.card_patch_error`) via `recordExecutionPatch(requestId,
     { ok, error, now })`; this is a metadata-only update allowed on terminal
     `applied`/`failed` records and does not alter status or outcome.
  6. `dry_run` (CLI and MCP) previews the exact card JSON and transition result
     without reading credentials, mutating the store, or calling Feishu.
- **Consequences**:
  - Cards stay useful when patch fails (CLI/MCP JSON reports `patched:false` +
    scrubbed `patch_error`; retry can repatch without changing state).
  - No new interactive elements on terminal cards.
- **Alternatives rejected**:
  - New message instead of patching: spams the chat and splits the decision
    thread.
  - Patch-before-commit: could show `applied` on the card when persistence
    failed.
  - Persisting raw error objects: leaks secrets/stacks into disk state.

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
     - `--status <request_id>` — read-only status query; never loads
       credentials, never calls Feishu, never mutates the store.
     - `--summary <text>` — optional, only with `--apply` / `--fail`; ≤ 500
       chars, no control characters.
     - `--execution-id <id>` — optional idempotency/fencing token, only with
       `--apply` / `--fail`.
     - `--reported-by <label>` — optional actor label, only with
       `--apply` / `--fail` (≤ 128 chars, no control characters).
     `--apply`, `--fail`, `--status`, `--invalidate`, `--cancel` are mutually
     exclusive; `--request` is not required for these modes and is rejected
     when combined with them. `--dry-run` previews `--apply`/`--fail` without
     mutation or Feishu; `--status` is inherently read-only.
     Exit codes follow existing conventions: `0` success/idempotent/found,
     `1` lifecycle/conflict/not-found/store failure, `2` usage/validation
     failure. `--json` emits a single JSON object.
  2. **MCP (`src/mcp-server.mjs`)** registers three new tools in `MCP_TOOLS`
     with `additionalProperties: false` schemas:
     - `mark_decision_applied` — `{ request_id, summary?, execution_id?,
       reported_by?, store_path?, dry_run? }`.
     - `mark_decision_failed` — same shape.
     - `get_decision_status` — `{ request_id, store_path? }`; read-only; no
       credentials required.
     Error envelopes follow existing tool style:
     `{ ok:false, code, tool, request_id, message }` with secrets scrubbed and
     messages reduced to one line.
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
     CLI/MCP consistent with lifecycle behavior; store `getStatus` itself
     returns `{found:false, status:null, ...}`.
  4. **Dry-run matrix**: `--apply`/`--fail` and MCP mark tools support
     `dry_run: true` (credential-free card preview, `dry_run: true` in output);
     `--status`/`get_decision_status` are always credential-free.
- **Consequences**:
  - `DECISION_SEND_USAGE` and `skills/agent-lark-ui/SKILL.md` must be updated
    in Slice 2; MCP README tool list updated.
  - Existing `mcp-server.test.mjs` assertions on tool count/names need
    additive updates (6 → 9 tools).
- **Alternatives rejected**:
  - Separate new binaries for receipts: fragments CLI discoverability and
    packaging.
  - Generic `update_decision_status` MCP tool: hides the two legal outcomes
    and invites invalid transitions.

---

## ADR-TRI-005 — Per-request atomic files under a sibling directory

- **Status**: PROPOSED
- **Context**: The single shared JSON file is the contention point. Data is
  naturally partitioned by `request_id`.
- **Decision**:
  1. **Layout**: For a configured store path `filePath` (for example
     `.runtime/hitl-requests.json`), per-request records live in the sibling
     directory
     `<dirname(filePath)>/<basename(filePath)>.d/`
     (default: `.runtime/hitl-requests.json.d/`). Each request is exactly one
     file:
     `r-<base64url(UTF-8(request_id))>.json`.
     Example: `req_pr_42` → `r-cmVxX3ByXzQy.json`.
  2. **Filename safety**: `base64url` (`A–Z a–z 0–9 - _`, no padding) is
     injective, length-bounded (≤ 128-byte `request_id` → ≤ 171 chars), safe on
     POSIX and Windows, and cannot contain `/`, `\`, `..`, `:`, or NUL. Readers
     decode the filename, validate the decoded id against the existing
     `request_id` regex (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) and re-encode
     equality; any unrecognised filename is ignored (except stale temp cleanup).
  3. **File envelope**:
     ```json
     {
       "store_version": 2,
       "revision": 3,
       "record": {
         "request_id": "req_...",
         "status": "applied",
         "request": { "...DecisionRequest snapshot..." },
         "message_id": "om_...",
         "chat_id": "oc_...",
         "created_at": "...",
         "expires_at": "...",
         "processing": null,
         "last_error": null,
         "resolution": { "...": "..." },
         "execution": { "...": "..." },
         "updated_at": "..."
       }
     }
     ```
     The public `record` shape returned by `get()` / `list()` is unchanged
     except for the additive `execution` field. `revision` is store-internal
     (per-request monotonic integer starting at 1). `store_version` is 2;
     readers treat a missing envelope version on a per-request file as invalid
     and fail closed.
  4. **Atomic write**: write full JSON to a unique sibling temp file
     `.tmp-<pid>-<uuid>` with `flag: 'wx'`, `mode: 0o600`, then
     `fs.renameSync(temp, target)`. Temp files live in the same directory so
     rename is atomic on the same filesystem. On write error, unlink the temp
     file (best-effort) and surface a `HitlStoreError`. Directory created with
     `mode: 0o700`; parent directories created recursively only if missing.
  5. **Lookup**: `get(requestId)` computes the filename directly (O(1)); no
     directory scan needed. `list()` and subject-supersede scans read the
     directory once and reuse per-file stat fingerprints to skip re-parsing
     unchanged files.
- **Consequences**:
  - Disjoint cards mutate disjoint files; cross-card lost updates are
    structurally impossible.
  - A crash can leave at most one orphan temp file, never a half-written
    target file; cleanup handles orphans.
  - Existing store tests that assert a single `requests.json` file must be
    updated in Slice 1 (documented in `03-tasks.md`).
- **Alternatives rejected**:
  - SQLite or embedded DB: new dependency and native binary surface; violates
    zero-dependency constraint.
  - Sharded JSON files by hash prefix: still shares files between cards and
    reintroduces locking.
  - Request-id as raw filename: unsafe on Windows and path-traversal-prone for
    `:`/`.` edge cases.

---

## ADR-TRI-006 — Delete userland lockfile/`.reclaim`; use per-request optimistic CAS + atomic claims

- **Status**: PROPOSED
- **Context**: The existing `.lock` + `.reclaim` protocol is the most complex
  and failure-prone code in `hitl-store.mjs`. With per-request files, global
  serialization is unnecessary.
- **Decision**:
  1. **Remove all shared lockfile logic from the per-request write path.** The
     new `HitlRequestStore` implementation must contain no `.lock`, `.reclaim`,
     `#tryCreateLockFile`, `#acquireReclaimLock`, `#releaseFileLock`, or
     `Atomics.wait` sleep loops. Cross-card operations never coordinate.
  2. **Same-request writes (optimistic CAS)**:
     - Read the target file, note `revision = r`, compute the next record in
       memory, write temp with `revision = r + 1`.
     - Re-read the target's revision immediately before `renameSync`; if it is
       no longer `r`, discard the temp and retry from a fresh read (bounded,
       e.g. 5 attempts), then fail closed with `HitlStoreError` /
       `reason:'conflict'`.
     - After rename, re-read to confirm `revision === r + 1` and the intended
       record is on disk; if another writer published a higher revision, retry
       or report conflict.
     - Within one Node process, mutations are synchronous, so CAS retries
       occur only under genuine multi-process contention on the **same**
       request id.
  3. **Processing claim (`beginProcessing`)**:
     - A per-request claim file `<target>.claim` is published atomically with
       `fs.linkSync(temp, claimPath)` (fails `EEXIST` if claimed) carrying
       `{lease_id, request_id, started_at, expires_at}`; the temp file is fully
       written before linking so readers never see partial claims. Only the
       winner of the atomic link proceeds to write `processing` and forward
       the webhook.
     - A claim whose `started_at` is missing/invalid or older than the lease
       is stale. A stale-claim contender writes a new unique candidate and
       atomically `renameSync`s it over `<target>.claim`, then reads back to
       confirm its `lease_id`. On the extremely narrow overlap where two stale
       reclaimers both observe their own lease, the record's
       `processing.lease_id` + `commitResolved` lease fencing plus the
       existing upstream idempotency key (`hitl:<request_id>`) guarantee at
       most one persisted resolution and at most one side-effect execution.
     - Claim files are NOT reclaimed via a shared `.reclaim` mutex and are
       never unlinked blindly; release relies on record status + lease expiry,
       with stale claim cleanup bounded by the cleanup pass. Verification of
       unlink ownership (read claim, check `lease_id`, only then unlink) is
       optional best-effort and must never block or throw on release.
  4. **Crash safety**: crash points (before rename, after temp write, after
     rename, after claim link, during claim replace) leave either the old
     complete target, the new complete target, an orphan temp, or a claim that
     expires by lease. Recovery needs no repair mutex.
  5. **Fail-closed**: corrupt target record file, unreadable directory, or
     exhausted CAS retries raise `HitlStoreError`; no partially written target
     is ever parsed as valid.
- **Consequences**:
  - Eliminates cross-card lock timeouts and the `.reclaim` double-crash
    regression class entirely.
  - Slice 1 tests must simulate orphan temp files, stale claims, concurrent
    child processes writing different cards and the same card, and assert no
    `*.lock` / `*.reclaim` artifacts exist.
- **Alternatives rejected**:
  - Keeping one global lock around the directory: preserves the bottleneck and
    the `.reclaim` hazard.
  - Per-request lockfile with `O_EXCL` + stale reclaim: smaller blast radius but
    repeats the exact crash-reclaim hazard per card; explicit anti-goal.
  - `flock`/`fcntl` bindings: not available in dependency-free Node.js without
    native addons and not portable.

---

## ADR-TRI-007 — Lazy, idempotent, read-only migration from legacy `hitl-requests.json`

- **Status**: PROPOSED
- **Context**: Live installations already hold records in the single legacy
  file and may be running during an upgrade. Migration must not lose records,
  block startup, or require downtime.
- **Decision**:
  1. On store construction and before sync/write operations, if the legacy
     file exists, the store reads it as **read-only** and imports every record
     into `r-<base64url>.json` **only if the per-request file does not already
     exist**. Imports publish via temp + `linkSync(temp, target)` (atomic
     no-clobber; `EEXIST` means another process already imported or a newer
     record exists) followed by temp unlink. Re-running migration is always
     safe.
  2. Imports are wrapped with `store_version: 2`, `revision: 1`, and
     `execution: existing ?? null`; the record payload is preserved exactly
     (including unknown future fields) aside from the additive `execution:null`.
  3. **Dual-read conflict resolution**: while the legacy file still exists,
     both sources are merged by the same deterministic rules already used by
     hot-sync, extended for new statuses:
     - `applied`/`failed` are terminal and beat `resolved`; `resolved` beats
       `pending`/`processing`; terminal beats non-terminal.
     - `applied` vs `failed` conflict: per-request file wins (it is the newer
       store authority).
     - Otherwise compare `updated_at` (ISO ms); newer wins; tie → per-request
       file wins.
     - A local active `processing` lease still wins over non-terminal disk
       state until lease expiry.
     When the legacy source wins a conflict, the store reconciles by
     publishing the merged record to the per-request file (CAS/revision bump),
     so subsequent reads converge and a subsequent old-writer update can still
     be adopted.
  4. **Marker file** `<storeDir>/.migration-v2.json` records
     `{version:2, legacy_fingerprint, imported_count, completed_at}` after a
     full import pass. It is an optimization/observability artifact only; if it
     is missing or corrupt, the store re-runs the idempotent scan. The legacy
     file's stat fingerprint (`ino:size:mtimeMs`) gates re-scanning so steady
     state costs one `stat`.
  5. **Legacy file is never modified, truncated, renamed, or deleted** by the
     v2 store. Rolling upgrade coexistence: an old v0.6.0 process can keep
     writing the legacy file; the v2 store adopts newer legacy records on its
     next sync. New v2 writes are not mirrored into the legacy file (that
     would reintroduce shared-file locking). Rollback caveat documented: after
     downgrade to v0.6.0, records created only in the v2 directory are not
     visible to the old binary until re-upgrade.
  6. **Corrupt legacy file**: fail closed on construction/sync with
     `HitlStoreError` (`corrupt`), matching current behavior, before any
     import or overwrite. Corrupt per-request file: that request fails closed;
     `get`/mutation of it throws, and `list`/supersede fail closed rather than
     silently omitting state.
- **Consequences**:
  - Zero-downtime upgrade and rollback-safe legacy data.
  - Idempotent migration tests can kill/restart between import steps without
    data loss.
- **Alternatives rejected**:
  - Eager rename/delete of legacy file: breaks rollback and can lose records on
    crash between rename and import.
  - Offline CLI migration step: violates zero-downtime live upgrade.
  - Mirroring every v2 write back to legacy file: reintroduces contention and
    dual-write inconsistency.

---

## ADR-TRI-008 — Directory scans, subject supersede across files, and bounded compaction/cleanup

- **Status**: PROPOSED
- **Context**: Without a shared index, `list()` and `subject_id` supersede must
  find candidate records across per-request files. Unbounded growth must stay
  bounded like the old 2000-record compaction.
- **Decision**:
  1. **Scanning**: `list()` reads `readdirSync(storeDir)` and loads files
     matching `^r-[A-Za-z0-9_-]+\.json$`. Per-file stat fingerprints
     (`ino:size:mtimeMs`) skip parsing unchanged files in-process. `get(id)`
     never scans.
  2. **Subject supersede**: `registerAndSupersede` writes the new request's
     per-request file first (atomic), then scans the directory for records
     with the same `subject_id`, `status` in `{pending, processing}`, a
     different `request_id`, and a different/non-matching `subject_revision`;
     each old record is invalidated in its own file via the normal CAS path
     (`status: 'invalidated'`, `invalidated_reason`, `superseded_by`,
     `invalidated_at`). Per-record atomicity means a crash mid-scan leaves a
     subset invalidated; because the new request already exists and the scan
     is retried/repeated by later sends/reads (or by calling
     `invalidateSuperseded`), convergence is idempotent. There is intentionally
     no multi-file transaction: cross-file all-or-nothing is impossible without
     a global lock, and individually locked old cards are safe regardless.
  3. **Compaction**: keep the existing threshold (`COMPACT_AFTER_RECORDS =
     2000`). When the per-request directory holds more than 2000 records, on a
     write/sync pass count records and unlink the oldest **terminal** records
     (`resolved`, `applied`, `failed`, `expired`, `invalidated`, `cancelled`)
     sorted by `updated_at` ascending until ≤ 2000 remain. Non-terminal
     records are never deleted. Active `processing` records are non-terminal.
     Unlink failures other than `ENOENT` are non-fatal for the write path
     (logged/ignored) and retried next pass.
  4. **Orphan cleanup**: temp files matching `^\..*\.tmp$` older than 10
     minutes, and stale claim files whose lease expired and whose record is
     not `processing` (or whose `lease_id` no longer matches the record), are
     removed during cleanup. Claim cleanup verifies ownership defensively and
     ignores `ENOENT`.
  5. **Performance target**: a single card write is O(1) in the number of
     cards (one read + one write + one rename). `get` is O(1). `list` is O(N)
     `stat` with parse only on change. Supersede scan is O(N) only for sends
     carrying `subject_id` + `subject_revision`.
- **Consequences**:
  - Equivalent retention bound to v0.6.0 without a shared file.
  - Directory scans are acceptable for hundreds of cards; compaction prevents
    unbounded stat cost.
- **Alternatives rejected**:
  - Separate index/manifest file: becomes a new shared contention point and
    requires locking or rebuild.
  - Time-based expiry deletion: could delete still-needed pending records;
    terminal-only cap matches existing semantics.

---

## ADR-TRI-009 — Two-slice delivery with explicit anti-regression gates

- **Status**: PROPOSED
- **Context**: Storage engine replacement and receipt feature are independent
  enough to land sequentially, each with a smaller review blast radius.
- **Decision**:
  1. **Slice 1 — Per-request atomic store + migration + lock removal**:
     `src/hitl-store.mjs` rewrite, `src/bridge.mjs` wiring compatibility if
     needed, `src/index.mjs` exports for new helpers (`isDecisionResolved` etc.),
     store/migration/compaction tests, `docs/protocol.md` store section,
     README state description, CHANGELOG entry fragment. No new statuses, CLI
     flags, MCP tools, or card renderers.
  2. **Slice 2 — Tri-state receipt + card patch + CLI/MCP + docs**:
     state machine additions, `execution` receipt, renderers, callback
     handling, `decision-send` service/CLI, MCP tools/schemas, SKILL/README/
     protocol/CHANGELOG sync, tests.
  3. Each slice must keep the entire test suite green (`npm test`), leak scan
     at 0 findings, pack dry-run at 52 files with zero `specs/`, and pass L0
     pre-review before opening a PR. Existing 480 tests from `v0.6.0` are the
     regression baseline; tests may only be adjusted where the physical storage
     layout (Slice 1) or tool count (Slice 2) intentionally changes, and every
     such adjustment must preserve the original behavioral assertion.
  4. Gate 1 contract approval must precede implementation; Gate 2 (release
     authorization) precedes merge. Phase 0 does not self-approve either.
- **Consequences**:
  - Two reviewable PRs; Slice 2 depends on Slice 1 (same branch or stacked).
  - Failure in Slice 1 never exposes a half-implemented receipt API.
- **Alternatives rejected**:
  - One monolithic PR: mixes storage-engine rewrite with protocol API changes
    and doubles review risk.

---

## ADR-TRI-010 — Security, privacy, and path-handling invariants

- **Status**: PROPOSED
- **Context**: Summaries are free text from agents; filenames derive from
  request ids; multiple local users/processes may touch the store directory.
- **Decision**:
  1. Summary/reported_by/execution_id validation happens at the store boundary
     (structural: type, length, single-line, no control chars) and at the
     service boundary (secret scrubbing). Never persist raw stack traces, raw
     Error objects, authorization headers, app secrets, webhook URLs, or env
     secrets.
  2. Secret values are collected from the same sources as existing MCP/CLI
     code (`LARK_APP_SECRET`, `FEISHU_APP_SECRET`, `LARK_APP_ID`,
     `FEISHU_APP_ID`, `AGENT_WEBHOOK_URL`, loaded config `appSecret` / `appId`
     / `webhookUrl`) plus percent-encoded variants; replacement is
     `[REDACTED]`. Scrubbing is applied to persisted summaries, patch errors,
     log fields, JSON output, and rendered card markdown.
  3. Card markdown escapes all user/agent-derived text via existing
     `escapeMarkdownText`; truncation occurs before escaping and output stays
     within Card 2.0 limits.
  4. Request-id regex is enforced before path construction; filenames are
     base64url-encoded and round-trip validated; reads never follow paths
     derived from directory listing without decode validation. Target reads
     and writes stay inside the store directory. Symlinks are not created;
     temp files use `wx` (exclusive create) and mode `0600`; store directory
     `0700`.
  5. Error messages returned over CLI/MCP are scrubbed and reduced to a single
     line; internal paths may appear only in local stderr diagnostics, never
     in persisted records.
  6. `get_decision_status` exposes only decision/execution metadata already
     stored in the record; it performs no network calls and requires no
     credentials.
- **Consequences**:
  - Defense in depth for secret leakage and path traversal.
  - Tests include secret scrubbing in summary/patch error, control-char
    rejection, path traversal attempt rejection, and permission mode checks
    (where the platform reports POSIX modes).
- **Alternatives rejected**:
  - Relying only on the renderer to escape: persisted state and JSON outputs
    would still leak secrets.
  - Accepting arbitrary error strings: leaks tokens and stacks.
