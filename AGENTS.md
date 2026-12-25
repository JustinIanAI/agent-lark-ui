# Repository Agent & Local Verification Guide

This file documents the local verification commands and repository guardrails for `agent-lark-ui` so contributors and coding agents run the exact same checks executed by `.github/workflows/ci.yml`.

## Prerequisites

- **Node.js**: `>=22.0.0` (CI tests Node.js `22` and `24`).
- **Dependencies**: Install deterministically from `package-lock.json` before running tests or checks:

```bash
npm ci
```

## Local Verification Commands (CI Parity)

### Tier 1 — Fast Local Checks (PR & `main` CI)

Run these commands from the repository root before opening or updating a pull request. Every command matches a step in `.github/workflows/ci.yml` and must exit `0`:

```bash
# Static checks (CI job: static-checks, Node.js 22)
npm run typecheck
npm run lint
npm run build

# Test suite (CI job: test, Node.js 22 & 24)
npm test
```

#### What Each Command Runs

- `npm run typecheck` — runs `npm run check:arch` to verify zero circular dependencies and one-way layering boundaries across `src/**/*.mjs`.
- `npm run lint` — runs `npm run check:leaks && npm run check:docs-onboarding && npm run check:links`.
- `npm run build` — runs `npm run check:version && npm run check:tarball` to validate version consistency and npm tarball hygiene.
- `npm test` — runs `node --test test/*.test.mjs`.

### Tier 2 — Offline Release Gate (`main` & Manual Dispatch CI)

`npm run gate:release` runs `node scripts/release-gate/run-gate.mjs` for staged offline and release-readiness verification (pass flags after `--`, e.g. `--json`). Run the end-to-end offline release gate (`static`, `c1`–`c7`, `c10`, with `c8` skipped when Codex CLI is not installed):

```bash
# Offline release gate (CI job: release-gate, Node.js 22)
npm run gate:release -- --stage all-offline --codex-mode skip --report /tmp/release-gate-report.json
```

Requirements when running the release gate:
- Start from a **clean git worktree** (`git status --porcelain` must be empty); otherwise stage `c10` fails with `C10_WORKTREE_DIRTY`.
- Write `--report` to a path **outside** the tracked repository tree (for example `/tmp/release-gate-report.json`) so the report file itself does not dirty the git worktree.
- Pass `--codex-mode skip` on standard runners or local environments without Codex CLI installed.
- Automated npm registry publishing and owner sign-off evidence (`c9 --final`) remain manual.

### Individual Guard Scripts

You can also run any individual guard script directly:

- `npm run check:leaks` (`scripts/check-leaks.mjs`) — scans tracked and untracked files for forbidden secret patterns, real IDs, local home paths, and tracked `.env` or `.runtime/` files.
- `npm run check:docs-onboarding` (`scripts/user-docs-onboarding-guard.mjs`) — validates the user onboarding documentation contract across `README.md`, `docs/QUICKSTART.md`, `docs/INTEGRATIONS.md`, `docs/AGENT-ONBOARDING.md`, and permission templates.
- `npm run check:links` (`scripts/docs-link-guard.mjs`) — checks relative Markdown links across `README.md`, `docs/`, and `skills/**/SKILL.md` and rejects banned internal vocabulary.
- `npm run check:arch` (`scripts/check-arch.mjs`) — enforces zero circular dependencies and one-way architectural layering across `src/**/*.mjs`.
- `npm run check:version` (`scripts/version-consistency-guard.mjs`) — verifies version consistency across `package.json`, docs, CLI `--version` outputs, and MCP server metadata.
- `npm run check:tarball` (`scripts/tarball-hygiene-guard.mjs`) — validates `package.json` metadata/allowlists, packed file list, size limits, and tarball content hygiene.

## Related Documentation

- `docs/AGENT-ONBOARDING.md` — targets end users configuring `agent-lark-ui` with Feishu/Lark credentials (not contributor verification).
- `docs/release-process.md` — documents the release-gate stages (`static`, `c1`–`c10`, `release-docs`, `all-offline`, `all`), exact-HEAD release sequence, and publish checklist.

## Guardrails

- Do not modify `package.json` `scripts`, `files`, `exports`, `bin`, or `dependencies` unless intentionally updating the corresponding expectations in `scripts/tarball-hygiene-guard.mjs`.
- Keep `.github/` workflow files and `AGENTS.md` outside the npm package `files` allowlist so `npm run check:tarball` remains green.
- Do not weaken, skip, or ignore non-zero exit codes from any verification script.
