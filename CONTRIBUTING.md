# Contributing

The single source of truth for development on this repo is
[`AGENTS.md`](AGENTS.md) — architecture, commands, conventions, testing,
and deployment all live there. This file only covers the local setup
basics; when in doubt, AGENTS.md wins.

## Prerequisites

- Node 24 (matches CI; see `.github/workflows/ci.yml`)
- pnpm 11.1.2 (pinned via `packageManager` in `package.json`)

## Setup

```bash
pnpm install
cp .env.example .env   # fill in BOT_TOKEN etc. for local bot work
pnpm dev               # alchemy dev — whole stack locally
```

## Before opening a PR

```bash
pnpm test              # vitest run (full suite)
pnpm lint              # oxlint (type-aware, effecttsgo plugin)
pnpm format:check      # oxfmt
pnpm typecheck:fast    # tsgo per project
```

Use conventional commits (`feat:`, `fix:`, `refactor:`, `chore:`, `test:`).
Migrations live in `services/cf-api/migrations/`, numbered sequentially
and applied automatically by alchemy on deploy. Relative imports use
`.js` extensions. See AGENTS.md for the full conventions.
