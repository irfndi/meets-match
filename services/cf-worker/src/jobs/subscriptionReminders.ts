import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import {
  NotificationQueueProducer,
  persistAndEnqueueMany,
  type NotificationMessage,
} from "../notifications/queue.js";

const log = createLogger("cf-worker.subscriptionReminders");

interface ExpiringUser {
  id: string;
  subscription_expires_at: string;
}

interface ExpiringPlan {
  userId: string;
  notification: NotificationMessage;
}

/**
 * Sends a one-time reminder 2–3 days before a paid subscription
 * expires (previously expiry was a silent downgrade at midnight with
 * no warning). Runs on the same daily cron slot as the downgrade job,
 * before it.
 */
export async function runSubscriptionRemindersJob(env: Env): Promise<void> {
  log.info("runSubscriptionRemindersJob", "Starting job");

  const effect = Effect.gen(function* () {
    const users = yield* Effect.tryPromise({
      try: async () => {
        const { results } = await env.DB.prepare(
          `SELECT id, subscription_expires_at
           FROM users
           WHERE subscription_tier != 'free'
             AND subscription_expires_at IS NOT NULL
             AND datetime(subscription_expires_at) BETWEEN datetime('now', '+2 days') AND datetime('now', '+3 days')
             AND subscription_expiry_reminded_at IS NULL
           LIMIT 300`,
        ).all<ExpiringUser>();
        return results ?? [];
      },
      catch: (error) => new Error(`fetchExpiringUsers: ${String(error)}`),
    });
    if (users.length === 0) return;

    const plans = yield* Effect.forEach(
      users,
      (user) => Effect.sync(() => planExpiringUser(user)),
      { concurrency: 5 },
    );
    const producer = new NotificationQueueProducer(env.NOTIFICATION_QUEUE);
    const succeeded = yield* persistAndEnqueueMany(
      env.DB,
      producer,
      plans.map((plan) => plan.notification),
    );
    const succeededIds = new Set(
      succeeded.map((message) => message.notificationId),
    );
    const succeededPlans = plans.filter((plan) =>
      succeededIds.has(plan.notification.notificationId),
    );
    if (succeededPlans.length === 0) {
      log.error(
        "runSubscriptionRemindersJob",
        `Failed to enqueue any of ${plans.length} expiry reminders`,
      );
      return;
    }

    yield* Effect.tryPromise({
      try: async () => {
        await env.DB.batch(
          succeededPlans.map((plan) =>
            env.DB.prepare(
              "UPDATE users SET subscription_expiry_reminded_at = CURRENT_TIMESTAMP WHERE id = ?",
            ).bind(plan.userId),
          ),
        );
      },
      catch: (error) => new Error(String(error)),
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() =>
          log.error(
            "runSubscriptionRemindersJob",
            "Failed to mark users as reminded",
            { count: succeededPlans.length },
            error,
          ),
        ),
      ),
      Effect.catch(() => Effect.void),
    );

    log.info(
      "runSubscriptionRemindersJob",
      `Enqueued ${succeededPlans.length} of ${plans.length} expiry reminders`,
    );
  });

  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isFailure(exit)) {
    const failure = Cause.findErrorOption(exit.cause);
    log.error(
      "runSubscriptionRemindersJob",
      "Job failed",
      undefined,
      failure._tag === "Some" ? failure.value : exit.cause,
    );
    throw failure._tag === "Some"
      ? failure.value
      : new Error(String(exit.cause));
  }
  log.info("runSubscriptionRemindersJob", "Job complete");
}

function planExpiringUser(user: ExpiringUser): ExpiringPlan {
  const userId = String(user.id);
  return {
    userId,
    notification: {
      notificationId: crypto.randomUUID(),
      userId,
      type: "SUBSCRIPTION_EXPIRING",
      payload: { days: "3" },
    },
  };
}
