# 05 — Phase 0 Evidence Ledger

- **Feature**: `wave4-v1-release-gate-and-npm-publish` (Wave 4, Item #66 — v1.0.0 Release Gate & First npm publish, Slice C C1–C10)
- **Phase**: Phase 0 — Contract Capsule (DRAFT; Gate 1 review and Wave 3.6 Decision Checkpoint pending)
- **Base commit**: `2453be2e38435d1611daec7ff0c84590404a71ae` (`origin/main`, `v0.9.2`)
- **Work branch**: `JustinIanAI/wave4-v1-phase0-contract`
- **Worktree**: isolated worktree of `JustinIanAI/agent-lark-ui`
- **Date**: 2026-12-21
- **Revision**: Round 4 (addresses Codex Round 3 independent adversarial re-review of `5e5feeea37f7c05e1390616e6a0b00b33637ce06`, review id `6442201233`, P0=0 / P1=1 / P2=1; Round 2 review id `6441539705`; Round 1 review id `6440404856`)
- **Contract hash (SHA-256 of frozen `04-contract.md`)**:
  `9138a4335e258170df194df0e5ff4f2b4accdc1a6c47ded693dada53796e81ef`

## 1. Deliverables (exactly six files, all under the feature directory)

| File | Bytes | Role |
| --- | --- | --- |
| `00-context.md` | 37339 | Why Wave 4 exists, grounded baseline map at `2453be2`, C1–C10 + release overview, locked constraints, out-of-scope, dependency order, traceability index |
| `01-decisions.md` | 88501 | Frozen ADRs `ADR-W4-001`–`ADR-W4-014` (C1–C10, release gate, Wave 3.6 deferral) |
| `02-design.md` | 86212 | Implementation blueprint: shared gate library, C1–C10 checks, guard algorithms, release artifact schemas, compatibility matrix, stage map |
| `03-tasks.md` | 45848 | Planned tasks `W4-T1`–`W4-T12`, per-task steps/tests/definition of done |
| `04-contract.md` | 95511 | Requirements `REQ-W4-001`–`REQ-W4-032`, acceptance matrix `AC-01`–`AC-35`, verification plan, closed allowed write scope, Gate 1 Decision Checkpoint |
| `05-evidence.md` | (this file) | Evidence ledger |

No file outside `specs/features/wave4-v1-release-gate-and-npm-publish/` is
modified on the branch relative to `2453be2`. `git diff --name-only
origin/main...HEAD` lists exactly these six paths. `package.json#version`
and `package-lock.json` remain `0.9.2`.

## 2. Baseline grounding

All capsule statements about existing code were verified against
`origin/main` at `2453be2` (`v0.9.2`) in this worktree, including:

- `package.json` (metadata, 7 `bin` entries, 2 `exports`, 9-entry `files`,
  dependency set — only `@larksuiteoapi/node-sdk ^1.46.0`, no
  `devDependencies` — and 7 baseline scripts), `package-lock.json`
  (lockfileVersion 3, root `version` and `packages[""].version` `0.9.2`,
  root `bin`), `bin/*.mjs` (modes `0755`, shebang, version delegation), and
  `src/cli-meta.mjs`.
- `src/mcp-server.mjs` (`MCP_SERVER_VERSION` literal at line 140,
  `initialize` payload, 14 tool definitions/handlers, `toolResult`,
  `INVALID_TOOL_ARGUMENTS`, `get_decision_metrics`, `wait_for_decision`,
  inbox tool handlers, `send_decision_card` dry-run preview and live
  payload, `INBOX_NOT_CONFIGURED` envelope), `src/mcp-wait.mjs` (timeout /
  NOT_FOUND / terminal payloads), `src/mcp-cli.mjs`.
- `src/adapters/webhook.mjs:415` dynamic `agent-lark-ui/${readPackageVersion({ packageRoot })}`
  User-Agent.
- `src/cli.mjs`, `src/cli-init.mjs` (0600/0700, `ENV_FILE_EXISTS`,
  `--dry-run`, `--force`, no secret echo), `src/cli-doctor.mjs` (9 check
  names/order, `store_writable` via `accessSync`, zero writes),
  `src/cli-setup.mjs` (client defaults, canonical TOML/JSON, skill copy,
  `already_configured`, JSON fields, default command
  `path.resolve(packageRoot, 'bin', 'agent-lark-mcp.mjs')`),
  `src/cli-inbox.mjs`, `src/config.mjs`, `src/decision-send.mjs` (usage
  flags `--request`, `--template`, `--schema`, `--list-templates`,
  `--blocks-schema`, `--dry-run`, `--json`, `--store`, `--outbox-status`,
  `--metrics`), `src/reply.mjs`, `src/table-send.mjs`,
  `src/image-send.mjs`, `src/hitl-store.mjs`, `src/audit-metrics.mjs`,
  `src/inbound-inbox.mjs`, `src/bridge.mjs` (`dispatchChat` claims batches
  via `inbox.claimBatch`, forwards the webhook, calls `markDispatched`,
  and never acks; claim CAS is all-or-nothing), `src/index.mjs`.
- `scripts/check-leaks.mjs` (fragment-composed forbidden patterns,
  tracked/untracked scan, `.env.example` exception) and
  `scripts/user-docs-onboarding-guard.mjs` (910 lines; 22 exact baseline
  rule IDs across R1–R7: 4 `R1_*`, 6 `R2_*`, 6 `R3_*`, 3 `R4_*`,
  `R5_PACKAGING`, `R6_VERSION_DRIFT`, `R7_NPM_SCRIPT`; `R2_LIMITATIONS_MISSING`
  covers both missing tokens and missing/stale limitations heading; there is
  no `R2_LIMITATIONS_HEADING` or `R4_STALE_VERSION` rule; `LIMITATION_TOKENS`
  has 9 entries, `ONBOARDING_PHRASES` has 5 entries including the
  unpublished-era phrase `not yet published on the npm registry`;
  `extractLimitationsSection` includes the heading line in the extracted
  slice, so a dynamic `v${version}` heading satisfies the version token;
  baseline `TARBALL_BASE`, R5/R7 rules).
- `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`,
  `docs/AGENT-ONBOARDING.md`, `docs/protocol.md`, `docs/card-previews.md`,
  `docs/releases/v0.6.0.md`–`v0.9.2.md`, `CHANGELOG.md`,
  `skills/agent-lark-ui/SKILL.md` and 9 `references/*.json`, `examples/`
  (17 files), `.env.example`, `.gitignore`.
- `test/cli-unified.test.mjs`, `test/cli-onboarding.test.mjs`,
  `test/cli-setup.test.mjs`, `test/mcp-inbound-inbox.test.mjs`,
  `test/mcp-server.test.mjs`, `test/mcp-wait-for-decision.test.mjs`,
  `test/user-docs-onboarding-guard.test.mjs`,
  `test/security-external-template.test.mjs`, `test/skill-drift.test.mjs`,
  and the seven test files containing literal `0.9.2` — 17 occurrences in
  total: `cli-unified` 3, `mcp-inbound-inbox` 1, `cli-config-precedence` 1,
  `user-docs-onboarding-guard` 5, `cli-setup` 1, `cli-onboarding` 2,
  `security-external-template` 4. `test/cli-setup.test.mjs:47` fixture
  version is not asserted by its `mcp_command` checks.
- `docs/middleware-architecture-and-v1-roadmap.md` does not exist in the
  working tree, `origin/main`, or any git history
  (`git log --all -- docs/middleware-architecture-and-v1-roadmap.md`
  empty); noted in `00-context.md` and scoped out.
- Baseline relative markdown link scan over the 7 user doc/skill files:
  36 relative links, 0 broken; README internal-vocab scan
  (`ADR-`, `REQ-`, `specs/`, `LoopX`, `Phase 0`, `Gate 1`, `W35-`): 0
  matches.
- Local Codex CLI probe with throwaway `CODEX_HOME`/`HOME` (no host config
  access): `codex mcp --help` lists `list`/`get`/`add`/`remove`/`login`/
  `logout`; `codex mcp list --json` on a temp config containing
  `[mcp_servers.agent-lark-ui]` returns one entry with
  `transport.type: 'stdio'`, `command`, `args: []`,
  `env.AGENT_ENV_FILE`; `codex mcp get agent-lark-ui --json` returns the
  same transport; `codex mcp list --json` with empty temp `CODEX_HOME`
  returns `[]`. A preload probe confirmed `npm` is a Node.js program and
  honors `NODE_OPTIONS=--require`, while the observed `codex` binary is a
  native Rust executable that does not load Node preloads; C10 therefore
  relies on sandbox isolation for `codex` and the preload guard for `npm`.

### 2.1 Round 2 baseline experiments (actual observed outputs)

- **Doctor CLI contracts** (sandboxed temp HOME/store, explicit env file):
  - Missing explicit env file path: exit `2`, empty stdout, stderr
    `agent-lark-ui doctor: Env file not found: <path>\n`; no JSON and no
    checks array.
  - Existing empty env file: exit `1`, JSON keys
    `ok,version,env_file,store_path,checks` with `ok:false` and exactly 9
    checks in order: `node_version:ok`, `package_version:ok`,
    `env_file:ok`, `app_id:fail`, `app_secret:fail`,
    `chat_id_default:warn`, `hitl_store:warn`, `store_writable:ok`,
    `webhook_url:warn`; no `token_probe`; zero writes.
  - Sentinel env file with valid-shaped credentials: exit `0`, `ok:true`,
    same keys/order, `app_id:ok`, `app_secret:ok`, `chat_id_default:ok`,
    `hitl_store:warn`, `webhook_url:ok`; no `token_probe`; zero writes.
- **C5 CLI shapes** (sandboxed, `--dry-run --json`):
  - `--list-templates --json` → `{ok:true, templates:[8 built-ins]}`.
  - `--blocks-schema` → bare JSON Schema (top-level keys `$schema`, `$id`,
    `title`, `description`, `type`, `maxItems`, `items`, `$defs`), no `ok`
    envelope.
  - `--template pr-review --schema` → bare `{template, schema_version,
    json_schema, minimal_example}` with `schema_version:'1.0'`.
  - Template dry-runs (`pr-review`; `release-approval` requires
    `--template`) → keys `ok, dry_run, request_id, card_schema, template,
    blocks, card`, `card_schema:'2.0'`, `card.schema:'2.0'`, no
    `message_id`.
  - Raw template input passed without `--template release-approval` → exit
    `2` with raw request validation error on stderr; raw invalid
    `DecisionRequest` → exit `2`, stderr only, no JSON.
  - Template validation failure (`--template pr-review` with a temp input
    missing required evidence) → exit `2`, stdout `{ok:false,
    code:'MISSING_REQUIRED_EVIDENCE', template:'pr-review', missing:[{field,
    why, hint}, ...]}`, stderr `agent-lark-send: template "pr-review"
    validation failed (MISSING_REQUIRED_EVIDENCE).`.
  - Reply dry-run → keys `ok, dry_run, target, format, chunks, warnings,
    card_schema, payloads`, `target:null`, `format:'card'`, `chunks:1`,
    `payloads[0].msg_type:'interactive'`.
  - Table dry-run → keys `ok, dry_run, mode, requested_mode, table, target,
    card_schema, card, message`, `mode:'native_table'`,
    `requested_mode:'auto'`.
- **C10 sandbox env probe**: `npm` child honored `NODE_OPTIONS=--require`
  from the sandbox env; `codex` native binary did not.
- **Pack negation and determinism**: a temp package with
  `"files":["docs","!docs/releases/v1.0.0.md"]` excluded the named file
  from `npm pack --dry-run --json`; two baseline `npm pack` runs produced
  byte-identical `.tgz` (SHA-256
  `a541db870755350c877c467b8395f09b21aa0c7d0ea7028af40312e92074749b`).
- **Onboarding guard baseline arrays**: `LIMITATION_TOKENS` 9 entries,
  `ONBOARDING_PHRASES` 5 entries; all four unpublished-era phrases
  (`not yet published on the npm registry`, `registry install is planned`,
  `registry installation is planned`, `not on npm yet`) appear in the
  baseline README / QUICKSTART / INTEGRATIONS / AGENT-ONBOARDING docs; both
  README and QUICKSTART limitations sections contain every remaining
  baseline token except the version token, which becomes dynamic
  `v${version}` in the final plan; neither baseline limitations section
  contains install-copy tokens such as `npm install -g agent-lark-ui`.
- **MCP probes** (in-process against baseline modules):
  - `send_decision_card` canonical input property is `input` (`request`
    is an alias only); invalid `{template:'pr-review', input:{},
    dry_run:true}` returns `isError:true` with keys
    `ok, code, template, missing`, `code:'MISSING_REQUIRED_EVIDENCE'`, and
    non-empty `missing` (5 entries in the probe, each
    `{field, why, hint}`).
  - `wait_for_decision` terminal seed via `normalizeDecisionRequest({
    request_id:'req_gate_resolved', source_bot:'release-gate',
    kind:'approval', title:'Gate', summary:'Resolved seed' })`,
    `store.register(req, {})`, then `store.resolve('req_gate_resolved', {
    choice_id:'approve', choice_label:'Approve', input_text:'',
    operator_id:'ou_gate_sentinel',
    resolved_at:'2026-12-21T00:00:00.000Z',
    event_id:'evt_gate_sentinel' })` with
    `new HitlRequestStore({ filePath })`; calling `wait_for_decision` with
    `timeout_ms:0` returns `ok:true`, `found:true`, `timed_out:false`,
    `expired:false`, `status:'resolved'`, `decision_resolved:true`,
    `resolution.choice_id:'approve'`.
  - Inbound inbox fixture via `createInboundInbox({ dir, now:()=>t0,
    ackTimeoutMs:60000, scrubber:t=>String(t) })`: two chats
    `oc_gate_sentinel_0001`/`om_gate_0001` and
    `oc_gate_sentinel_0002`/`om_gate_0002`, each `enqueue(record)` →
    `claimEnrichment(id,{at:t0})` → `completeEnrichment(id,{text,at:t0})`.
    Default `batchByRoot=false`; `peek_inbound_inbox` returns
    `total_batches:2`, each batch `claimable:true`, `state:'received'`,
    singleton `message_ids`, `message_count:1`; `claim_inbound_batch`
    with limit 1 claims one chat with a lease; a wrong-lease ack while
    `in_flight` returns `isError:true`, `ok:false`, `acked:[]`,
    `in_flight:['om_gate_0001']`, `errors:[{message_id:'om_gate_0001',
    code:'INBOX_LEASE_MISMATCH'}]`, and leaves state/bytes unchanged; the
    correct-lease ack returns `ok:true`, `acked:['om_gate_0001']`; a re-ack
    without lease returns `ok:true`, `acked:[]`,
    `already_acked:['om_gate_0001']`, `errors:[]`; the second chat is
    claimed and acked; final peek reports `total_batches:0`; invalid
    `peek {limit:0}` returns `isError:true`, `ok:false`,
    `code:'INVALID_TOOL_ARGUMENTS'`, `tool:'peek_inbound_inbox'`,
    `errors:[{path:'arguments.limit', why:'must be an integer between 1 and
    500'}]`; claim bounds are 1..50; ack envelope keys are
    `ok,acked,already_acked,received,in_flight,dead_letter,unknown,errors`
    plus `mode:'ack'`, `configured:true`.
- **v0.9.2 pack baseline**: `npm pack --dry-run --json` → `name:
  agent-lark-ui`, `version: 0.9.2`, `filename: agent-lark-ui-0.9.2.tgz`,
  `entryCount: 115`, `filesLen: 115`, `size: 591451`, `unpackedSize:
  2442693`, `shasum: 690f992d7584ecddb3ed75d4a31ed9d7e15c6ede`,
  `integrity:
  sha512-1Jr4CU7K90Q82DzzT+KCjpHsHJ3NUHWtWzY0Keh24vQV+z2VkqCKUOEsappf0F+l5EK1qUhA5r3qyz1TUrMQw==`;
  0 entries under `specs/`, `test/`, or `scripts/`. The final plan's
  10-entry `files` array adds `"!docs/releases/v1.0.0.md"` to the 9
  baseline entries and pins `entryCount === files.length && files.length >
  0` (`PACK_ENTRY_COUNT_MISMATCH`), not a hard-coded number: baseline 115
  entries, 116 after W4-T11 adds `docs/release-process.md`.

### 2.2 Round 3 baseline experiment — Node fs surface (actual observed output)

- **Node v26.3.0 `fs`/`fs.promises` runtime reflection** (`node
  --input-type=module -e ...` enumerating `Object.keys(fs)` and
  `Object.keys(fs.promises)`):
  - `fs` has 102 function exports: 69 path-keyed functions (all present),
    2 `.native` aliases (`fs.realpath.native`, `fs.realpathSync.native`;
    `fs.promises.realpath.native` is `undefined`), and 33 non-path functions;
    non-function keys are `constants` and `promises`.
  - The 33 non-path functions are `close`/`closeSync`, `fchown`/`fchownSync`,
    `fchmod`/`fchmodSync`, `fdatasync`/`fdatasyncSync`, `fstat`/`fstatSync`,
    `fsync`/`fsyncSync`, `ftruncate`/`ftruncateSync`, `futimes`/`futimesSync`,
    `read`/`readSync`, `readv`/`readvSync`, `write`/`writeSync`,
    `writev`/`writevSync`, `Dirent`, `Stats`, `ReadStream`, `WriteStream`,
    `FileReadStream`, `FileWriteStream`, `Utf8Stream`, `_toUnixTimestamp`,
    `Dir`.
  - `fs.promises` has 32 function exports, all path-keyed (all present);
    non-function key is `constants`.
  - All 69 path-keyed `fs` names in the frozen table are present
    (`pathFsMissing: []`), and all 32 `fs.promises` names are present
    (`pathFspMissing: []`). These counts and the frozen allowlist are
    recorded in `ADR-W4-012`, `REQ-W4-023`, `AC-24`, `02-design.md` §2.5,
    and `03-tasks.md` W4-T1/W4-T10 with runtime parity failure code
    `C10_HOST_GUARD_SURFACE_DRIFT`.
  - Required negative host-guard tests include `fs.lutimesSync` /
    `fs.promises.lutimes`, `fs.openAsBlob`, `fs.statfsSync`,
    `fs.watch`/`fs.watchFile`/`fs.unwatchFile`, `fs.exists`/`fs.existsSync`,
    `fs.mkdtempDisposableSync` (when present), `.native` aliases, and
    Buffer/URL path inputs, plus the runtime parity reflection itself.

### 2.3 Round 4 baseline experiment — Node glob pattern behavior (actual observed output)

- **Node v26.3.0 glob probes in synthetic temp dirs** (an `allowed/`
  directory and a sibling `protected/` directory, each holding one `.txt`
  file; no real host paths recorded):
  - `fs.globSync(['*.txt'], { cwd: allowed })` accepted a `string[]`
    pattern and returned the allowed match.
  - Absolute brace alternatives (`{<allowed>/*,<protected>/*}`) returned
    matches from both the allowed and protected branches.
  - Relative brace alternatives (`{<allowed>/*,../protected/*}` with
    `cwd: allowed`) returned matches from both branches, including the
    protected sibling.
  - `fs.globSync('**/../protected/*', { cwd: allowed })` returned the
    protected sibling's match.
  - Positive `fs.globSync('**/*.txt', { cwd: allowed })` returned only the
    allowed match.
- These observations ground the dedicated frozen glob safety rule added in
  `ADR-W4-012`, `REQ-W4-023`, `AC-24`, `02-design.md` §2.5/§12,
  `03-tasks.md` W4-T1/W4-T10, and `00-context.md`: `string | string[]`
  with every element validated; strict `options.cwd` base validation;
  full bounded brace expansion (`GLOB_BRACE_MAX_ALTERNATIVES = 256`) and
  rejection of absolute patterns, `\`/NUL, any `..` segment in any branch
  (including `**/../protected/*`), unsupported wildcard syntax, and
  invalid `options.exclude`; bounded `lstat` pre-scan of base
  (`GLOB_PRESCAN_MAX_ENTRIES = 4096`, `GLOB_PRESCAN_MAX_DEPTH = 8`)
  blocking sandbox symlinks resolving into protected roots before original
  invocation; post-match canonical checks before return/callback/iterator
  yield with `GATE_HOST_ACCESS_BLOCKED` and `{ api, path, ts }` log.

## 3. Phase 0 verification outputs

All commands were run in this worktree after the Round 4 capsule edits;
outputs are actual.

| Check | Command | Result |
| --- | --- | --- |
| Base alignment | `git rev-parse origin/main`; `git branch --show-current` | `origin/main` = `2453be2e38435d1611daec7ff0c84590404a71ae`; branch `JustinIanAI/wave4-v1-phase0-contract` |
| Tests (UTC) | `TZ=UTC npm test` | exit 0; `tests 1661`, `pass 1661`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, duration `38824.8635 ms` |
| Tests (Asia/Shanghai) | `TZ=Asia/Shanghai npm test` | exit 0; `tests 1661`, `pass 1661`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, duration `43250.202958 ms` |
| Docs onboarding guard | `npm run check:docs-onboarding` | `docs-onboarding-guard: OK` |
| Leak guard | `npm run check:leaks` | `check:leaks passed: 291 files scanned, 291 tracked, 0 findings` (includes all six capsule files) |
| Package tarball | `npm pack --dry-run --json` | `name: agent-lark-ui`, `version: 0.9.2`, `filename: agent-lark-ui-0.9.2.tgz`, `entryCount: 115`, `filesLen: 115`, `size: 591451`, `unpackedSize: 2442693`, `shasum: 690f992d7584ecddb3ed75d4a31ed9d7e15c6ede`, `integrity: sha512-1Jr4CU7K90Q82DzzT+KCjpHsHJ3NUHWtWzY0Keh24vQV+z2VkqCKUOEsappf0F+l5EK1qUhA5r3qyz1TUrMQw==`; `specs/`, `test/`, `scripts/`, `docs/releases/v1.0.0.md`, `docs/release-process.md` entries: 0 |
| Contract hash | `shasum -a 256 specs/features/wave4-v1-release-gate-and-npm-publish/04-contract.md` | `9138a4335e258170df194df0e5ff4f2b4accdc1a6c47ded693dada53796e81ef` |
| Test literal count | `grep -RIno '0\.9\.2' test \| wc -l` | `17` across 7 files (breakdown in §2) |
| Restricted-vocabulary / host-path scan | case-insensitive grep over the six capsule files for out-of-scope terms, host paths, and forbidden literals | 0 findings (one benign `/private/` substring in the existing `devDeps/private/publishConfig` phrase; `check:leaks` 0 findings) |
| Scope-content review | manual read-through of the six capsule files for content outside the technical release scope | 0 findings |
| Phase 0 scope | `git diff --name-only origin/main...HEAD` | exactly the six paths under `specs/features/wave4-v1-release-gate-and-npm-publish/`; zero changes to `src/`, `bin/`, `test/`, `scripts/`, `package.json`, `package-lock.json`, `docs/`, `skills/`, `examples/`, `.env.example` |

Note: both Round 4 final test runs passed cleanly (1661/1661 under
`TZ=UTC` and `TZ=Asia/Shanghai`); no test or product code was changed in
Phase 0.

## 4. Round 1 review resolution ledger

Round 1 reviewed HEAD `238ef0ac2c50b11f26db0caa33f8bf2f4e4f4b05` at base
`2453be2e38435d1611daec7ff0c84590404a71ae` and returned REQUEST_CHANGES
(P0=1 / P1=9 / P2=4). Every finding was addressed below across the
capsule; Round 2 confirmed 13 of these 14 items resolved and re-raised
original P1-9 as residual Round 2 P1-1 (§5), which was completed in the
next pass and whose residual glob-pattern gap was fixed in Round 4 (§6).
No source, test, script, package, or user-doc file was changed.

### P0

- **P0-1 — C9-signed tarball vs published tarball; packed self-hash loop.**
  Resolved with one fixed-point-free artifact model: the 10-entry
  `package.json#files` adds `"!docs/releases/v1.0.0.md"`, so release notes
  and mutable evidence never enter the npm tarball. `H1` is the Phase 1
  source HEAD after W4-T12; C9 signs the tarball packed from `H1`. `H2` is
  a docs-only commit touching only `docs/releases/v1.0.0.md`; a fresh pack
  from `H2` must be byte-identical to the `H1` tarball (same SHA-256, size,
  and integrity), eliminating the self-hash loop. Human Gate 2 records and
  approves `H1`, `H2`, the `H2` tree SHA, and the approved tarball SHA-256;
  the operator re-verifies fresh-pack equality before publishing those
  exact bytes under the annotated tag whose tree equals `H2`.
  `c9-evidence` checks the published tarball against the C9-approved
  artifact with fresh-pack verification
  (`C9_PUBLISH_TARBALL_MISMATCH`, `C9_TARBALL_SHA_MISMATCH`,
  `C9_DELTA_SCOPE_INVALID`, `C9_COMMIT_MISMATCH`, `C9_EVIDENCE_PENDING`,
  `C9_EVIDENCE_SANITIZATION`). All either/or wording was removed from
  W4-T12, `ADR-W4-003`/`011`/`013`, `REQ-W4-022`/`025`/`026`/`027`,
  `AC-23`/`AC-26`–`AC-29`, `02-design.md` §11/§13, `03-tasks.md`
  W4-T10–T12, and `00-context.md` §6.
- **P1-1 — C6 missing explicit env file contract.** Resolved by freezing
  the three observed doctor contracts in `ADR-W4-008`, `REQ-W4-029`,
  `AC-15`, `02-design.md` §8, `03-tasks.md` W4-T8, and `00-context.md`:
  missing explicit env file → exit `2`, stderr only, no JSON; existing
  empty env file → exit `1`, JSON `ok:false` with exactly the 9 checks in
  baseline order (presence-only `app_id`/`app_secret` failures, no
  `token_probe`, zero writes); sentinel env file → exit `0`, `ok:true`,
  same 9-check shape. No out-of-scope doctor change is required.
- **P1-2 — C5 release-approval raw-request invocation.** Resolved in
  `ADR-W4-007`, `REQ-W4-019`, `AC-13`, `02-design.md` §9, and
  `03-tasks.md` W4-T7: the command is
  `agent-lark-send --template release-approval --request examples/release-approval-request.json --dry-run --json`,
  with the observed template dry-run JSON shape (`ok, dry_run,
  request_id, card_schema, template, blocks, card`; `card_schema:'2.0'`,
  `card.schema:'2.0'`; no `message_id`). The raw-request error path was
  separated as exit `2`, stderr-only.
- **P1-3 — C5 CLI shapes not emitted by baseline.** Resolved in
  `ADR-W4-007`, `REQ-W4-019`, `AC-13`, `02-design.md` §9, and
  `03-tasks.md` W4-T7: `--blocks-schema` returns the bare JSON Schema
  (`$schema`, `$id`, `title`, `description`, `type`, `maxItems`, `items`,
  `$defs`) with no `ok` envelope (the `{ok:true, blocks_schema}` envelope
  is asserted only for MCP `get_ui_blocks_schema`); template schema
  returns bare `{template, schema_version, json_schema, minimal_example}`;
  template validation is explicitly template-based and asserts exit `2`
  plus `{ok:false, code:'MISSING_REQUIRED_EVIDENCE', template,
  missing:[{field, why, hint}, ...]}`; the contradictory raw
  `DecisionRequest` structured-JSON assertion was removed.
- **P1-4 — C7 Session B impossible fixture.** Resolved in `ADR-W4-009`,
  `REQ-W4-020`, `AC-20`, `02-design.md` §9, and `03-tasks.md` W4-T7:
  Session B now seeds two distinct chats (`oc_gate_sentinel_0001` /
  `om_gate_0001`, `oc_gate_sentinel_0002` / `om_gate_0002`), each with
  `enqueue` → `claimEnrichment` → `completeEnrichment`, yielding
  `total_batches:2` singleton claimable batches. Assertion order is
  wrong lease while `in_flight` (`INBOX_LEASE_MISMATCH`, state bytes
  unchanged) → correct lease `acked` → re-ack idempotent `already_acked`
  without lease validation → second claim/ack → final peek
  `total_batches:0`; invalid argument bounds (`arguments.limit` 1..500
  for peek, 1..50 for claim) and the ack envelope are pinned.
- **P1-5 — Onboarding stale phrase and limitation tokens.** Resolved in
  `ADR-W4-005`, `02-design.md` §5.1–§5.3, `03-tasks.md` W4-T4,
  `04-contract.md` AC-08/AC-09 and onboarding requirements, and
  `00-context.md`: the unpublished `ONBOARDING_PHRASES` entry is replaced
  by published-era required tokens; install-copy tokens were removed from
  the limitations-section requirement (registry-primary installation is
  tested in the install-section rule), leaving the 8 final
  `LIMITATION_TOKENS` present in both baseline limitations sections
  (dynamic `v${version}` heading/token) and the 5 final
  `ONBOARDING_PHRASES`; `PUBLISHED_ERA_FORBIDDEN` has the exact 4
  unpublished-era phrases; final arrays and exact doc edits are frozen.
- **P1-6 — C10 `sandboxEnv` vs `assertIsolatedEnv` contradiction.**
  Resolved in `ADR-W4-012`, `REQ-W4-023`, `AC-24`, `02-design.md` §12,
  and `03-tasks.md` W4-T1/T10: gate-owned control variables
  (`GATE_CONTROL_ENV_KEYS`, including `GATE_PROTECTED_ROOTS` and
  `NODE_OPTIONS`) are validated separately and exempt from the
  non-control protected-root value scan; non-control values containing a
  protected root throw `GATE_ENV_LEAK` / fail `C10_ENV_LEAK`; unit tests
  assert a fully built guarded env passes `assertIsolatedEnv` while a
  non-control leak fails.
- **P1-7 — W4-T3 cannot be independently green.** Resolved in
  `01-decisions.md`, `02-design.md`, `03-tasks.md` preamble and W4-T3/T4,
  and `04-contract.md` §7/§8: W4-T3 (version bump + guard) and W4-T4
  (user docs + all 17 test literals + onboarding guard) land atomically
  in one commit boundary; W4-T2 owns package metadata (10-entry `files`
  negation + four scripts); the task plan no longer claims an impossible
  intermediate green state.
- **P1-8 — C9 checkpoint 4 races the bridge.** Resolved in
  `ADR-W4-011`, `REQ-W4-022`, `AC-23`, `02-design.md` §11, and
  `03-tasks.md` W4-T11: checkpoint 4 is ownership-agnostic and
  deterministic — the live bridge may claim and dispatch (`markDispatched`)
  but never ack; manual CAS claims drain remaining `received` records;
  manual is the sole acker (with lease for manual-claimed, without lease
  for bridge-dispatched); aggregate accounting requires
  `bridge_dispatched_unique_count + manual_cli_claimed_count +
  manual_mcp_claimed_count === acked_count === N`, `dead_letter=0`,
  `final_peek_total_batches=0`, every message acked exactly once, and
  re-ack remains idempotent.
- **P1-9 — Host guard API coverage and npm/codex classification.**
  Addressed initially in `ADR-W4-012`, `REQ-W4-023`, `AC-24`,
  `02-design.md` §10/§12, and `03-tasks.md` W4-T1/T10 with the full
  `fs`/`fs.promises` read, write, mutation, and traversal API list,
  lexical/canonical path checks, symlink canonicalization via saved
  original `realpathSync`, redacted log via saved original
  `appendFileSync`, `npm` classified as Node.js (preload-covered), and
  only native binaries such as `codex` relying on sandbox isolation.
  Round 2 confirmed 13 of 14 Round 1 items and did not accept P1-9 as
  fully resolved: it re-raised the residual surface-completeness gap as
  Round 2 P1-1 (runtime-enumerated complete frozen path-keyed table,
  parity reflection `C10_HOST_GUARD_SURFACE_DRIFT`, and explicit negative
  tests), which the next pass addressed; the residual glob-pattern bypass
  was then identified by Round 3 review P1-1 and fixed by the dedicated
  frozen glob safety rule in Round 4.

### P2

- **P2-1 — Onboarding rule names and count.** Resolved in `ADR-W4-005`,
  `02-design.md` §5.2, `03-tasks.md` W4-T4, `AC-08`/`AC-09`, and
  `00-context.md`: only actual baseline rule IDs are referenced; the
  phantom `R2_LIMITATIONS_HEADING` was removed (limitations heading/token
  failures emit `R2_LIMITATIONS_MISSING`; `ONBOARDING_PHRASES` failures
  emit `R2_TOKEN_MISSING`); the final guard registers 23 rules (baseline
  22 + `R2_UNPUBLISHED_CLAIM`), with `R2_UNPUBLISHED_CLAIM`,
  `R3_REGISTRY_INSTALL`, and `R6_VERSION_DRIFT` named identically across
  all files.
- **P2-2 — Phase 0 evidence miscounts version literals.** Resolved in
  `00-context.md`, `04-contract.md`, `03-tasks.md` W4-T4, and this file:
  the count is 17 literal `0.9.2` occurrences across 7 test files, with
  per-file breakdown recorded in §2.
- **P2-3 — Remaining implementation-time choices in the frozen design.**
  Resolved: `02-design.md` §3.2, §4.1, §5.3, §9, and `REQ-W4-019`/
  `REQ-W4-022`/`AC-07`/`AC-13`/`AC-14` now pin one choice each —
  `entryCount === files.length` is asserted (baseline 115;
  `PACK_ENTRY_COUNT_MISMATCH`), MCP `send_decision_card` uses canonical
  `input` only (`request` alias only) with exact
  `MISSING_REQUIRED_EVIDENCE`/`missing[]` invalid payload, the resolved
  terminal `wait_for_decision` seed is mandatory with the exact public-API
  fixture and assertions, and `VERSION_TEST_LITERAL_STALE` forbids any new
  static `0.9.2` test literal while allowing arbitrary other fixture
  versions (all 17 removed/derived in W4-T4).
- **P2-4 — C10 host-wide snapshot determinism.** Resolved in
  `ADR-W4-012`, `REQ-W4-023`/`029`/`032`, `AC-24`/`AC-32`/`AC-35`,
  `02-design.md` §12, and `03-tasks.md` W4-T10: snapshots are classified
  by root class (gate-class vs environment-class); gate-class mutations
  are deterministic failures (`C10_HOST_MUTATED`,
  `C10_HOST_ACCESS_BLOCKED`, `C10_SNAPSHOT_INCOMPLETE`,
  `C10_WORKTREE_DIRTY`, `C10_SANDBOX_LEAK`) with zero LoopX digest change;
  environment-class mutations produce `C10_ENVIRONMENT_MUTATED` with
  `invalidation:'environmental'`, status `ENV_INVALIDATED`, exit `1`,
  and a rerun requirement. Quiescent exclusive host is an explicit
  run prerequisite recorded as `host_pollution.quiescent_prerequisite_met:true`
  and required for `all-offline` PASS (no invented CLI flag); CI obtains
  isolation via ephemeral runners; reports are byte-deterministic under
  a quiescent host.

## 5. Round 2 review resolution ledger

Round 2 independently re-reviewed PR #42 at exact HEAD
`b4eeeb5567dcae71c99200d867b714a4d6b68899` (review id `6441539705`) and
returned REQUEST_CHANGES (P0=0 / P1=3 / P2=1). It confirmed 13 of the 14
Round 1 items resolved; original Round 1 P1-9 was not accepted as fully
resolved and was re-raised as residual Round 2 P1-1 (host-guard surface
completeness). The remaining Round 2 findings were two task-ordering /
evidence defects — P1-2 (W4-T2 ordering, required packed entries, and
missing script targets) and P1-3 (W4-T11 / W4-T12 circular
evidence/approval dependency) — and P2-1 (`RELEASE_NOTES_SANITIZATION_FAILED`
and release-docs code alignment). The Round 3 capsule pass resolved these
four Round 2 findings; Round 3 review then accepted P1-2, P1-3, and P2-1
and identified the residual glob-pattern bypass in the host-guard fix as
its own P1-1. No source, test, script, package, or user-doc file was
changed.

### P1

- **P1-1 — Host guard fs/fs.promises completeness (residual original Round
  1 P1-9, re-raised by Round 2).** Resolved in `ADR-W4-012`,
  `REQ-W4-023`, `AC-24`, `02-design.md` §2.5/§12, `03-tasks.md`
  W4-T1/W4-T10, and `00-context.md`: the guard freezes the complete
  runtime-enumerated path-keyed surface — 69 `node:fs` functions plus
  `realpath.native`/`realpathSync.native` aliases and 32
  `node:fs/promises` functions (including `exists`, `glob`/`globSync`,
  `lchmod`, `lchown`, `lutimes`/`lutimesSync`, `mkdtempDisposableSync`,
  `openAsBlob`, `statfs`/`statfsSync`, `watch`, `watchFile`, `unwatchFile`,
  `promises.lutimes`, `promises.glob`, `promises.mkdtempDisposable`,
  `promises.statfs`, `promises.watch`) — plus the frozen 33-function
  non-path allowlist (constructors/non-path and fd-based calls),
  patching each method conditionally when present on Node `>=22`. Runtime
  parity reflection over `Object.keys(fs)`/`Object.keys(fs.promises)` fails
  `C10_HOST_GUARD_SURFACE_DRIFT` for any omitted/unwrapped or newly added
  function export. Ordinary path handling normalizes
  string/Buffer(UTF-8)/`URL` (`file:` via `fileURLToPath`), passes
  fd/`FileHandle`/invalid values through, checks both paths for two-path
  APIs, resolves symlink targets relative to the link parent, and
  path-checks `exists`/watchers. Round 3 review accepted the complete
  surface enumeration but found a residual glob-pattern bypass (Round 3
  P1-1 below), fixed in the Round 4 pass with the dedicated frozen glob
  safety rule; tests include the parity reflection and negative cases for
  `fs.lutimesSync`/`fs.promises.lutimes`, `fs.openAsBlob`,
  `fs.statfsSync`, watchers, `fs.exists`/`existsSync`,
  `fs.mkdtempDisposableSync`, `.native` aliases, Buffer/URL inputs, and
  the glob safety vectors.
- **P1-2 — W4-T2 ordering, required packed entries, and script targets.**
  Resolved in `ADR-W4-002`/`003`/`004`, `REQ-W4-001`–`003`/`007`,
  `AC-01`–`003`/`032`, `02-design.md` §1/§3.2/§3.3/§4.2, `03-tasks.md`
  preamble/table/W4-T2–T4, and `00-context.md` §4/§6/§7: `W4-T2`,
  `W4-T3`, and `W4-T4` are one atomic commit boundary, in which all four
  new `package.json` scripts have existing targets (`run-gate.mjs` T1,
  `tarball-hygiene-guard.mjs` T2, `version-consistency-guard.mjs` T3,
  `docs-link-guard.mjs` T4) and `test/cli-unified.test.mjs`
  metadata/version/docs assertions land together. C1's required packed
  entries are the baseline entries plus `docs/release-process.md` required
  whenever it exists in the working tree: absence is valid before W4-T11
  (so the atomic boundary is green), present-but-unpacked fails
  `PACK_REQUIRED_MISSING`, and from W4-T11 `release-docs` requires the
  file/sections/packed entry; `docs/releases/v1.0.0.md` is never required
  and always rejected `PACK_EVIDENCE_INCLUDED`. Unit tests cover valid
  absence before W4-T11 and present-but-unpacked `PACK_REQUIRED_MISSING`;
  entry-count pin is equality (baseline 115, 116 after W4-T11), not a
  hard-coded count.
- **P1-3 — W4-T11 / W4-T12 circular evidence/approval dependency.**
  Resolved in `ADR-W4-013`, `REQ-W4-025`/`026`, `AC-26`–`028`,
  `02-design.md` §1/§13.2/§13.3/§15, `03-tasks.md` W4-T3/T11/T12,
  `00-context.md` §6, and `04-contract.md` §8: ordering is strictly
  one-way `W4-T11` → `W4-T12`. W4-T11 creates `docs/release-process.md`,
  finalizes `CHANGELOG.md`, writes a structurally complete
  `docs/releases/v1.0.0.md` shell with every required heading and explicit
  `<!-- W4-T12:PENDING -->` markers in measured sections (C9 stays
  `PENDING`; no measured values or approved-SHA comparisons), implements
  `release-docs`, and runs only a non-publishing structural
  `npm publish --dry-run --access public` manifest check. W4-T12's primary
  file includes `docs/releases/v1.0.0.md`; it runs full verification,
  replaces every marker with measured automated evidence, records tarball
  metadata and defines `H1`; `release-docs --final` fails
  `RELEASE_NOTES_SECTION_MISSING` if any marker remains. The `H1` commit
  SHA is recorded in the handoff and the `H2` C9 block, not embedded in
  `H1`'s own release notes. Fresh-pack SHA-256 equality with the
  C9-signed/Gate 2-approved tarball is enforced post-`H1`/pre-publish by
  the operator and re-verified on `H2` by `c9-evidence --final
  --expect-tarball-sha256 <H1 sha>`.

### P2

- **P2-1 — `RELEASE_NOTES_SANITIZATION_FAILED` not aligned.** Resolved in
  `ADR-W4-013`, `REQ-W4-025`/`026`, `AC-26`/`027`, `02-design.md`
  §13.2/§13.3/§15, and `03-tasks.md` W4-T11: `release-docs` fails
  `RELEASE_NOTES_SANITIZATION_FAILED` when
  `docs/releases/v1.0.0.md` or `docs/release-process.md` contains
  secret/token/live-id/internal-host-path patterns, with negative
  sanitization tests required in `test/release-gate-lib.test.mjs`.
  `RELEASE_NOTES_SECTION_MISSING` covers missing sections and, under
  `--final`, any remaining `<!-- W4-T12:PENDING -->` marker;
  `RELEASE_PROCESS_SECTION_MISSING` covers missing file/section/packed
  manifest entry. All gate-code references now match across the six files.

## 6. Round 3 review resolution ledger

Round 3 independently re-reviewed PR #42 at exact HEAD
`5e5feeea37f7c05e1390616e6a0b00b33637ce06` (review id `6442201233`) and
returned REQUEST_CHANGES (P0=0 / P1=1 / P2=1). It accepted the Round 2
fixes P1-2, P1-3, and P2-1, and the complete `fs`/`fs.promises` surface
enumeration, while raising one residual host-guard P1 (glob patterns) and
one evidence-ledger P2. Both are resolved below; no source, test, script,
package, or user-doc file was changed.

### P1

- **P1-1 — Glob/globSync/fs.promises.glob pattern bypass.** Resolved in
  `ADR-W4-012`, `REQ-W4-023`, `AC-24`, `02-design.md` §2.5/§12,
  `03-tasks.md` W4-T1/W4-T10, `00-context.md` §6/§7, and `05-evidence.md`
  §2.3: glob patterns are frozen as a dedicated safety rule, never routed
  through the generic single-path normalizer. The wrapper accepts only
  non-empty `string` or non-empty `string[]` with every element a string
  (empty arrays, Buffer/URL, non-string elements fail closed
  `GATE_HOST_ACCESS_BLOCKED` before the original runs, no pass-through);
  resolves `options.cwd` (string or `file:` URL; default
  `process.cwd()`) and rejects when lexical/canonical base equals/is
  inside a protected root or any protected root equals/is inside that base;
  fully expands brace alternatives bounded by
  `GLOB_BRACE_MAX_ALTERNATIVES = 256` and validates every expanded pattern
  of every element, rejecting absolute patterns, `\`/NUL, any `..` segment
  in any branch (including `**/../protected/*`), unsupported wildcard
  syntax, normalized escapes, and invalid `options.exclude`; performs a
  bounded `lstat` pre-scan of base (`GLOB_PRESCAN_MAX_ENTRIES = 4096`,
  `GLOB_PRESCAN_MAX_DEPTH = 8`) and blocks before original invocation if
  any sandbox symlink resolves into/through a protected root; and
  post-match canonicalizes every returned path via saved `realpathSync`
  before exposing it (`globSync` before return; callback `glob` before the
  user callback, delivering `GATE_HOST_ACCESS_BLOCKED` with no matches;
  `fs.promises.glob` wrapping the async iterator per-yield). Every
  rejection logs `{ api, path, ts }` with redacted path/pattern and
  throws/delivers/rejects `GATE_HOST_ACCESS_BLOCKED`; static/type/cwd/
  pre-scan rejections call the original zero times. Required negative
  tests cover string-array absolute pattern, brace alternatives with one
  protected branch (absolute and relative), `**/../protected/*`, relative
  `options.cwd` resolving into/equal/ancestor-or-descendant of a protected
  root, non-string/empty pattern, invalid exclude, sandbox symlink to a
  protected root blocked by pre-scan before original invocation, and
  post-match canonical violations across `globSync`, callback `glob`, and
  the `fs.promises.glob` iterator, plus positive sandbox-only glob.

### P2

- **P2-1 — Review ledger misstated Round 2 result.** Resolved in this
  file §4/§5: the ledger now records that Round 2 confirmed 13 of 14
  Round 1 items, leaving original Round 1 P1-9 re-raised as residual
  Round 2 P1-1, and lists the other Round 2 findings accurately (P1-2
  task ordering/required entries/script targets, P1-3 T11/T12 circular
  dependency, P2-1 release-docs code alignment). Round 3 then accepted
  those three non-host-guard fixes and raised the residual glob-pattern
  bypass as Round 3 P1-1.

## 7. Evidence integrity notes

- The contract hash in the header is the SHA-256 of `04-contract.md`
  after all Round 4 edits and is the only frozen contract pin. Any later
  edit to `04-contract.md` invalidates this hash and requires a re-pin.
- Phase 0 creates no implementation code or release artifacts; there is
  no runtime behavior to demonstrate beyond the existing suite and guards
  staying green, `npm pack --dry-run` remaining unchanged at `v0.9.2`,
  and the scope diff containing only the six capsule files.
- Superseded pinned hashes recorded only as review history and not valid
  for the current contract: Round 3 `e1cf0bfac8c3e7189c9e1037d9237755937b60eef97b2bfec512f21976f75e12`
  (`04-contract.md` at commit `5e5feeea37f7c05e1390616e6a0b00b33637ce06`),
  Round 2 `12a5fc3653f4b19c0dd5fe648d637ba8e728c08baa426908e9299c4d41ae236c`
  (`04-contract.md` at commit `b4eeeb5567dcae71c99200d867b714a4d6b68899`),
  and Round 1 `cf8b37aff8fb3b496d7b2d39d3578b71c24a18f52347bbd2c53bc6ace767031d`
  (`04-contract.md` at commit `238ef0ac2c50b11f26db0caa33f8bf2f4e4f4b05`).
- `docs/middleware-architecture-and-v1-roadmap.md` was searched in the
  working tree and all git history and does not exist at baseline; the
  capsule explicitly does not require or create it.
- The Wave 3.6 `INB-001`/`INB-002`/`INB-003` deferral is a Gate 1 Decision
  Checkpoint (`04-contract.md` §10, `ADR-W4-014`); until the owner records
  a decision, Gate 1 approval is incomplete.
- No live Feishu calls, no `npm publish`, no merge, no tag, and no writes
  to `.loopx/registry.json` or `~/.loopx/registry.global.json` occurred in
  this Phase 0 work.
- PR URL, PR number, and final HEAD SHA are reported through the
  coordinator handoff rather than embedded self-referentially in this
  file. The Phase 0 PR is opened Ready (non-draft) and is not merged by
  the worker.
