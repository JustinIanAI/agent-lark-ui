# Release Process

This document defines the exact-HEAD release sequence, the npm publish
pre-flight checklist, post-publish verification, and rollback protocol for
`agent-lark-ui` `v1.2.2`. Every command is run from a clean checkout; workers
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
  active and local offline dependency resolution under `all-offline` or when
  `--offline` is passed, and uses live npm registry installation under
  `--stage c4` or `--stage all`).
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
- `release-docs` — CHANGELOG Why → What, current `v1.2.2` release notes and
  release-process sections, version-contract scope checks, and sanitization
  scan.
- `all-offline` — `static` + `unit-tests` + `c1`–`c8` (with offline
  network-blocked `c4`) + `c9` pending + `c10` wrapper in one report.
- `all` — `static` + `unit-tests` + `c1`–`c10` (with live-registry `c4`) +
  `release-docs` + `c9 --check-evidence`.

Useful invocations:

```sh
npm run gate:release -- --stage static,c1,c2,c3,c4,c5,c6,c7,c10,release-docs --offline
npm run gate:release -- --stage c4 --offline --json
npm run gate:release -- --stage all-offline,release-docs --codex-mode skip --report /tmp/release-gate-report.json
npm run gate:release -- --stage all-offline --json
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
   `v1.2.2` implementation slices, guards, tests, docs, and the initial
   release notes `docs/releases/v1.2.2.md`; its final PR-branch commit is `H1`.
   `H1` is not merged to `main` at this step. Tag, merge, and publish are not
   created by the PR author or worker.
2. **Owner C9 on H1 tarball.** The owner runs C9 from a clean checkout of
   `H1`: pack the immutable tarball `agent-lark-ui-1.2.2.tgz` and install it
   into a fresh `/tmp` directory (never a repo checkout). Execute the four
   owner checkpoints against that installed tarball and record the sanitized
   sign-off block in `docs/releases/v1.2.2.md`, including the approved
   tarball SHA-256 and `H1` source commit.
3. **H2 docs-only commit.** Commit only `docs/releases/v1.2.2.md` (with the
   completed C9 block) on the PR branch on top of `H1`; this commit is `H2`.
   Because `package.json#files` contains `"!docs/releases/v1.2.2.md"`, `H2`
   packs byte-identically to `H1`; there is no self-hash loop.
4. **Re-verify on H2.** Run `node scripts/release-gate/run-gate.mjs --stage
   c9 --check-evidence --final` with the expected tarball SHA-256 and H1
   commit. `H1..HEAD` must touch only `docs/releases/v1.2.2.md`, and a fresh
   pack from `H2` must reproduce the approved tarball SHA-256.
5. **Human Gate 2 approval.** Record the approval fields in the Human Gate 2
   approval record below: exact `H2` HEAD, `H2` tree SHA, C9 source commit
   `H1`, and approved immutable tarball SHA-256. The PR branch is approved at
   `H2`.
