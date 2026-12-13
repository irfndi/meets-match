import * as Effect from "effect/Effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import { runEffect } from "@meetsmatch/cf-shared/run-effect";
const log = createLogger("cf-worker.cleanup");

const dbRun = (
  db: D1Database,
  sql: string,
  ...params: unknown[]
): Effect.Effect<D1Result, Error, never> =>
  Effect.tryPromise({
    try: () =>
      db
        .prepare(sql)
        .bind(...params)
        .run(),
    catch: (error) =>
      new Error(`${sql.split("\n")[0]?.trim() ?? "sql"}: ${String(error)}`),
  });

/**
 * Cleanup job:
 * 1. Expire stale pending likes (>30 days) → reset liker's action to none
 * 2. Hide profiles from matches after 14 days of inactivity
 * 3. Clean old profile_views (>90 days)
 *
 * Deliberately NOT done here (retention): mutual matches are never
 * wiped and media is never deleted for inactivity — both destroyed
 * returning users' assets. Reactivation unhides on activity
 * (cf-api updateLastActive).
 */
export async function runCleanupJob(env: Env): Promise<void> {
  try {
    await runEffect(cleanupEffect(env));
  } catch (error) {
    log.error(
      "runCleanupJob",
      "Job failed",
      undefined,
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error instanceof Error ? error : new Error(String(error));
  }
}

function cleanupEffect(env: Env): Effect.Effect<void, Error, never> {
  const db = env.DB;
  return Effect.gen(function* () {
    const now = new Date();
    const likeExpireCutoff = new Date(
      now.getTime() - 30 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const hideCutoff = new Date(
      now.getTime() - 14 * 24 * 60 * 60 * 1000,
    ).toISOString();
    const viewCutoff = new Date(
      now.getTime() - 90 * 24 * 60 * 60 * 1000,
    ).toISOString();

    // 1. Expire stale pending likes (>30 days)
    const [likes1, likes2] = yield* Effect.all(
      [
        dbRun(
          db,
          `UPDATE matches
           SET user1_action = 'none', status = 'pending', updated_at = CURRENT_TIMESTAMP
           WHERE user1_action = 'like' AND user2_action = 'none' AND updated_at < ?`,
          likeExpireCutoff,
        ),
        dbRun(
          db,
          `UPDATE matches
           SET user2_action = 'none', status = 'pending', updated_at = CURRENT_TIMESTAMP
           WHERE user2_action = 'like' AND user1_action = 'none' AND updated_at < ?`,
          likeExpireCutoff,
        ),
      ],
      { concurrency: "unbounded" },
    );
    log.info(
      "runCleanupJob",
      `Expired ${(likes1.meta?.changes ?? 0) + (likes2.meta?.changes ?? 0)} stale pending likes`,
    );

    // 2. Hide profiles after 14 days of inactivity
    const hidden = yield* dbRun(
      db,
      `UPDATE users
       SET hidden_from_matches = 1
       WHERE hidden_from_matches = 0
         AND (last_active IS NULL OR last_active < ?)`,
      hideCutoff,
    );
    log.info(
      "runCleanupJob",
      `Hidden ${hidden.meta?.changes ?? 0} inactive profiles from matches`,
    );

    // 3. Clean old profile_views (>90 days)
    const viewCleanup = yield* dbRun(
      db,
      `DELETE FROM profile_views WHERE viewed_at < ?`,
      viewCutoff,
    );
    log.info(
      "runCleanupJob",
      `Removed ${viewCleanup.meta?.changes ?? 0} old profile view records`,
    );
  });
}
