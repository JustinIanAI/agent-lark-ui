# Release Process

This document defines the exact-HEAD release sequence, the npm publish
pre-flight checklist, post-publish verification, and rollback protocol for
`agent-lark-ui` `v1.1.0`. Every command is run from a clean checkout; workers
never merge, tag, create a GitHub Release, change a live service, or publish.
The release operator (`bot:发版运维官`) executes only after Human Gate 2
approval. The earlier `v1.0.0` release-time record remains in
`docs/releases/v1.0.0.md` and git history.

## Release gate stages

Run the release gate from a clean checkout of the approved commit:

- `static` — `check:tarball`, `check:version`, `check:links`,
  `check:docs-onboarding`, `check:leaks`, `check:arch`.
- `unit-tests` — `npm test` in an isolated sandbox.
- `c1` — tarball hygiene guard (pack manifest, metadata, content scan).
- `c2` — version consistency guard (static + bin/MCP runtime checks).
- `c3` — docs link guard and published-era onboarding guard.
- `c4` — clean `/tmp` tarball pack and install, bins, runtime dependency,
  installed tree hygiene, and `npm ls --omit=dev` (runs with network blocking
  active and local offline dependency resolution under `all-offline`, and uses
  live npm registry installation under `--stage c4` or `--stage all`).
- `c5` — network-blocked offline smoke over the installed tarball, including
  store readback through public APIs.
- `c6` — CLI onboarding E2E (`doctor`, `init`, `setup`) in an isolated
  sandbox.
- `c7` — MCP stdio E2E (initialize, 14-tool schema, tool calls, store and
  inbox sessions) with network blocked.
- `c8` — isolated `CODEX_HOME` local Codex CLI MCP smoke (`required` for the
  release gate).
- `c9` — owner live Feishu tenant sign-off evidence, immutable H1/H2 delta
  scope, and fresh-pack SHA-256 equality.
- `c10` — host protection snapshot diff, env isolation, host-guard surface
  self-test, worktree cleanliness, and sandbox cleanup.
- `release-docs` — CHANGELOG Why → What, current `v1.1.0` release notes and
  release-process sections, version-contract scope checks, and sanitization
  scan.
- `all-offline` — `static` + `unit-tests` + `c1`–`c8` (with offline
  network-blocked `c4`) + `c9` pending + `c10` wrapper in one report.
- `all` — `static` + `unit-tests` + `c1`–`c10` (with live-registry `c4`) +
  `release-docs` + `c9 --check-evidence`.

Useful invocations:

```sh
node scripts/release-gate/run-gate.mjs --stage all-offline --json
node scripts/release-gate/run-gate.mjs --stage all --final --json
node scripts/release-gate/run-gate.mjs --help
```

`all-offline` PASS requires `host_pollution.invalidation: "none"`, zero
blocked host-guard accesses, `quiescent_prerequisite_met: true`, equal
before/after snapshots, and no leftover sandbox directories. A dirty starting
worktree fails `C10_WORKTREE_DIRTY`; an `environment`-class broad-root change
fails closed as `C10_ENVIRONMENT_MUTATED` / `ENV_INVALIDATED` and requires a
rerun on a quiescent host. Release evidence must run with a dedicated
ephemeral `HOME` (a fresh temporary directory) and a clean `PATH` containing
no protected-root entries, or on an ephemeral CI runner or OS user with no
concurrent jobs sharing that `HOME`. A quiet local window alone is
insufficient: protected roots under the real home (such as `~/.claude`,
`~/.codex`, and `~/.cursor`) can exceed the snapshot depth limit and fail
`C10_SNAPSHOT_INCOMPLETE`, and a `PATH` entry inside a protected root fails
`C10_ENV_LEAK`.

## Exact-HEAD release sequence

1. **H1 source commit.** The release-preparation PR branch contains all
   `v1.1.0` implementation slices, guards, tests, docs, and the initial
   release notes `docs/releases/v1.1.0.md`; its final PR-branch commit is `H1`.
   `H1` is not merged to `main` at this step. Tag, merge, and publish are not
   created by the PR author or worker.
2. **Owner C9 on H1 tarball.** The owner runs C9 from a clean checkout of
   `H1`: pack the immutable tarball `agent-lark-ui-1.1.0.tgz` and install it
   into a fresh `/tmp` directory (never a repo checkout). Execute the four
   owner checkpoints against that installed tarball and record the sanitized
   sign-off block in `docs/releases/v1.1.0.md`, including the approved
   tarball SHA-256 and `H1` source commit.
