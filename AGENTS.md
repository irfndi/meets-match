# MeetMatch — minimal instructions

Commands (package.json / Makefile): `pnpm install`, `pnpm dev`,
`pnpm test`, `pnpm lint`, `pnpm typecheck:fast`, `pnpm format:check`,
`pnpm policy:check`, `pnpm deploy:dev`, `pnpm deploy:prod` (CI preferred:
main → dev, v* tag → prod; `--yes` mandatory, `--adopt` for prod).

Layout: infra in `alchemy.run.ts`; contracts/schemas in
`packages/cf-shared/src/contracts/`; cf-api `src/http/router.ts` +
`src/models/`; cf-bot `src/index.ts` + `src/handlers/`; cf-worker
`src/index.ts` + `src/jobs/`. Tests co-located in `__tests__/`.

Conventions enforced by tooling — obey the checkers: `.oxlintrc.json`
(incl. anti-slop rules in `tools/oxlint/anti-slop/rules/`),
`scripts/check-repo-policy.mjs` (`pnpm policy:check`). Models:
`Effect.tryPromise` + `Effect.gen` (copy `MatchRepository.create/like`),
unwrap via `runEffect` from cf-shared. Errors: ValidationError→400,
NotFoundError→404, DatabaseError→500. Relative imports use `.js`.
SQL via `.bind()` only. Conventional commit PR titles.
R2 is disabled on the account: alchemy deploy fails at the R2 read —
deploy prod via the `deploy-wrangler` workflow (`deploy/wrangler/*.toml`,
keep in sync with `alchemy.run.ts`) until R2 is enabled.
