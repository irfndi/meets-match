import * as Effect from "effect/Effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import { runEffect } from "@meetsmatch/cf-shared/run-effect";
import {
  NotificationQueueProducer,
  persistAndEnqueueMany,
  type NotificationMessage,
} from "../notifications/queue.js";

const log = createLogger("cf-worker.dailyActiveStates");

// One daily message per active user. The state determines the message type:
// - has pending likes  -> DAILY_LIKES_REMINDER
// - no swipes today    -> DAILY_EXPLORE_PROMPT
// - default            -> DAILY_ACTIVE_HAPPY

const BATCH_SIZE = 300;

const LIKES_REMINDER_VARIANTS: ReadonlyArray<(name: string) => string> = [
  (name) =>
    `${name}, people are waiting for you to like them back! 💕 Tap My Matches to see who.`,
  (name) =>
    `Hey ${name} — you've got new likes! Check them out before they expire ⏰`,
  (name) =>
    `${name}, someone special is hoping you'll notice them. See your new likes now 👀`,
];

const EXPLORE_PROMPT_VARIANTS: ReadonlyArray<(name: string) => string> = [
  (name) =>
    `${name}, fresh matches are waiting today! Take a quick look and find your spark ✨`,
  (name) =>
    `New profiles in your area, ${name} — don't miss out! Tap to see who's new 🔥`,
  (name) =>
    `Hey ${name}! Your daily recommendations are ready. Tap to discover someone new 💘`,
];

const HAPPY_VARIANTS: ReadonlyArray<(name: string) => string> = [
  (name) =>
    `Good to see you active, ${name}! Keep the streak going — there are great matches waiting 💪`,
  (name) =>
    `${name}, you showed up. That's the hardest part. Now go find your match! 🎯`,
  (name) =>
    `Hey ${name}! Quick reminder: your perfect match could be one swipe away 💫`,
];

function pickVariant(
  variants: ReadonlyArray<(n: string) => string>,
  index?: number,
) {
  const idx = index ?? Math.floor(Math.random() * variants.length);
  return variants[idx % variants.length];
}

interface DailyActiveUser {
  id: string;
  first_name: string | null;
  language: string | null;
  daily_swipes_used: number | null;
  has_pending_likes: number | null;
}

interface DailyPayload {
  message: string;
  action: "view_matches" | "find_match";
  state: string;
}

interface PickedDailyType {
  type: "DAILY_LIKES_REMINDER" | "DAILY_EXPLORE_PROMPT" | "DAILY_ACTIVE_HAPPY";
  message: (name: string) => string;
}

interface DailyPlan {
  userId: string;
  type: PickedDailyType["type"];
  notification: NotificationMessage;
}