3. **H2 docs-only commit.** Commit only `docs/releases/v1.1.0.md` (with the
   completed C9 block) on the PR branch on top of `H1`; this commit is `H2`.
   Because `package.json#files` contains `"!docs/releases/v1.1.0.md"`, `H2`
   packs byte-identically to `H1`; there is no self-hash loop.
4. **Re-verify on H2.** Run `node scripts/release-gate/run-gate.mjs --stage
   c9 --check-evidence --final` with the expected tarball SHA-256 and H1
   commit. `H1..HEAD` must touch only `docs/releases/v1.1.0.md`, and a fresh
   pack from `H2` must reproduce the approved tarball SHA-256.
5. **Human Gate 2 approval.** Record the approval fields in the Human Gate 2
   approval record below: exact `H2` HEAD, `H2` tree SHA, C9 source commit
   `H1`, and approved immutable tarball SHA-256. The PR branch is approved at
   `H2`.
6. **Execution by `bot:发版运维官`.** Only after Gate 2 approval: verify PR
   base/HEAD/checks and clean tree; verify a fresh pack from approved `H2`
   produces the approved SHA-256; merge the PR into `origin/main` so the
   resulting `origin/main` tree equals the `H2` tree; push annotated tag
   `v1.1.0` on the merge commit; create the GitHub Release whose body is
   sourced from `docs/releases/v1.1.0.md`; upgrade the live service using the
   owner-approved procedure and existing owner env; run the publish pre-flight
   below; run `npm publish --access public` (with `--otp` if prompted) of
   exactly that tarball; run post-publish install smoke; record `H1`, `H2`,
   approved tarball SHA-256, merge commit SHA, tag object SHA, release URL,
   package version, and smoke result without secrets.

## npm publish pre-flight checklist

Complete every item from a clean checkout of the approved commit before
publishing:

- [ ] **File list audit.** Inspect `npm pack --dry-run --json`; confirm the
  manifest contains the expected files and excludes `test/`, the internal specification directory,
  `scripts/`, `.env`, `.runtime/`, `.loopx/`, the repository lockfile, logs,
  tarballs, `docs/releases/v1.0.0.md`, and `docs/releases/v1.1.0.md`.
- [ ] **Unpacked size.** Confirm packed size is within 786432 bytes and
  unpacked size within 3145728 bytes.
- [ ] **Fresh pack SHA-256 equality.** Pack the current HEAD into a fresh
  temporary directory with `npm pack --json --pack-destination <tmp-dir>`,
  then run `shasum -a 256 <tmp-dir>/agent-lark-ui-1.1.0.tgz` and confirm the
  SHA-256 equals the C9-signed and Gate 2-approved tarball SHA-256 (this
  post-`H1`/pre-publish check proves `H2` packs byte-identically to `H1`).
  `npm pack --dry-run --json` reports only the manifest and does not create a
  tarball or print a SHA-256; equivalently run
  `node scripts/release-gate/run-gate.mjs --stage c9 --check-evidence --final
  --expect-tarball-sha256 <approved> --expect-source-commit <H1> --json`.
- [ ] **Name availability.** Check `npm view agent-lark-ui version` to confirm
  registry reachability and that `1.1.0` is not already published.
- [ ] **Authentication.** Check `npm whoami` succeeds for the owner account.
- [ ] **2FA/OTP.** Confirm the owner authenticator is available and be ready
  to pass `--otp <code>` if npm prompts for two-factor confirmation.
- [ ] **Explicit access.** Use `--access public` on the publish command.
- [ ] **Dry-run manifest comparison.** Run
  `npm publish --dry-run --access public`; compare its file manifest with
  `npm pack --dry-run --json` and confirm it contains no
  `docs/releases/v1.1.0.md` and no extra or missing files.
- [ ] **GitHub Release body.** Confirm the release body is sourced from the
  repository file `docs/releases/v1.1.0.md` (not packed in the npm tarball).
- [ ] **Publish.** Publish exactly the approved tarball with `npm publish
  --access public` (add `--otp <code>` when prompted); do not rebuild from a
  different tree.
