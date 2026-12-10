import { Cause, Effect, Exit, pipe } from "effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared";
import {
  NotificationQueueProducer,
  persistAndEnqueue,
} from "../notifications/queue.js";

const log = createLogger("cf-worker.subscriptionReminders");

interface ExpiringUser {
  id: string;
  subscription_expires_at: string;
}

/**
 * Sends a one-time reminder 2–3 days before a paid subscription
 * expires (previously expiry was a silent downgrade at midnight with
 * no warning). Runs on the same daily cron slot as the downgrade job,
 * before it.
 */
export async function runSubscriptionRemindersJob(env: Env): Promise<void> {
  log.info("runSubscriptionRemindersJob", "Starting job");

  const effect = pipe(
    Effect.tryPromise({
      try: async () => {
        const { results } = await env.DB.prepare(
          `SELECT id, subscription_expires_at
           FROM users
           WHERE subscription_tier != 'free'
             AND subscription_expires_at IS NOT NULL
             AND datetime(subscription_expires_at) BETWEEN datetime('now', '+2 days') AND datetime('now', '+3 days')
             AND subscription_expiry_reminded_at IS NULL`,
        ).all<ExpiringUser>();
        return results ?? [];
      },
      catch: (error) => new Error(`fetchExpiringUsers: ${String(error)}`),
    }),
    Effect.flatMap((users) =>
      Effect.forEach(users, (user) => processExpiringUser(env, user), {
        concurrency: 5,
        discard: true,
      }),
    ),
  );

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

function processExpiringUser(
  env: Env,
  user: ExpiringUser,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    const userId = String(user.id);
    const producer = new NotificationQueueProducer(env.NOTIFICATION_QUEUE);
    const notificationId = crypto.randomUUID();

    const enqueueResult = yield* persistAndEnqueue(env.DB, producer, {
      notificationId,
      userId,
      type: "SUBSCRIPTION_EXPIRING",
      payload: JSON.stringify({ days: "3" }),
    }).pipe(Effect.result);

    if (enqueueResult._tag === "Failure") {
      log.error(
        "processExpiringUser",
        "Failed to enqueue expiry reminder",
        { userId },
        enqueueResult.failure,
      );
      return;
    }

    yield* Effect.tryPromise({
      try: async () => {
        await env.DB.prepare(
          "UPDATE users SET subscription_expiry_reminded_at = CURRENT_TIMESTAMP WHERE id = ?",
        )
          .bind(userId)
          .run();
      },
      catch: (error) => new Error(String(error)),
    }).pipe(Effect.catch(() => Effect.void));

    log.info("processExpiringUser", `Sent expiry reminder to ${userId}`);
  });
}