export async function runDailyActiveStatesJob(env: Env): Promise<void> {
  log.info("dailyActiveStates", "Starting job");

  const now = new Date();

  const effect = Effect.gen(function* () {
    const candidates = yield* Effect.tryPromise({
      try: async () => {
        // `last_active` is SQLite CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS'),
        // not a JS ISO string — compare via datetime() so both sides match.
        const { results } = await env.DB.prepare(
          `SELECT id, first_name, language, last_active,
                  last_daily_message_at, last_daily_message_type,
                  daily_swipes_used, daily_likes_used,
                  EXISTS (
                    SELECT 1 FROM matches m
                    WHERE m.status = 'pending'
                      AND ((m.user1_id = users.id AND m.user2_action = 'like' AND m.user1_action = 'none')
                        OR (m.user2_id = users.id AND m.user1_action = 'like' AND m.user2_action = 'none'))
                      AND NOT EXISTS (
                        SELECT 1 FROM blocks b
                        WHERE (b.blocker_id = users.id AND b.blocked_id = CASE WHEN m.user1_id = users.id THEN m.user2_id ELSE m.user1_id END)
                           OR (b.blocker_id = CASE WHEN m.user1_id = users.id THEN m.user2_id ELSE m.user1_id END AND b.blocked_id = users.id)
                      )
                  ) AS has_pending_likes
           FROM users
           WHERE is_active = 1
             AND is_sleeping = 0
             AND is_profile_complete = 1
             AND datetime(last_active) >= datetime('now', '-1 day')
             AND (last_daily_message_at IS NULL
                  OR datetime(last_daily_message_at) <= datetime('now', '-1 day'))
           ORDER BY last_active ASC
           LIMIT ?`,
        )
          .bind(BATCH_SIZE)
          .all<DailyActiveUser>();
        return results ?? [];
      },
      catch: (error) => new Error(`fetchCandidates: ${String(error)}`),
    });
    log.info(
      "dailyActiveStates",
      `Found ${candidates.length} active candidates`,
    );
    if (candidates.length === 0) return;

    const plans = yield* Effect.forEach(
      candidates,
      (user) => Effect.sync(() => planDailyCandidate(user)),
      { concurrency: 5 },
    );
    const producer = new NotificationQueueProducer(
      env.NOTIFICATION_QUEUE,
      env.METRICS_ANALYTICS,
    );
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
        "dailyActiveStates",
        `Failed to enqueue any of ${plans.length} daily notifications`,
      );
      return;
    }

    const nowIso = now.toISOString();
    yield* Effect.tryPromise({
      try: async () => {
        await env.DB.batch(
          succeededPlans.map((plan) =>
            env.DB.prepare(
              `UPDATE users
               SET last_daily_message_at = ?,
                   last_daily_message_type = ?
               WHERE id = ?`,
            ).bind(nowIso, plan.type, plan.userId),
          ),
        );
      },
      catch: (error) => new Error(`updateLastDailyMessage: ${String(error)}`),
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() =>
          log.error(
            "dailyActiveStates",
            "Failed to record daily message timestamps",
            { count: succeededPlans.length },
            error,
          ),
        ),
      ),
      Effect.catch(() => Effect.void),
    );

    log.info(
      "dailyActiveStates",
      `Enqueued ${succeededPlans.length} of ${plans.length} daily notifications`,
    );
  });

  try {
    await runEffect(effect);
  } catch (error) {
    log.error(
      "dailyActiveStates",
      "Job failed",
      undefined,
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error instanceof Error ? error : new Error(String(error));
  }
  log.info("dailyActiveStates", "Job complete");
}

function pickType(
  hasPendingLikes: boolean,
  dailySwipesUsed: number,
): PickedDailyType {
  if (hasPendingLikes) {
    return {
      type: "DAILY_LIKES_REMINDER",
      message: pickVariant(LIKES_REMINDER_VARIANTS),
    } satisfies PickedDailyType;
  }
  if (dailySwipesUsed === 0) {
    return {
      type: "DAILY_EXPLORE_PROMPT",
      message: pickVariant(EXPLORE_PROMPT_VARIANTS),
    } satisfies PickedDailyType;
  }
  return {
    type: "DAILY_ACTIVE_HAPPY",
    message: pickVariant(HAPPY_VARIANTS),
  } satisfies PickedDailyType;
}

function planDailyCandidate(user: DailyActiveUser): DailyPlan {
  const id = String(user.id);
  const firstName = user.first_name ? String(user.first_name) : null;
  const lang = String(user.language || "en") as "en" | "id";

  const dailySwipesUsed =
    user.daily_swipes_used != null ? Number(user.daily_swipes_used) : 0;
  const hasPendingLikes = Number(user.has_pending_likes ?? 0) === 1;
  const { type, message: variant } = pickType(hasPendingLikes, dailySwipesUsed);

  const displayName = firstName ? firstName : lang === "id" ? "Kamu" : "There";
  const message = variant(displayName);

  const payload = {
    message,
    action: type === "DAILY_LIKES_REMINDER" ? "view_matches" : "find_match",
    state: type,
  } satisfies DailyPayload;

  return {
    userId: id,
    type,
    notification: {
      notificationId: crypto.randomUUID(),
      userId: id,
      type,
      payload,
    },
  };
}
