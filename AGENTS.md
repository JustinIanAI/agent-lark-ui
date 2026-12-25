# Repository Agent & Local Verification Guide

This file documents the local verification commands and repository guardrails for `agent-lark-ui` so contributors and coding agents run the exact same checks executed by `.github/workflows/ci.yml`.

## Prerequisites

- **Node.js**: `>=22.0.0` (CI tests Node.js `22` and `24`).
- **Dependencies**: Install deterministically from `package-lock.json` before running tests or checks:

```bash
npm ci
```

## Local Verification Commands (CI Parity)

Run these commands from the repository root before opening or updating a pull request. The first four commands match the steps in `.github/workflows/ci.yml` and must exit `0`:

```bash
# Static checks (CI job: static-checks, Node.js 22)
npm run typecheck
npm run lint
npm run build

# Test suite (CI job: test, Node.js 22 & 24)
npm test

# Offline release gate (optional locally; requires a clean worktree and ephemeral HOME)
npm run gate:release -- --stage all-offline --json
```

### What Each Top-Level Script Runs

- `npm run typecheck` — runs `npm run check:arch` to verify zero circular dependencies and one-way layering boundaries across `src/**/*.mjs`.
- `npm run lint` — runs `npm run check:leaks && npm run check:docs-onboarding && npm run check:links`.
- `npm run build` — runs `npm run check:version && npm run check:tarball` to validate version consistency and npm tarball hygiene.
- `npm test` — runs `node --test test/*.test.mjs`.
- `npm run gate:release` — runs `node scripts/release-gate/run-gate.mjs` for staged offline and release-readiness verification (pass flags after `--`, e.g. `npm run gate:release -- --stage all-offline --json`).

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
