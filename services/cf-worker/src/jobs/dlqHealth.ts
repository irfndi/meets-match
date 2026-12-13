import * as Effect from "effect/Effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import {
  NotificationQueueProducer,
  sweepPendingNotifications,
} from "../notifications/queue.js";

const log = createLogger("cf-worker.dlqHealth");

const DLQ_ALERT_THRESHOLD = 100;

interface DlqCounts {
  dlq?: number | null;
  expired?: number | null;
}

export async function runDLQHealthCheck(env: Env): Promise<void> {
  log.info("runDLQHealthCheck", "Starting DLQ health check");

  const effect = Effect.tryPromise({
    try: async () => {
      const row = await env.DB.prepare(
        `SELECT SUM(status = 'dlq') AS dlq,
                SUM(status = 'dlq' AND dlq_at <= datetime('now', '-7 days')) AS expired
         FROM notifications`,
      ).first<DlqCounts>();
      return {
        dlqCount: Number(row?.dlq ?? 0),
        expiredCount: Number(row?.expired ?? 0),
      };
    },
    catch: (error) =>
      error instanceof Error ? error : new Error(String(error)),
  }).pipe(
    Effect.tap(({ dlqCount, expiredCount }) =>
      Effect.sync(() => {
        log.info("runDLQHealthCheck", `DLQ count: ${dlqCount}`);
        if (dlqCount > DLQ_ALERT_THRESHOLD) {
          log.error(
            "runDLQHealthCheck",
            `ALERT: DLQ has ${dlqCount} messages (threshold: ${DLQ_ALERT_THRESHOLD})`,
          );
        }
        if (expiredCount > 0) {
          log.info(
            "runDLQHealthCheck",
            `${expiredCount} expired DLQ messages (>7 days)`,
          );
        }
        log.info("runDLQHealthCheck", "Check complete");
      }),
    ),
  );

  try {
    // Re-drive orphaned pending rows (producer crash between INSERT
    // and queue.send) — runs on this job's 5-minute cadence.
    const swept = await sweepPendingNotifications(
      env.DB,
      new NotificationQueueProducer(env.NOTIFICATION_QUEUE),
    );
    if (swept > 0) {
      log.info(
        "runDLQHealthCheck",
        `Swept ${swept} orphaned pending notification(s)`,
      );
    }

    await Effect.runPromise(effect);
  } catch (error) {
    log.error(
      "runDLQHealthCheck",
      "Check failed",
      undefined,
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error;
  }
}
