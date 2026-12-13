import * as Effect from "effect/Effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import { runEffect } from "@meetsmatch/cf-shared/run-effect";
import { computeAgeFromBirthDate } from "@meetsmatch/cf-shared/preferences";
import {
  NotificationQueueProducer,
  persistAndEnqueueMany,
} from "../notifications/queue.js";

const log = createLogger("cf-worker.birthday");

interface BirthdayUser {
  id: string;
  first_name: string | null;
  birth_date: string;
}

interface MatchRow {
  match_user_id: string;
}

interface AgePlan {
  userId: string;
  age: number;
}

const isLeapYear = (y: number) =>
  (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

export async function runBirthdayJob(env: Env): Promise<void> {
  log.info("runBirthdayJob", "Starting birthday notification job");

  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const producer = new NotificationQueueProducer(
    env.NOTIFICATION_QUEUE,
    env.METRICS_ANALYTICS,
  );

  const effect = Effect.gen(function* () {
    const { results } = yield* Effect.tryPromise({
      try: () =>
        env.DB.prepare(
          `SELECT id, first_name, birth_date FROM users
           WHERE is_active = 1
           AND birth_date IS NOT NULL
           AND substr(birth_date, 6, 5) = ?`,
        )
          .bind(`${month}-${day}`)
          .all<BirthdayUser>(),
      catch: (error) => new Error(`fetchBirthdays: ${String(error)}`),
    });

    const birthdayUsers = (results ?? []) as BirthdayUser[];
    log.info(
      "runBirthdayJob",
      `Found ${birthdayUsers.length} birthday(s) today`,
    );

    let leapDayUsers: BirthdayUser[] = [];
    if (month === "02" && day === "28" && !isLeapYear(now.getFullYear())) {
      const { results: leapResults } = yield* Effect.tryPromise({
        try: () =>
          env.DB.prepare(
            `SELECT id, first_name, birth_date FROM users
             WHERE is_active = 1
             AND birth_date IS NOT NULL
             AND substr(birth_date, 6, 5) = ?`,
          )
            .bind("02-29")
            .all<BirthdayUser>(),
        catch: (error) => new Error(`fetchLeapBirthdays: ${String(error)}`),
      });
      leapDayUsers = (leapResults ?? []) as BirthdayUser[];
      log.info(
        "runBirthdayJob",
        `Found ${leapDayUsers.length} leap-day user(s) to refresh`,
      );
    }

    const ageRefreshUsers = [...birthdayUsers, ...leapDayUsers];
    const agePlanned = yield* Effect.forEach(
      ageRefreshUsers,
      (user) => Effect.sync(() => planAge(user, now)),
      { concurrency: 10 },
    );
    const agePlans = agePlanned.filter(
      (plan): plan is AgePlan => plan !== null,
    );
    if (agePlans.length > 0) {
      yield* Effect.tryPromise({
        try: async () => {
          await env.DB.batch(
            agePlans.map((plan) =>
              env.DB.prepare("UPDATE users SET age = ? WHERE id = ?").bind(
                plan.age,
                plan.userId,
              ),
            ),
          );
        },
        catch: (error) => new Error(String(error)),
      }).pipe(
        Effect.tapError((error) =>
          Effect.sync(() =>
            log.error(
              "runBirthdayJob",
              "Failed to refresh ages",
              { count: agePlans.length },
              error,
            ),
          ),
        ),
        Effect.catch(() => Effect.void),
      );
    }

    yield* Effect.forEach(
      birthdayUsers,
      (user) => notifyMatches(env, producer, user),
      { concurrency: 5, discard: true },
    );
  });

  try {
    await runEffect(effect);
    log.info("runBirthdayJob", "Job complete");
  } catch (error) {
    log.error(
      "runBirthdayJob",
      "Job failed",
      undefined,
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function planAge(user: BirthdayUser, today: Date): AgePlan | null {
  const userId = String(user.id);
  const birthDate = String(user.birth_date);
  let age = computeAgeFromBirthDate(birthDate);
  if (age == null) return null;

  const birthMonth = parseInt(birthDate.slice(5, 7), 10);
  const birthDay = parseInt(birthDate.slice(8, 10), 10);
  const isLeapDayBirth = birthMonth === 2 && birthDay === 29;
  const isFeb28NonLeap =
    today.getMonth() === 1 &&
    today.getDate() === 28 &&
    !isLeapYear(today.getFullYear());
  if (isLeapDayBirth && isFeb28NonLeap) age++;

  return { userId, age };
}

function notifyMatches(
  env: Env,
  producer: NotificationQueueProducer,
  user: BirthdayUser,
): Effect.Effect<void, never, never> {
  return Effect.gen(function* () {
    const birthdayUserId = String(user.id);
    const firstName = String(user.first_name || "Someone");

    const { results: matches } = yield* Effect.tryPromise({
      try: () =>
        env.DB.prepare(
          `SELECT
            CASE
              WHEN m.user1_id = ? THEN m.user2_id
              ELSE m.user1_id
            END as match_user_id
          FROM matches m
          JOIN users u ON u.id = CASE
            WHEN m.user1_id = ? THEN m.user2_id
            ELSE m.user1_id
          END
          WHERE m.status = 'matched'
          AND (m.user1_id = ? OR m.user2_id = ?)
          AND u.is_active = 1
          AND (u.is_sleeping = 0 OR u.is_sleeping IS NULL)`,
        )
          .bind(birthdayUserId, birthdayUserId, birthdayUserId, birthdayUserId)
          .all(),
      catch: (error) =>
        new Error(`fetchMatches ${birthdayUserId}: ${String(error)}`),
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() =>
          log.error(
            "fetchMatchesForBirthdayUser",
            "Matches query failed; treating as no matches",
            undefined,
            error,
          ),
        ),
      ),
      Effect.orElseSucceed(() => ({ results: [] as Array<unknown> })),
    );

    const matchIds = ((matches ?? []) as MatchRow[]).map((m) =>
      String(m.match_user_id),
    );
    log.info(
      "notifyMatches",
      `${firstName} has ${matchIds.length} mutual match(es)`,
    );

    if (matchIds.length === 0) return;
    const succeeded = yield* persistAndEnqueueMany(
      env.DB,
      producer,
      matchIds.map((matchUserId) => ({
        notificationId: crypto.randomUUID(),
        userId: matchUserId,
        type: "BIRTHDAY",
        payload: {
          message: `🎂 It's ${firstName}'s birthday today!\n\nSend them a message and make their day special! 💕`,
        },
      })),
    );
    if (succeeded.length < matchIds.length) {
      log.error(
        "notifyMatches",
        `Failed to notify ${matchIds.length - succeeded.length} of ${matchIds.length} match(es) about ${firstName}'s birthday`,
      );
    }
    log.info(
      "notifyMatches",
      `Notified ${succeeded.length} of ${matchIds.length} match(es) about ${firstName}'s birthday`,
    );
  });
}
