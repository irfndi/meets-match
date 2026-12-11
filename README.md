# MeetMatch

Telegram matchmaking bot on Cloudflare Workers (Grammy + Effect + D1/KV/R2):
users build a profile, browse curated matches, and chat in Telegram.

## Quickstart

```bash
cp .env.example .env   # BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, API_SECRET
pnpm install
pnpm dev               # whole stack locally (hot reload)
pnpm test              # vitest (coverage-gated in CI)
```

All commands: `package.json` scripts / `Makefile` (`make test|lint|deploy`).

- Agent + contributor conventions: [AGENTS.md](AGENTS.md) (enforced rules
  live in `.oxlintrc.json` and `pnpm policy:check`, not in prose).
- Security reporting: [SECURITY.md](SECURITY.md).
- Infrastructure (single source of truth): `alchemy.run.ts`.
