# MeetMatch — minimal instructions

Commands (package.json / Makefile): `pnpm install`, `pnpm dev`,
`pnpm test`, `pnpm lint`, `pnpm typecheck:fast`, `pnpm format:check`,
`pnpm policy:check`, `pnpm deploy:dev`, `pnpm deploy:prod` (deploy runs from
its own workflow, `.github/workflows/deploy.yml`: main → dev, v* tag → prod;
`--yes` mandatory, `--adopt` for prod. `.github/workflows/ci.yml` is the code
gate only, so an infra outage cannot block merges).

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
R2 is disabled on the account, so BOTH deploy paths fail until someone enables
R2 in the Cloudflare dashboard (manual, account-level; no secret or workflow
change fixes it). `pnpm deploy:dev` / `pnpm deploy:prod` die while planning the
stack: `Forbidden: Please enable R2 through the Cloudflare Dashboard.` The
`deploy-wrangler` bridge (`deploy/wrangler/*.toml`) is NOT a workaround: it
skips alchemy's R2 read but the Worker upload still validates the binding and
fails with `R2 binding error for bucket 'meetsmatch-media': Please enable R2
through the Cloudflare Dashboard. [code: 10136]`. Only cf-tail (no R2 binding)
deploys cleanly. Bindings stay declared in `alchemy.run.ts`; the bridge configs
mirror it.