- [ ] **Post-publish metadata equality.** Run
  `npm view agent-lark-ui@1.1.0 version dist.tarball dist.integrity dist.shasum`
  and confirm `dist.integrity` and `dist.shasum` equal the approved
  tarball's integrity and SHA-1/shasum.
- [ ] **Post-publish install smoke.** In a fresh `/tmp` directory install
  `agent-lark-ui@1.1.0` and verify all 7 bins respond to `--version` and
  `--help`.

The release-prep worker runs only the non-publishing structural `npm publish
--dry-run --access public` manifest check; the fresh-pack SHA-256 equality
and post-publish metadata checks are executed by the operator post-`H1` and
pre-publish, then re-verified on `H2` by `c9-evidence --final`.

## Post-publish verification

1. Confirm `npm view agent-lark-ui@1.1.0 version` prints `1.1.0` and that
   `dist.tarball`, `dist.integrity`, and `dist.shasum` match the approved
   tarball metadata.
2. In a clean `/tmp` directory, install `agent-lark-ui@1.1.0` from the npm
   registry (not a local tarball) and confirm the package contents exclude
   `docs/releases/v1.1.0.md`, the internal specification directory, `test/`, and `scripts/`.
3. Verify all 7 bins report version `1.1.0` and `agent-lark-ui doctor --json`
   runs offline without writing the store.
4. Verify the GitHub Release exists for tag `v1.1.0`, its body matches
   `docs/releases/v1.1.0.md`, and the annotated tag points at the merge
   commit.
5. Record the published metadata, smoke result, merge commit SHA, tag object
   SHA, and release URL in the release record without secrets.
6. **Commit finalized sign-off closure.** Immediately after publish, commit the
   finalized Human Gate 2 approval record in `docs/release-process.md` and the
   completed C9 sign-off block in `docs/releases/v1.1.0.md` (with the shipped
   commit SHA, tree SHA, sign-off date, approved tarball SHA-256, and
   owner-verified checkpoint results) so `main` does not retain `PENDING`
   release sign-off placeholders.

## Rollback and deprecation protocol

- Never reuse version `1.1.0` for different bytes. If a defect is found after
  publish, publish a fixed `1.1.1` from a new approved commit.
- Prefer deprecation over unpublishing: run
  `npm deprecate agent-lark-ui@1.1.0 "<sanitized reason>"`, then publish the
  fixed `1.1.1` release.
- Unpublish only within the registry policy window and only with explicit
  owner approval: `npm unpublish agent-lark-ui@1.1.0` is a last resort.
- Update the GitHub Release notes and mark the tag/release as superseded.
- Roll back the live service by reinstalling the previous owner-approved
  tarball with the owner's existing env file, restarting long-running
  processes, and verifying `agent-lark-ui doctor --json`; never delete owner
  data or stores.

## Human Gate 2 approval record

Complete this record before execution; do not publish without all fields:

- Gate 2 decision: `APPROVED` (shipped `v1.1.0` tag `13db345d5bc1a72def5d0830c3394cc198e02e88`; reconciled post-release)
- Approved exact HEAD (`H2`): `13db345d5bc1a72def5d0830c3394cc198e02e88`
- `H2` tree SHA: `b52712723742e45cadbce9f9b9da3a9aa68b0935`
- C9 source commit (`H1`): `13db345d5bc1a72def5d0830c3394cc198e02e88`
- Approved immutable tarball SHA-256: `033a4414abf3452a43fefd3eb6dead0a7e772ce23e57a10a1e5fead925661074`
- Approving owner role: `owner`
- Approval date (UTC): `2026-12-23`
- Execution owner: `bot:发版运维官`

## Scope boundary (Wave 3.6 shipped; S1/S3 deferred)

`v1.1.0` ships Wave 3.6 (`INB-001` inbound/outbound recall, `INB-002`
`append_of` follow-up linkage, `INB-003` priority interrupt with S2 Early
Flush/priority dequeue) and the Layer ② one-step ACK closure. S1
attribution/header layering, S3 triage rollup/stalled receipt/snooze,
`--reply-to` thread mounting, message-edit event support
(`im.message.updated_v1`), and implementation of an `agent-lark-ui onboard`
command remain explicitly out of scope. The verified onboarding QR research
boundary and residual manual console steps are recorded in the user docs;
permission templates remain unchanged. The `v1.0.0` deferred-scope record is
preserved in `docs/releases/v1.0.0.md` and git history.
