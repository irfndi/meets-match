import * as Cloudflare from "@alchemy.run/cloudflare";
import { Stack, Stage } from "alchemy";
import { Config, Effect, Redacted } from "effect";

/**
 * MeetMatch — Infrastructure as Effects.
 *
 * Declares the four Workers (cf-api, cf-bot, cf-worker, cf-tail) and every
 * Cloudflare resource they use (D1, KV, R2, Queues, Analytics Engine),
 * replacing the per-service `wrangler.toml` files.
 *
 * Workers are declared in async mode (`env` props + classic
 * `(request, env, ctx)` entry shapes), so the service source code keeps its
 * existing `Env` interfaces and handler wiring unchanged.
 *
 * Stage model mirrors the old wrangler environments:
 *   - `dev`  — meetsmatch-dev resources, no cron triggers
 *   - `prod` — production resources; adopts the pre-existing physical
 *     resources on first deploy
 *
 * Adoption: existing cloud resources (D1 `meetsmatch`, R2
 * `meetsmatch-media`, queues, datasets) are taken over with
 * `pnpm alchemy deploy --stage prod --adopt` — run `alchemy plan` first.
 * KV namespaces get fresh unique titles (see README "Alchemy migration").
 */
export default Stack(
  "meetsmatch",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const stage = yield* Stage;
    const isProd = stage === "prod";
    const environment = isProd ? "production" : "development";

    // ── Shared data resources ────────────────────────────────────────────
    const DB = yield* Cloudflare.D1.Database("DB", {
      name: isProd ? "meetsmatch" : "meetsmatch-dev",
      // beta.88 renamed the input prop to `migrations` (migrationsDir is
      // output-only now); the old name silently skipped ALL migrations.
      migrations: "./services/cf-api/migrations",
    });
    const KV = yield* Cloudflare.KV.Namespace("KV", {
      // Unique titles: the old wrangler namespaces are not adopted (their
      // titles are ambiguous); fresh namespaces are created per stage.
      title: isProd ? "meetsmatch-kv" : "meetsmatch-kv-dev",
    });
    const MEDIA = yield* Cloudflare.R2.Bucket("Media", {
      name: "meetsmatch-media",
    });
    const NOTIFICATIONS = yield* Cloudflare.Queues.Queue("Notifications", {
      name: isProd ? "notification-queue" : "notification-queue-dev",
    });
    const DLQ = yield* Cloudflare.Queues.Queue("Dlq", {
      name: isProd ? "dlq" : "dlq-dev",
    });
    const BOT_ERRORS = yield* Cloudflare.AnalyticsEngine.Dataset("BotErrors", {
      dataset: "bot_errors",
    });
    const BOT_METRICS = yield* Cloudflare.AnalyticsEngine.Dataset(
      "BotMetrics",
      {
        dataset: "bot_metrics",
      },
    );

    // Shared service secret: required in prod (fail at deploy time when
    // CI secret is empty), optional in dev where unset means fail-open
    // for local service-binding-only traffic. The cf-api router also
    // fails closed in production if this is ever empty at runtime.
    const apiSecret = isProd
      ? Config.Redacted("API_SECRET")
      : Config.Redacted("API_SECRET").pipe(
          Config.withDefault(Redacted.make("")),
        );
    // Human-admin secret (error-report status endpoint only). Optional
    // binding; the endpoint fails closed (503) when unset.
    const adminSecret = Config.Redacted("ADMIN_SECRET").pipe(
      Config.withDefault(Redacted.make("")),
    );

    // ── Workers ──────────────────────────────────────────────────────────
    const Api = yield* Cloudflare.Worker("Api", {
      name: isProd ? "meetsmatch-api" : "meetsmatch-api-dev",
      main: "./services/cf-api/src/index.ts",
      env: {
        DB,
        KV,
        NOTIFICATION_QUEUE: NOTIFICATIONS,
        MEDIA_BUCKET: MEDIA,
        ENVIRONMENT: environment,
        API_SECRET: apiSecret,
        ADMIN_SECRET: adminSecret,
      },
    });

    // Tail consumer is prod-only: it logs every bot event, and a dev-stage
    // consumer would multiply the free-plan request/log budget for nothing.
    const Tail = isProd
      ? yield* Cloudflare.Worker("Tail", {
          name: "meetsmatch-tail",
          main: "./services/cf-tail/src/index.ts",
          env: { ANALYTICS: BOT_METRICS },
        })
      : undefined;

    const botEnv = {
      DB,
      KV,
      API_SERVICE: Api,
      MEDIA_BUCKET: MEDIA,
      ERROR_ANALYTICS: BOT_ERRORS,
      METRICS_ANALYTICS: BOT_METRICS,
      ENVIRONMENT: environment,
      // Each stage talks to its own Telegram bot: prod uses BOT_TOKEN, dev
      // uses BOT_TOKEN_DEV so the staging bot never replies as the prod bot.
      BOT_TOKEN: Config.Redacted(isProd ? "BOT_TOKEN" : "BOT_TOKEN_DEV"),
      TELEGRAM_WEBHOOK_SECRET: isProd
        ? Config.Redacted("TELEGRAM_WEBHOOK_SECRET")
        : Config.Redacted("TELEGRAM_WEBHOOK_SECRET").pipe(
            Config.withDefault(Redacted.make("")),
          ),
      API_SECRET: apiSecret,
      ADMIN_CHAT_ID: Config.String("ADMIN_CHAT_ID").pipe(
        Config.withDefault(""),
      ),
      ADMIN_SECRET: adminSecret,
    };

    const Bot = yield* Cloudflare.Worker("Bot", {
      name: isProd ? "meetsmatch-bot" : "meetsmatch-bot-dev",
      main: "./services/cf-bot/src/index.ts",
      // Dev has no cron triggers (Workers Free allows 5 per account).
      crons: isProd ? ["0 */6 * * *"] : [],
      tailConsumers: Tail ? [Tail] : [],
      env: botEnv,
    });

    const Worker = yield* Cloudflare.Worker("Worker", {
      name: isProd ? "meetsmatch-worker" : "meetsmatch-worker-dev",
      main: "./services/cf-worker/src/index.ts",
      // Two triggers keep the account within the 5-cron free-plan allowance:
      // hourly (branches on UTC hour for the daily jobs) + 15-minute DLQ
      // sweep. Dev has no cron triggers.
      crons: isProd ? ["0 * * * *", "*/15 * * * *"] : [],
      env: {
        DB,
        KV,
        NOTIFICATION_QUEUE: NOTIFICATIONS,
        API_SERVICE: Api,
        BOT_SERVICE: Bot,
        API_SECRET: apiSecret,
        METRICS_ANALYTICS: BOT_METRICS,
      },
    });

    // ── Queue consumers (async worker: `queue` handler in cf-worker) ────
    yield* Cloudflare.Queues.Consumer("NotificationConsumer", {
      queueId: NOTIFICATIONS.queueId,
      scriptName: Worker.workerName,
      deadLetterQueue: DLQ.queueName,
      settings: { batchSize: 10, maxRetries: 3, maxWaitTimeMs: 30_000 },
    });
    yield* Cloudflare.Queues.Consumer("DlqConsumer", {
      queueId: DLQ.queueId,
      scriptName: Worker.workerName,
      settings: { batchSize: 1, maxRetries: 0 },
    });
  }),
);
