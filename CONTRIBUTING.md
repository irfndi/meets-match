# Contributing

Conventions are enforced by tooling, not documented at length:
[AGENTS.md](AGENTS.md) is the thin router (traps + pointers). Gates in CI:
`pnpm lint` (oxlint rules in `.oxlintrc.json`), `pnpm format:check`,
`pnpm typecheck:fast` + `:safe`, `pnpm test` (coverage thresholds in
`vitest.config.ts`), `pnpm policy:check`
(`scripts/check-repo-policy.mjs`), `pnpm verify:notifications`.

- Commands: `package.json` scripts / `Makefile`.
- Tests co-located in `__tests__/`, named for the bug they catch.
- PR titles: conventional commits (`feat:`, `fix:`, `refactor:`, `chore:`,
  `test:`) — enforced in CI.