6. **Execution by `bot:发版运维官` (automated GitHub Actions release).** Only
   after Gate 2 approval: verify PR base/HEAD/checks and clean tree; verify a
   fresh pack from approved `H2` produces the approved SHA-256; merge the PR
   into `origin/main` so the resulting `origin/main` tree equals the `H2` tree;
   push annotated semver tag `v1.2.2` (matching `v*.*.*`) on the merge commit.
   Pushing the tag triggers `.github/workflows/release.yml`:
   - `verify-and-pack` (read-only `contents: read`, Node.js 22) verifies
     tag-to-`package.json` version equality, detects whether the tag carries a
     pre-release suffix (`is_prerelease=true|false`), derives the npm dist-tag
     (`npm_tag`), runs `npm run typecheck`, `npm run lint`, `npm run build`,
     and `npm test`, packs `agent-lark-ui-1.2.2.tgz`, verifies that forbidden
     paths (`.github/`, `test/`, `scripts/`, `docs/releases/<tag>.md`, and all
     `!docs/releases/...` exclusions from `package.json#files`) are absent from
     the tarball, generates `SHA256SUMS.txt`, and uploads both under a unique
     artifact name (`release-<tag>-<run_id>-<run_attempt>`). Stable tags (`vX.Y.Z`) set
     `is_prerelease=false` and `npm_tag=latest`. Pre-release tags
     (`vX.Y.Z-<prerelease>`) set `is_prerelease=true` and derive `npm_tag` from
     the first dot-separated pre-release identifier in lowercase when it starts
     with an ASCII letter, contains only lowercase letters, digits, or hyphens,
     and is not `latest` (for example, `v1.2.2-rc.1` routes to `rc`); otherwise
     `npm_tag` falls back to `next` (for example, `v1.2.2-1` or
     `v1.2.2-latest.1`). Operators can also trigger `workflow_dispatch` on
     `.github/workflows/release.yml` for a non-publishing dry run.
   - `release-gate` (read-only `contents: read`, Node.js 22, `fetch-depth: 0`)
     runs in parallel with `verify-and-pack` on a clean checkout using
     `npm run gate:release -- --stage all-offline,release-docs --codex-mode skip --report "${{ runner.temp }}/release-gate-report.json"`
     (executing `static`, `unit-tests`, deterministic offline `c4`, `c5`–`c7`,
     `c10`, and `release-docs`) and uploads the JSON gate report artifact
     (`release-gate-report-<run_id>-<run_attempt>`) even when a stage fails.
   - `attest` (`id-token: write`, `attestations: write`,
     `needs: [verify-and-pack, release-gate]`) runs only on semver tag pushes
     (skipped on `workflow_dispatch` dry runs); it downloads the verified
     artifact, checks `SHA256SUMS.txt`, and generates a GitHub build provenance
     attestation via `actions/attest-build-provenance`.
   - `publish-npm` (`contents: read`, `id-token: write`, Node.js 24 with npm
     `>= 11.5.1`, `needs: [verify-and-pack, release-gate, attest]`) pauses at
     the protected `npm-release` GitHub Environment with required human
     reviewers to preserve Human Gate 2 approval. After owner approval in
     GitHub Actions, it verifies `npm --version` is at least `11.5.1`, verifies
     `SHA256SUMS.txt`, and runs
     `npm publish ./dist-release/agent-lark-ui-1.2.2.tgz --tag "${NPM_TAG}" --provenance --access public`
     using native OIDC trusted publishing with zero stored `NPM_TOKEN` secrets
     (`publishConfig` in `package.json` enforces `access: "public"` and
     `provenance: true`), keeping `agent-lark-ui@latest` pinned to stable
     releases while pre-release tags publish to their derived non-latest
     dist-tag.
   - `github-release` (`contents: write`) creates or updates the GitHub Release
     whose body is sourced from `docs/releases/v1.2.2.md` and attaches both
     `agent-lark-ui-1.2.2.tgz` and `SHA256SUMS.txt`, passing
     `--prerelease --latest=false` to `gh release edit` and `gh release create`
     when `is_prerelease=true` and `--prerelease=false --latest` when
     `is_prerelease=false`.
   - Upgrade the live service manually using the owner-approved procedure and
     existing owner env (automated live-service deployment remains out of
     scope); run post-publish verification below; record `H1`, `H2`, approved
     tarball SHA-256, merge commit SHA, tag object SHA, release URL, package
     version, and smoke result without secrets.

## npm publish pre-flight checklist

Complete every item from a clean checkout of the approved commit before
publishing:

- [ ] **File list audit.** Inspect `npm pack --dry-run --json`; confirm the
  manifest contains the expected files and excludes `test/`, the internal specification directory,
  `scripts/`, `.env`, `.runtime/`, `.loopx/`, the repository lockfile, logs,
  tarballs, `docs/releases/v1.0.0.md`, `docs/releases/v1.1.0.md`, `docs/releases/v1.2.0.md`, `docs/releases/v1.2.1.md`, and `docs/releases/v1.2.2.md`.
- [ ] **Unpacked size.** Confirm packed size is within 786432 bytes and
  unpacked size within 3145728 bytes.
- [ ] **Fresh pack SHA-256 equality.** Pack the current HEAD into a fresh
  temporary directory with `npm pack --json --pack-destination <tmp-dir>`,
  then run `shasum -a 256 <tmp-dir>/agent-lark-ui-1.2.2.tgz` and confirm the
  SHA-256 equals the C9-signed and Gate 2-approved tarball SHA-256 (this
  post-`H1`/pre-publish check proves `H2` packs byte-identically to `H1`).
  `npm pack --dry-run --json` reports only the manifest and does not create a
  tarball or print a SHA-256; equivalently run
  `node scripts/release-gate/run-gate.mjs --stage c9 --check-evidence --final
  --expect-tarball-sha256 <approved> --expect-source-commit <H1> --json`.
- [ ] **Name availability.** Check `npm view agent-lark-ui version` to confirm
  registry reachability and that `1.2.2` is not already published.
- [ ] **Authentication & environment gate.** Confirm the `npm-release` GitHub
  Environment exists with at least one required human reviewer and a `v*.*.*`
  tag deployment restriction (`gh api repos/JustinIanAI/agent-lark-ui/environments`),
  confirm npmjs Trusted Publishing is bound to `.github/workflows/release.yml`
  and environment `npm-release`, and confirm no long-lived `NPM_TOKEN` secret
  is stored in GitHub Actions. For emergency manual fallback only, verify
  `npm whoami` succeeds for the owner account and confirm 2FA/OTP is available.
