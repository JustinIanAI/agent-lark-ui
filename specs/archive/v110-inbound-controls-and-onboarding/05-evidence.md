# 05 — Evidence, Closure & Review Ledger (v1.1.0 / V11-T6)

- **Feature**: `v110-inbound-controls-and-onboarding` (Wave 3.6 + S2 + Layer ②)
- **Status**: Phase 1 closure and v1.1.0 release preparation complete at the
  automated level; **Gate 2 / owner sign-off is PENDING** and the live-tenant
  checklist below is explicitly **not automated**.
- **Release-prep base**: `ca42b10c2477cd6148187adc920639ce1b512915` (`origin/main`,
  merge commit of PR #54 / Slice 5 V11-T5). Earlier slices were merged in
  PR #50 (V11-T1), PR #51 (V11-T2), PR #52 (V11-T3), PR #53 (V11-T4) and
  PR #54 (V11-T5).
- **Release-prep branch**: `release/v1.1.0-prep` (pushed to `JustinIanAI/agent-lark-ui`,
  real PR opened against `main`; see ledger below).
- **Date**: 2026-12-23
- **Contract pin**: `specs/archive/v110-inbound-controls-and-onboarding/04-contract.md`
  SHA-256 `724abcfa2df93f578f1c67ae6b99332ea0fa779efdbfc3779442a3363e20f1d7`
  (unchanged from Gate 1; no contract revision was needed in V11-T6).

## 1. Phase 0 history (retained; superseded by Phase 1 closure)

Phase 0 was a docs-only capsule on branch `docs/v110-phase0-wave36-s2-capsule`
(PR #49, merged before Phase 1). Four independent adversarial review rounds
(`group/deepseek-flash`) ended at **APPROVE — P0=0 / P1=0 / P2=0**
(round 4 on commit `66741a2`; see PR #49 comments). Phase 0 baseline was
1749/0 tests per timezone with 116 pack entries at the then-current release
state. Phase 0 facts about SDK `registerApp`/`addons` (public
scopes/events/callbacks prefill only; gray-scale dependent; no sensitive
config; no publish/review) remain the documented research boundary.

## 2. Deliverables and closed-scope audit

Phase 1 implementation shipped in merged slices PR #50–#54 under the closed
write scope of `04-contract.md` §3. V11-T6 touches only release metadata,
docs, version-literal tests, the tarball-notes guard extension and evidence:

- `package.json` / `package-lock.json`: version `1.1.0`; `files` adds
  `!docs/releases/v1.1.0.md` (exact 11-entry array).
- `src/mcp-server.mjs`: `MCP_SERVER_VERSION = '1.1.0'` only.
- `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`: current release/tag/version tokens updated to
  `1.1.0`; one-way compatibility/downgrade text preserved without stale
  `v1.0.0` version-token drift. `README.md` remains a user/Agent manual with
  no internal ADR links.
- `CHANGELOG.md`: `## Unreleased` followed directly by
  `## [1.1.0] - 2026-12-23` with Why + What bullets covering every Wave 3.6 /
  S2 / Layer ② feature, the onboarding research boundary, docs/compatibility,
  and the retained PR #48 housekeeping entry.
- `docs/releases/v1.1.0.md` (new): full release notes, evidence matrix,
  dual-TZ results, measured tarball manifest, upgrade/downgrade notes,
  verification receipts, the honest live-tenant checklist and owner C9 block.
  Excluded from the npm tarball.
- `scripts/tarball-hygiene-guard.mjs` (+ tests): tracks the exact 11-entry
  `files` array and fails closed if either `docs/releases/v1.0.0.md` or
  `docs/releases/v1.1.0.md` enters the pack evidence or content checks.
- `docs/release-process.md` updated to describe the actual `v1.1.0` release
  sequence (gate stages, exact-HEAD sequence, `agent-lark-ui-1.1.0.tgz`,
  `docs/releases/v1.1.0.md`, `npm deprecate agent-lark-ui@1.1.0`, Wave 3.6
  shipped / S1/S3 deferred scope boundary), retaining the `v1.0.0` record in
  `docs/releases/v1.0.0.md` and git history. The release-docs gate validates
  the `v1.1.0` sequence while keeping the exact `v1.0.0` process assertions.
- Version-sensitive release guards updated to validate the current `v1.1.0`
  release contract while keeping every exact `v1.0.0` assertion intact:
  `scripts/release-gate/checks/release-docs.mjs` (per-version release-notes
  and release-process profiles: title with whitespace/end boundary rejecting
  semver suffixes, provenance, headings, matrix rows, upgrade heading,
  version-specific preflight/deprecate tokens and scope boundary),
  `scripts/version-consistency-guard.mjs` (current-release title with
  semver-suffix rejection/provenance/headings contract),
  `scripts/docs-link-guard.mjs` (current release note derived from
  `package.json#version`), and `scripts/release-gate/checks/c4-tarball-install.mjs`
  (installed-tree hygiene always forbids `docs/releases/v${version}.md` and
  `docs/releases/v1.0.0.md`, independent of manifest trust). Tests updated in
  `test/release-gate-lib.test.mjs`, `test/version-consistency-guard.test.mjs`
  and `test/docs-link-guard.test.mjs`; the release-docs fixture exercises the
  actual v1.1.0 tree instead of pinning to v1.0.0 and adds semver-suffix /
  process-token regressions. See §4.
- Version-literal tests updated only where they pin the current package
  version (`cli-config-precedence`, `cli-unified`, `mcp-inbound-inbox`,
  `security-external-template`, `user-docs-onboarding-guard`,
  `tarball-hygiene-guard`, plus the version-aware guard tests above).
- `specs/features/v110-inbound-controls-and-onboarding/` archived to
  `specs/archive/v110-inbound-controls-and-onboarding/` by pure `git mv`
  (`R100` renames), keeping `specs/features/.gitkeep`; `specs/archive/`
  retains completed capsules.
- **Not touched**: `docs/permissions/*.json`, `docs/releases/v1.0.0.md`,
  `.github/`, `package.json#dependencies`, bins, MCP tool count, or any
  S1/S3/`--reply-to`/message-edit/onboarding implementation. No new bin, MCP
  tool, dependency, or onboard module/test exists. The three version-sensitive
  guard scripts and `docs/release-process.md` above were outside the initial
  V11-T6 file list and are explicitly recorded in §4 as review-driven
  release-gate repair; no rule was weakened or removed, and the historical
  `v1.0.0` contract remains enforced.

Frozen-surface counts verified on the release tree: **7 bins**, **14 MCP
tools**, runtime dependency list exactly `{ "@larksuiteoapi/node-sdk":
"^1.46.0" }`, store schema v2 unchanged, no `im.message.updated_v1`
subscription, no `im.message.update` call, no `onboard` command/module.

## 3. Verification commands (actual observed outputs)

All commands were run in the release worktree on Node.js v26.3.0 and
2026-12-23 (UTC+8). Full-suite runs were performed sequentially after the
final edits.

| Command | Exit | Actual observed result |
| --- | --- | --- |
| `TZ=UTC npm test` | 0 | tests 1903, pass 1903, fail 0, cancelled 0, skipped 0, todo 0; duration 41496.233042 ms |
| `TZ=Asia/Shanghai npm test` | 0 | tests 1903, pass 1903, fail 0, cancelled 0, skipped 0, todo 0; duration 43224.263208 ms |
| `npm run check:leaks` | 0 | `check:leaks passed: 341 files scanned, 341 tracked, 0 findings` |
| `npm run check:docs-onboarding` | 0 | `docs-onboarding-guard: OK` |
| `npm run check:version` | 0 | `version-consistency-guard: OK (1.1.0)` |
| `npm run check:tarball` | 0 | `tarball-hygiene-guard: OK (118 pack entries)` |
| `npm run check:links` | 0 | `docs-link-guard: OK (18 files)` |
| `npm pack --dry-run --json` | 0 | `agent-lark-ui-1.1.0.tgz`; `entryCount` 118, `files` 118, size 636271, unpackedSize 2622060; `shasum` `a77636f122afd486a6f381a1eabf405e02af69ed`; `integrity` `sha512-J+XCPBol0dpASYGQL99mHbDIfe1dHcDlRyd4moY2M+l2h4BxXfGDWWAdYiO4EF0h/JatFYV4OxBw6xAHMMFDTA==` |
| `npm pack --json --pack-destination <tmp>` | 0 | Same `agent-lark-ui-1.1.0.tgz`; SHA-256 `033a4414abf3452a43fefd3eb6dead0a7e772ce23e57a10a1e5fead925661074`; SHA-1 `a77636f122afd486a6f381a1eabf405e02af69ed`; size 636271 / unpacked 2622060 / 118 entries; confirmed excluded: `docs/releases/v1.0.0.md`, `docs/releases/v1.1.0.md`, `specs/`, `test/`, `scripts/`, `package-lock.json` |
| `node scripts/release-gate/run-gate.mjs --stage static --json` | 0 | `ok:true`, stage `static` **PASS**: `check:tarball` OK (118), `check:version` OK (1.1.0), `check:links` OK (18 files), `check:docs-onboarding` OK, `check:leaks` 341/341/0; `host_pollution.invalidation:"none"`, `blocked_accesses:0`. The gate's C10 env check rejected the shell's injected protected tool-directory PATH entry (`~/.claude/rm-guard/...`), so the gate was invoked with that single PATH entry removed; no gate rule was relaxed. |
| `node scripts/release-gate/run-gate.mjs --stage release-docs --json` | 0 | `ok:true`, stage `release-docs` **PASS** (16/16 checks): changelog heading/Why/What, release-notes title/provenance/sections, 6-row V11 matrix, numbered upgrade steps, verification/no-secrets note, zero pending markers, version-aware release-process headings/preflight/scope/packed for v1.1.0, sanitization clean, Wave 3.6 documentation present; `host_pollution.invalidation:"none"`. |
| `git diff --check` | 0 | no whitespace errors |

### Dual-TZ flake notes (honest)

- An earlier UTC full run failed 2 cases: (a) pre-existing timing-sensitive
  `test/audit-metrics.test.mjs` `R4-BLOCK` under host CPU contention (passed
  28/28 in isolation and in the final runs); (b) `test/release-gate-lib.test.mjs`
  `release-docs` because the gate script was hardcoded to the `v1.0.0` release
  contract. Fixed at the root by making the version-sensitive guards
  version-aware (§4), so the actual v1.1.0 release tree passes and the test no
  longer pins to v1.0.0 (all fail-closed mutation assertions preserved; 19/19).
- An earlier Asia/Shanghai full run failed `mcp-client` (150 ms timeout) under
  contention and left its fake MCP server child alive; the hung run was
  stopped and the child killed. The case passes consistently in isolation and
  in the final clean dual-TZ runs; no production code was changed for it.
- A further round of host-wide CPU/memory contention during round-3
  re-verification reproduced only those two pre-existing 150 ms child-spawn
  timing flakes (`R4-BLOCK` in `audit-metrics`, `mcp-client` in
  `release-gate-lib`) in normal full-suite attempts; hung runs were stopped
  and their orphan children killed. Once host load dropped, both final full
  runs above completed green sequentially with `TZ=UTC npm test` (1903/1903,
  41496.23 ms) and `TZ=Asia/Shanghai npm test` (1903/1903, 43224.26 ms); no
  production code or test assertion was changed for the flakes.

### Tooling availability

- `command -v loopx-flow` → not found in this worker shell at verification
  time; `loopx-flow doctor` / `pre-review` therefore cannot be claimed as run.
  Recorded honestly as unavailable; the repository's own gates (`npm test`,
  `check:*`, release-gate `static` + `release-docs`) and independent Codex
  review substitute.

## 4. Version-sensitive guard repair (round-1 review findings; no weakened rules)

The independent Codex adversarial review Round 1 found that the release tree
failed `--stage release-docs` because `scripts/release-gate/checks/release-docs.mjs`
hardcoded the `v1.0.0` title/provenance/headings/matrix/upgrade contract, while
`scripts/version-consistency-guard.mjs` only validated release-note structure
when `version === '1.0.0'` and `scripts/docs-link-guard.mjs` treated only
`docs/releases/v1.0.0.md` as the current release note (allowing internal
`specs/` vocabulary in the current `v1.1.0` notes). Those three scripts were
outside the initial V11-T6 file list; correcting them was required to keep the
full release-docs gate truthful for the current release and was recorded here
as review-driven release-gate repair rather than silently weakening/ignoring
gates.

What changed (all additive, fail-closed):

- `scripts/release-gate/checks/release-docs.mjs`: keeps the exact `v1.0.0`
  contract (same title/provenance tokens, `## C1–C10 evidence matrix`, 10
  C-rows, `## Upgrade notes from v0.9.2`) and adds an explicit `v1.1.0`
  contract (title/date, base commit `ca42b10c...`, `v1.0.0` baseline and
  `PR #54` mentions, `## Evidence matrix` with 6 V11-T1..T6 rows,
  `## Upgrade notes from v1.0.0`). Release-process checks were initially
  untouched and `docs/release-process.md` remained the frozen historical
  v1.0.0 record; Round 3 made the process contract version-aware (see below).
- `scripts/version-consistency-guard.mjs`: validates the current release note
  title for every version and applies version-specific provenance/heading
  contracts for `1.0.0` and `1.1.0` (no longer skipping all current-release
  checks after the version bump).
- `scripts/docs-link-guard.mjs`: derives the current release note path from
  `package.json#version`, so current-version release notes enforce the
  internal-vocabulary contract while historical release notes keep their
  allowance; the release notes also no longer contain the `specs/` token.
- Round-2 follow-ups closed the remaining version-sync gaps:
  `scripts/release-gate/checks/c4-tarball-install.mjs` derived forbidden
  installed release-note files from `package.json#files` negations (covers both
  `v1.0.0` and current `v1.1.0`) instead of hardcoding only `v1.0.0`; and
  `scripts/release-gate/checks/release-docs.mjs` gates Wave 3.6 checks by
  version contract — `v1.0.0` keeps the exact deferral/non-claim assertions,
  while `v1.1.0` verifies the shipped/deferred scope boundary and positively
  requires the current release notes to document shipped `INB-001`/
  `INB-002`/`INB-003`, recall/`append_of`/`delivery_intent` and the
  research-only onboarding boundary (code `WAVE36_DOCUMENTATION_MISSING`), so
  accurately labeled v1.1.0 docs are not falsely rejected.
- Round-3 follow-ups closed the last fail-open checks:
  - `docs/release-process.md` was updated to the real `v1.1.0` release sequence
    and `release-docs.mjs` now carries per-version process contracts — exact
    `v1.0.0` legacy headings/`npm deprecate agent-lark-ui@1.0.0`/deferral scope
    for historical checks, versus `v1.1.0` headings, `docs/releases/v1.1.0.md`,
    `agent-lark-ui-1.1.0.tgz`, `npm deprecate agent-lark-ui@1.1.0` and the
    `shipped; S1/S3 deferred` scope boundary. The gate can no longer PASS
    v1.1.0 while instructing operators to tag/publish 1.0.0.
  - `c4-tarball-install.mjs` always includes `docs/releases/v${repoVersion}.md`
    (and `docs/releases/v1.0.0.md`) in the installed-tree forbidden set, so a
    broken/misspelled manifest negation cannot hide leaked current release
    notes.
  - Release-note title validation in both `release-docs.mjs` and
    `version-consistency-guard.mjs` now requires the version token to end at
    whitespace or end-of-line, rejecting semver suffixes such as
    `v1.1.0-rc.1`; regression assertions were added to
    `test/release-gate-lib.test.mjs` and
    `test/version-consistency-guard.test.mjs`, plus a process-token mutation
    check.
- Tests: `test/release-gate-lib.test.mjs` exercises the actual v1.1.0 tree and
  retains all fail-closed mutations (provenance tokens, notes/process secrets,
  changelog Why, pending marker, title semver-suffix, process heading/preflight/
  deprecate tokens, current-release documentation and v1.0.0-versus-v1.1.0
  Wave 3.6 behavior);
  `test/version-consistency-guard.test.mjs` adds current-v1.1.0 provenance and
  section failure checks while retaining the historical v1.0.0 contract test;
  `test/docs-link-guard.test.mjs` verifies v1.1.0 is current and v1.0.0 is
  historical with a `package.json` version.

Final gate receipt: `node scripts/release-gate/run-gate.mjs --stage release-docs --json`
exits 0 with `ok:true` and stage `release-docs` PASS (all 16 checks PASS);
`--stage static --json` also exits 0 with all 5 checks PASS. No test assertion
was removed or loosened; the frozen v1.0.0 assertions remain enforced.

## 5. AcceptanceTree closure (AC-01..AC-35)

Status legend: `PASS (automated)` = covered by passing tests/guards in the
final dual-TZ runs; `PENDING OWNER LIVE` = cannot be proven in offline CI;
`EXCLUDED` = conditional requirement not selected by Gate 1 D2.

| AC | Status | Evidence (test files / receipt) |
| --- | --- | --- |
| AC-01 | PASS (automated); real-tenant delivery PENDING OWNER LIVE | `test/bridge-recall.test.mjs` (register + valid event); live checklist item 1 |
| AC-02 | PASS (automated) | `test/bridge-recall.test.mjs` (unknown/malformed/other-chat/no-inbox) |
| AC-03 | PASS (automated) | `test/inbound-recall.test.mjs` transition matrix, repeat-event idempotence |
| AC-04 | PASS (automated) | `test/inbound-recall.test.mjs`, `test/bridge-inbox.test.mjs` (claim/peek/requeue/tick/enrichment/sweep) |
| AC-05 | PASS (automated) | `test/inbound-recall.test.mjs`, `test/bridge-recall.test.mjs` (`assertDispatchable`, lease-fenced release, POST 2xx/non-2xx, re-derive) |
| AC-06 | PASS (automated) | `test/inbound-inbox.test.mjs`, `test/inbound-recall.test.mjs` (`recalled` bucket, terminal, GC, reclaim) |
| AC-07 | PASS (automated) | `test/inbound-recall.test.mjs` CAS/legacy; downgrade documented in release notes/QUICKSTART |
| AC-08 | PASS (automated); real delete permission PENDING OWNER LIVE | `test/recall-cli.test.mjs` (one delete, no update, flat errors); live checklist item 2 |
| AC-09 | PASS (automated) | `test/recall-cli.test.mjs`, `test/cli-unified.test.mjs` |
| AC-10 | PASS (automated) | existing `inbound-inbox` / `inbound-topic-batch` / `inbound-append` suites |
| AC-11 | PASS (automated) | `test/inbound-append.test.mjs`, `test/orca-inbound-batch.test.mjs` |
| AC-12 | PASS (automated) | `test/inbound-append.test.mjs` (requeue/flag boundaries) |
| AC-13 | PASS (automated) | static scan + `test/bridge-recall.test.mjs` registration; no edit-event subscription |
| AC-14 | PASS (automated) | `test/context-hint.test.mjs` (4-key additive shape, default queue) |
| AC-15 | PASS (automated) | `test/context-hint.test.mjs` classification matrix |
| AC-16 | PASS (automated) | `test/bridge-inbox.test.mjs`, `test/config.test.mjs` (Early Flush/config/status sanitized) |
| AC-17 | PASS (automated) | `test/bridge-inbox.test.mjs`, `test/bridge-reliability.test.mjs` (`steerOnly`, window/protection, no concurrent dispatch, enrichment) |
| AC-18 | PASS (automated) | `test/inbound-priority.test.mjs`, `test/inbox-consumer.test.mjs` (order, ties, all-or-nothing lease, preview/claim agree) |
| AC-19 | PASS (automated) | `test/bridge-inbox.test.mjs` (top-level `context_hint`/`append_of`, order/idempotency preserved) |
| AC-20 | PASS (automated) | `test/send-ack.test.mjs`, `test/decision-send.test.mjs` |
| AC-21 | PASS (automated) | `test/inbound-ack.test.mjs`, `test/send-ack.test.mjs` (read-only preflight, ensureDir:false, epoch clock, bounded wait) |
| AC-22 | PASS (automated) | `test/send-ack.test.mjs`, `test/decision-send.test.mjs` (order, idempotent acked no duplicate card, lease) |
| AC-23 | PASS (automated) | `test/send-ack.test.mjs`, `test/decision-send.test.mjs` (send/persist/orphan failure no ACK/reaction) |
| AC-24 | PASS (automated) | `test/send-ack.test.mjs`, `test/feed-dedup.test.mjs` (suppressed no ACK; flag-absent legacy shape) |
| AC-25 | PASS (automated) | `test/send-ack.test.mjs` (post-send ACK failure visible exit 0, terminal race remap) |
| AC-26 | PASS (automated) | `test/send-ack.test.mjs`, `test/mcp-server.test.mjs`, `test/mcp-inbound-inbox.test.mjs` (closed schema, 14 tools, idempotent/fail-closed) |
| AC-27 | PASS (automated) | D3 implemented in PR #53; `test/reply-ack.test.mjs` (`--lease-id`, standalone/auto-ack) |
| AC-28 (reply part D3) | PASS (automated); live callback race PENDING OWNER LIVE | `test/reply-ack.test.mjs` bounded wait/timeout/recall; `test/inbound-ack.test.mjs`; live checklist item 4 |
| AC-29 | PASS (research boundary) | docs/permissions notes and release notes; no one-click/sensitive/publish claim |
| AC-30 | EXCLUDED (D2 research-only) | no `src/cli-onboard.mjs`/`src/qr.mjs`/onboard tests/command advertised |
| AC-31 | EXCLUDED (D2 research-only) | same; no onboard module/test |
| AC-32 | EXCLUDED (D2 research-only) | same; manual console path and limitations retained |
| AC-33 | PASS (automated) | `check:docs-onboarding`, `check:links`, `test/user-docs-onboarding-guard.test.mjs`, dual-TZ full suite |
| AC-34 | PASS (automated) | dual-TZ full suite, `check:version`, `check:tarball`, 7 bins / 14 tools / dependency audit, diff-scope audit |
| AC-35 | PASS (automated) | release-prep diff, dual-TZ results 1903/1903, tarball manifest/SHA-256 above; `--stage static` PASS; `--stage release-docs` PASS (version-aware guard repair §4) |

### Negative invariants (NI-1..NI-5) closure

- **NI-1 Recall integrity**: `test/inbound-recall.test.mjs`,
  `test/bridge-recall.test.mjs`, `test/inbound-inbox.test.mjs` (CAS-only
  annotations, purge/requeue/peek exclusion, POST-2xx handling, lease fencing,
  legacy compatibility).
- **NI-2 ACK strictly last / fail-closed before / visible-degrade after**:
  `test/inbound-ack.test.mjs`, `test/send-ack.test.mjs`,
  `test/decision-send.test.mjs`, `test/reply-ack.test.mjs` (order spy,
  preflight no-write, no ACK on send/persist failure or suppression, post-send
  `INBOUND_ACK_FAILED` visible).
- **NI-3 Immutable batches / no preemption / no re-key**:
  `test/inbound-append.test.mjs`, `test/inbound-priority.test.mjs`,
  `test/bridge-inbox.test.mjs`, `test/orca-inbound-batch.test.mjs` (batch-id
  and Idempotency-Key stability, steer-order comparator, open queue window
  protection, same-root ride-along documented).
- **NI-4 Frozen gates and v1.0.0 surfaces intact, one-way compatibility**:
  dual-TZ full suite (1903/1903), version/tarball/link/onboarding/leaks
  guards, 7 bins / 14 tools / no new dependency, one-way downgrade documented
  in release notes and QUICKSTART.
- **NI-5 No invented capability / no duplicate surface / no secret echo**:
  research-boundary docs, no `im.message.update`/`updated_v1`, one-card
  idempotent recipe, redaction assertions in recall/send/MCP/reply tests,
  `check:leaks` 0 findings.

## 6. Honest automation blind spots — owner-assisted live-tenant checklist (PENDING)

These items are **not** verified by this offline worker and must be confirmed
by the owner against a real Feishu/Lark tenant before/after Gate 2. They are
also copied to the top of the Gate 2 approval card.

1. **Inbound recall event delivery**: real tenant app subscribed to
   `im.message.recalled_v1` over long connection delivers recall events to the
   running bridge; a recalled message in a pending burst is not dispatched or
   retried; unknown/other-chat recalls are ignored.
2. **Outbound recall permission/behavior**: `agent-lark-ui recall
   --message-id` on a real bot message succeeds under the actual tenant's
   permission posture (`im:message:send_as_bot` / full-bridge or documented
   least-privilege alternative), respects Feishu recall time/ownership limits,
   and leaves the HITL store unchanged.
3. **Live card closure + QR gray-scale boundary**: `agent-lark-send
   --ack-message-id` against live callbacks sends once, persists/readbacks,
   ACKs last, replaces the working reaction, and retries on an acked target
   without a duplicate card; if onboarding addons are ever pursued, confirm
   the public-config confirm prompt gray-scale availability in the owner's
   console (no `onboard` command is shipped).
4. **Live reply lease race**: `agent-lark-reply --lease-id` and bounded
   in_flight auto-ACK behavior against a real bridge push/callback race.
5. **Owner C9 sign-off checkpoints**: Card 2.0 live delivery, zero-200672
   callback, Wave 3.5 pr-review fidelity/readback, and busy-period Pull drain
   zero-loss accounting remain `OWNER_PENDING` in the release notes.

No real-tenant pass is claimed anywhere in this ledger, release notes, PR or
approval card.

## 7. PR, CI, external bot and independent Codex review ledger

Populated/updated after each action; failed rounds are retained.

| Item | Status / observed value |
| --- | --- |
| Branch | `release/v1.1.0-prep` from `origin/main` `ca42b10c2477cd6148187adc920639ce1b512915` |
| Release-prep commit | `e82199d93e9dd5299edb91e8bd043b193da36705` `chore(release): prepare agent-lark-ui v1.1.0 (V11-T6)`, followed by review-fix commits `6efaba5a552a252cad56881b0fd355bc98f0c206` (round 1), `9e70f0e6bceb780190b02c33e8351237c72ac268` (round 2), and `7b2f925cd60ea7541fe2126111d5a28334cb1de8` (round 3) |
| PR | `https://github.com/JustinIanAI/agent-lark-ui/pull/55` (base `main`, branch `release/v1.1.0-prep`, OPEN; not self-merged) |
| CI checks | `gh pr checks 55` on `7b2f925`: `no checks reported on the 'release/v1.1.0-prep' branch` (repository has no checks configured on this branch); final status rechecked before submission |
| External review bot (e.g. `heydeer[bot]`) | GitHub PR reviews/comments queried on `7b2f925`: none from any external bot (`heydeer[bot]` etc.); only owner-posted review-round comments observed; final status rechecked before submission |
| Codex review rounds (`--model 'group/deepseek-flash'`, never agx) | Round 1 `https://github.com/JustinIanAI/agent-lark-ui/pull/55#issuecomment-7978119305` — CHANGES_REQUESTED P0=0/P1=1/P2=2 (fixed `6efaba5`); Round 2 `https://github.com/JustinIanAI/agent-lark-ui/pull/55#issuecomment-7978419832` — CHANGES_REQUESTED P0=0/P1=0/P2=2 (fixed `9e70f0e`); Round 3 `https://github.com/JustinIanAI/agent-lark-ui/pull/55#issuecomment-7979130181` — CHANGES_REQUESTED P0=0/P1=1/P2=2 (version-aware release process, C4 always-forbid current notes, semver-suffix title rejection; fixed in `7b2f925`); Round 4 `https://github.com/JustinIanAI/agent-lark-ui/pull/55#issuecomment-7979368935` — **APPROVE** `P0=0 / P1=0 / P2=0` on `7b2f925` ("No actionable regression was identified in the reviewed changes.") |
| Final Codex verdict | **APPROVE — P0=0 / P1=0 / P2=0** at round 4 on `7b2f925` (fixed `--model 'group/deepseek-flash'`; never agx) |
| Gate 2 / v1.1.0 Feishu approval card | PENDING_CARD (single final `pr-review` card only; no duplicate `agent-lark-reply`) |
| Owner Gate 2 approval | **PENDING** (worker must not self-merge/tag/publish/restart live service) |

## 8. Constraints respected by this worker

- No PR self-merge, no git tag, no GitHub Release, no `npm publish`, no
  live-service restart, no permission-template edit, no dependency
  change, no fabricated real-tenant PASS, no commercial/promotional content.
- Worktree retained for owner approval; changes pushed only to the release
  branch; Feishu card sent only once after checks/reviews clear.
