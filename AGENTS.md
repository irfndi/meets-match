# MeetMatch — Agent Router

Thin router: enforceable rules live in lint/CI/tests, not prose. This file
holds only traps, taste, and concrete pointers. Do not grow it — add a check
(`pnpm policy:check`, `.oxlintrc.json`, types, tests) instead.

## Commands (source of truth: `package.json` scripts, `Makefile`)

- Setup: `pnpm install` (postinstall regenerates version files — never edit
  `src/lib/version.ts` by hand; enforced untracked).
- `pnpm dev` · `pnpm test` · `pnpm lint` · `pnpm typecheck:fast` (hard CI
  gate) / `typecheck:safe` · `pnpm format` / `format:check` ·
  `pnpm policy:check` · `pnpm verify:notifications` (TLA+, CI step).
- Deploy: `pnpm deploy:dev` / `deploy:prod`. TRAP: `--yes` is mandatory
  (alchemy exits without applying in non-interactive terminals; script-
  enforced). Prefer CI: push to `main` deploys dev; `v*` tags without a
  prerelease suffix deploy prod (`--adopt`); prerelease tags deploy dev.
  Local deploys read the checked-out `version.ts` — regenerate first
  (`pnpm exec tsx scripts/generate-version.ts`, `CF_ENV=production` for prod)
  or the deployed version/environment will be stale.
- Local D1: `make db-check` (wrangler dev tooling only).

## Where things live (read code, not prose)

- Infra — Workers, resources, bindings, secrets, crons, migrations dir:
  `alchemy.run.ts`. Declare new bindings there, never in `wrangler.toml`
  (only tracked one: `services/cf-api/wrangler.toml`, local D1 tooling).
- Contracts/schemas/errors: `packages/cf-shared/src/contracts/`,
  `errors.ts`. Unwrap helper: `packages/cf-shared/src/run-effect.ts`
  (tests: `@meetsmatch/cf-shared/testing`).
- cf-api: `src/http/router.ts` (dispatch), `src/models/` (D1 repositories).
  cf-bot: `src/index.ts` (all handler registration), `src/handlers/`,
  `src/menus/`, `src/lib/`. cf-worker: `src/index.ts` (scheduled + queue),
  `src/jobs/`, `src/notifications/queue.ts`. cf-tail: AE tail consumer.
- Migrations: `services/cf-api/migrations/NNNN_name.sql`, contiguous
  (policy-enforced). Applied by alchemy on deploy.

## Hard rules (enforced — obey the checker, not this list)

- `pnpm policy:check` (`scripts/check-repo-policy.mjs`): no tracked
  plan/archive/screenshot/agent-state paths; markdown byte caps; no tracked
  secrets; wrangler allowlist; migration sequence; `setMyCommands` only in
  `scripts/setup-bot-commands.ts` (rate-limit why: registering per-request
  in the webhook handler burns BotFather quota); `bot.command/on` only in
  `cf-bot/src/index.ts`; no bundler deps (alchemy bundles); deploy
  `--yes`/`--adopt`; effect↔platform and alchemy↔cloudflare version
  coupling, oxlint trio exact-pinned (tsgo only ships artifacts for specific
  oxlint versions); tests co-located in `__tests__/`; no CORS headers
  (API is internal-only); no living-plan prose in docs.
- oxlint (`.oxlintrc.json`): `anti-slop/*` rules (fix recipes live in each
  rule file under `tools/oxlint/anti-slop/rules/`); `effecttsgo/outdated-api`
  = error (Effect v4 names — the message tells you the replacement);
  `import/extensions` = `.js` always on relative imports; `global-console`
  warns repo-wide and is an **error in cf-api HTTP handlers** — use
  `createLogger` from cf-shared, never bare `console.*` there.
- Effect shape: models use `Effect.tryPromise({ try, catch })` leaf helpers
  composed with `Effect.gen` (copy `MatchRepository.create/like` in
  `services/cf-api/src/models/match.ts`); unwrap only via shared `runEffect`.
  Errors: `ValidationError` → 400, `NotFoundError` → 404, `DatabaseError` →
  500 (types in cf-shared `errors.ts`). KNOWN DEBT:
  `anti-slop/no-run-promise-in-try-promise` warns at 8 sites in `match.ts`
  (dislike/skip/undo/getPotentialMatches not yet S1-migrated; ~45
  `global-console` warnings in cf-bot/cf-worker pending logger migration).
- Tests: co-located `__tests__/`, bug-named (title/comment names the bug it
  catches); coverage thresholds in `vitest.config.ts`, enforced in CI.

## Traps (not enforceable — read before touching)

- Alchemy beta.88 state store is v9: CI auto-upgrades v8→v9 in place; a
  local plan may stop at state load — run `alchemy state bootstrap` if asked.
- KV namespaces are NOT adopted on deploy (ambiguous titles): fresh
  namespaces per stage; delete the old ones from the dashboard after cutover.
- R2 must be enabled on the Cloudflare account (dashboard opt-in) or
  planning fails `Forbidden: Please enable R2...` — external ops boundary.
- `ADMIN_SECRET`/`ADMIN_CHAT_ID` are not set by CI: the error-report admin
  endpoint fails closed (503) and admin chat is unset until bound in the
  deploy environment.
- SQL: `.bind()` parameters only. Dynamic identifiers already in models
  (update-field lists, `IN (?,…)`, `LIMIT`) are the allowlisted patterns —
  copy them; never interpolate user values.
- Bot → API: new code calls cf-api via `ApiServiceClient`
  (`services/cf-bot/src/services/api-client.ts`); ~43 legacy direct
  `API_SERVICE.fetch` sites remain (consolidation backlog). Server-side
  limits are authoritative; bot pre-checks are display-only.
- Observability destinations are configured in the Cloudflare dashboard
  (Workers & Pages → Observability), wired via `Cloudflare.Worker`
  observability props in `alchemy.run.ts`.

## Taste (unlintable)

- Simplest implementation that fully meets current requirements; no
  backward-compat layers, speculative config, or premature abstraction.
  Grow in layers from a working end-to-end slice.
- Prefer established libraries already in `package.json` (check their types
  first) over hand-rolled equivalents.
- Conventional commits `feat:`/`fix:`/`refactor:`/`chore:`/`test:` —
  PR titles enforced in CI. English code, comments, and docs.

## Formal verification

- `formal/notifications/NotificationQueueFixed.tla` (everystate, no Java):
  `pnpm verify:notifications`. Method + sync protocol:
  `skills/verify-notification-queue/SKILL.md`.
- Age arithmetic (Lean 4.34.0 core, no Mathlib):
  `formal/age/Age.lean` — `pnpm verify:age`. Proves a port of
  `computeAgeFromBirthDate` (validity incl. leap Feb 29, monotonicity,
  birthday-exact increment, 12–80 gate characterization); parsing/clock
  glue stays covered by TS tests. Keep spec and `preferences.ts` in sync.

## Pointers

- Humans: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`.
- Outside the repo: Cloudflare dashboard (R2 enablement, KV cleanup,
  observability), GitHub Actions secrets (`CLOUDFLARE_*`, `BOT_TOKEN*`,
  `TELEGRAM_WEBHOOK_SECRET`, `API_SECRET`), BotFather via
  `scripts/setup-bot-commands.ts`.