- [ ] **Explicit access & provenance.** Confirm `package.json` sets
  `"publishConfig": { "access": "public", "provenance": true }` and the
  workflow runs `npm publish --provenance --access public`.
- [ ] **Dry-run manifest comparison.** Run
  `npm publish --dry-run --access public` (or trigger `workflow_dispatch` on
  `.github/workflows/release.yml`); compare its file manifest with
  `npm pack --dry-run --json` and confirm it contains no `.github/` workflows,
  no `docs/releases/v1.2.2.md`, and no extra or missing files.
- [ ] **GitHub Release body.** Confirm the release body is sourced from the
  repository file `docs/releases/v1.2.2.md` (not packed in the npm tarball).
- [ ] **Publish via tag-triggered workflow.** Push the annotated tag `v1.2.2`
  on `main`, wait for `verify-and-pack`, `release-gate`, and `attest` to pass,
  approve the `npm-release` environment gate, and let `publish-npm` run
  `npm publish --provenance --access public` on the verified tarball artifact
  (do not run local `npm publish` during standard releases).
- [ ] **Post-publish metadata equality.** Run
  `npm view agent-lark-ui@1.2.2 version dist.tarball dist.integrity dist.shasum`
  and confirm `dist.integrity` and `dist.shasum` equal the approved
  tarball's integrity and SHA-1/shasum.
- [ ] **Post-publish install smoke.** In a fresh `/tmp` directory install
  `agent-lark-ui@1.2.2` and verify all 7 bins respond to `--version` and
  `--help`.

The release-prep worker runs only the non-publishing structural `npm publish
--dry-run --access public` manifest check; the fresh-pack SHA-256 equality
and post-publish metadata checks are executed by the operator post-`H1` and
pre-publish, then re-verified on `H2` by `c9-evidence --final`.

### One-time OIDC and `npm-release` environment setup

Before pushing a release tag, a repository and npm package administrator must
complete these one-time settings outside the git repository:

1. **Create the protected `npm-release` GitHub Environment.**
   - Open repository **Settings → Environments → New environment** and name it
     `npm-release`.
   - Enable **Required reviewers** and add at least one human maintainer/owner
     so every `v*.*.*` tag push pauses for Human Gate 2 approval.
   - Under **Deployment branches and tags**, select **Selected branches and
     tags** and add a tag rule matching `v*.*.*`.
   - Do not configure a long-lived `NPM_TOKEN` repository or environment secret
     when OIDC trusted publishing is active.
   - Verify the live environment configuration before tagging:
     ```sh
     gh api repos/JustinIanAI/agent-lark-ui/environments
     ```
     Confirm `npm-release` is present with at least one required reviewer and
     the `v*.*.*` tag deployment policy.
2. **Register the npmjs Trusted Publisher binding.**
   - On npmjs.com, open `agent-lark-ui` → **Settings → Trusted Publisher** and
     add a **GitHub Actions** publisher with:
     - **Organization or user**: `JustinIanAI`
     - **Repository**: `agent-lark-ui`
     - **Workflow filename**: `release.yml` (`.github/workflows/release.yml`)
     - **Environment name**: `npm-release`
   - Keep `publish-npm` on Node.js 24 (which bundles npm `>= 11.5.1`) without
     `registry-url` or `NODE_AUTH_TOKEN` so npm exchanges the GitHub OIDC token
     directly and publishes with provenance.

## Post-publish verification

1. Confirm `npm view agent-lark-ui@1.2.2 version` prints `1.2.2` and that
   `dist.tarball`, `dist.integrity`, and `dist.shasum` match the approved
   tarball metadata.
2. In a clean `/tmp` directory, install `agent-lark-ui@1.2.2` from the npm
   registry (not a local tarball) and confirm the package contents exclude
   `docs/releases/v1.2.2.md`, the internal specification directory, `test/`, and `scripts/`.
3. Verify all 7 bins report version `1.2.2` and `agent-lark-ui doctor --json`
   runs offline without writing the store.
4. Verify npm provenance and registry signatures in that clean `/tmp` install
   directory by running `npm audit signatures` and confirming the package has a
   verified provenance attestation.
5. Verify the GitHub Release exists for tag `v1.2.2`, its body matches
   `docs/releases/v1.2.2.md`, the annotated tag points at the merge commit, and
   both `agent-lark-ui-1.2.2.tgz` and `SHA256SUMS.txt` are attached. Download
   both assets and verify integrity and build provenance:
   ```sh
   shasum -a 256 -c SHA256SUMS.txt
   gh attestation verify agent-lark-ui-1.2.2.tgz --repo JustinIanAI/agent-lark-ui
   ```
6. Record the published metadata, smoke result, merge commit SHA, tag object
   SHA, and release URL in the release record without secrets.
7. **Commit finalized sign-off closure.** Immediately after publish, commit the
   finalized Human Gate 2 approval record in `docs/release-process.md` and the
   completed C9 sign-off block in `docs/releases/v1.2.2.md` (with the shipped
   commit SHA, tree SHA, sign-off date, approved tarball SHA-256, and
   owner-verified checkpoint results) so `main` does not retain `PENDING`
   release sign-off placeholders.

## Release branch and automatic backport workflow (default from v1.3.0)

Starting with `v1.3.0`, release stabilization runs on a dedicated
`release/vX.Y.Z` branch so `main` never needs to be manually frozen while a
release is being certified:

1. **Cut the release branch** from the chosen `main` commit:
   ```sh
   git fetch origin main
   git checkout -b release/v1.3.0 origin/main
   git push -u origin release/v1.3.0
   ```
   - `main` continues accepting normal feature PRs and automation.
   - `release/v1.3.0` accepts only fixes required for `v1.3.0`.
   - `.github/workflows/ci.yml` runs the full CI matrix on `release/**` PRs and pushes.
2. **Automatic backport to `main`**:
   - Every PR merged into `release/**` triggers `.github/workflows/backport.yml`.
   - It cherry-picks the merge commit (`git cherry-pick -x`) onto `main`, opens
     a `backport/release-vX.Y.Z-pr-<N>` PR against `main`, and comments the link
     on the original PR.
   - If a conflict occurs, the workflow fails visibly and posts exact local
     resolution commands on the original PR so no fix is silently dropped.
   - Add the `no-backport` label only when a commit is strictly release-branch-specific.
3. **Tag and publish from the release branch**:
   - Create and push the annotated `vX.Y.Z` tag on the final verified commit of
     `release/vX.Y.Z`; `.github/workflows/release.yml` runs unchanged with Node 24
     OIDC trusted publishing and `npm-release` approval.

## Rollback and deprecation protocol

- Never reuse version `1.2.2` for different bytes. If a defect is found after
  publish, publish a fixed `1.2.3` from a new approved commit.
- Prefer deprecation over unpublishing: run
  `npm deprecate agent-lark-ui@1.2.2 "<sanitized reason>"`, then publish the
  fixed `1.2.3` release.
- Unpublish only within the registry policy window and only with explicit
  owner approval: `npm unpublish agent-lark-ui@1.2.2` is a last resort.
- Update the GitHub Release notes and mark the tag/release as superseded.
- Roll back the live service by reinstalling the previous owner-approved
  tarball with the owner's existing env file, restarting long-running
  processes, and verifying `agent-lark-ui doctor --json`; never delete owner
  data or stores.

## Human Gate 2 approval record

Complete this record before execution; do not publish without all fields:

- Gate 2 decision: `PENDING` (awaiting Human Gate 2 approval for `v1.2.2`)
- Approved exact HEAD (`H2`): `PENDING`
- `H2` tree SHA: `PENDING`
- C9 source commit (`H1`): `PENDING`
- Approved immutable tarball SHA-256: `PENDING`
- Approving owner role: `owner`
- Approval date (UTC): `PENDING`
- Execution owner: `bot:发版运维官`

## Scope boundary

`v1.2.2` is a minimal backward-compatible format-safety patch on top of the
`v1.2.1` Wave 3.6 and Layer ② one-step ACK baseline: malformed pipe-table rows
are warn-only and non-mutating (preserving `\|` escapes), `<br>` inside valid
table cells becomes a space instead of splitting the row, `MALFORMED_TABLE`
row reason strings match the documented protocol contract, and oversized-block
folding respects fenced code blocks under custom `max_block_markdown` profiles.
Table-aware pagination across multiple card chunks (repeating table headers or
preserving a single table across chunk boundaries) is explicitly deferred to
`v1.3.0`. S1 attribution/header layering, S3 triage rollup/stalled
receipt/snooze, `--reply-to` thread mounting, message-edit event support
(`im.message.updated_v1`), and implementation of an `agent-lark-ui onboard`
command remain explicitly out of scope. The verified onboarding QR research
boundary and residual manual console steps are recorded in the user docs;
permission templates remain unchanged. The `v1.0.0` deferred-scope record is
preserved in `docs/releases/v1.0.0.md` and git history.
