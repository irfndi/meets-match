import { Effect, Schema } from "effect";
import type { Queue, Fetcher } from "@cloudflare/workers-types";
import { createLogger, NotificationPayload } from "@meetsmatch/cf-shared";

const log = createLogger("cf-worker.queue-consumer");

export interface NotificationMessage {
  notificationId: string;
  userId: string;
  type: string;
  payload?: Record<string, string | number | boolean>;
}

export class NotificationQueueProducer {
  constructor(
    private readonly queue: Queue,
    private readonly analytics?: AnalyticsEngineDataset,
  ) {}

  enqueue(message: NotificationMessage): Effect.Effect<void, Error, never> {
    return Effect.tryPromise({
      try: async () => {
        await this.queue.send(JSON.stringify(message));
        try {
          this.analytics?.writeDataPoint({
            blobs: [
              "notif_sent",
              "unknown",
              "unknown",
              "unknown",
              message.type,
            ],
            doubles: [1, Date.now(), 0],
            indexes: [message.userId],
          });
        } catch {
          // Analytics must never block delivery.
        }
      },
      catch: (error) =>
        error instanceof Error ? error : new Error(String(error)),
    });
  }
}

type Db = D1Database;

interface NotificationRow {
  id: string;
  status: string;
}

const dbRun = (
  db: Db,
  sql: string,
  ...params: unknown[]
): Effect.Effect<void, Error, never> =>
  Effect.tryPromise({
    try: async () => {
      await db
        .prepare(sql)
        .bind(...params)
        .run();
    },
    catch: (error) =>
      new Error(`${sql.split("\n")[0]?.trim() ?? "sql"}: ${String(error)}`),
  });

/** Like dbRun but returns `meta.changes` so the caller can gate on a successful
 *  atomic claim (e.g. `WHERE status IN (...)` for "pending" / "failed" rows). */
const dbRunWithChanges = (
  db: Db,
  sql: string,
  ...params: unknown[]
): Effect.Effect<{ changes: number }, Error, never> =>
  Effect.tryPromise({
    try: async () => {
      const result = await db
        .prepare(sql)
        .bind(...params)
        .run<{ changes: number }>();
      return { changes: Number(result.meta?.changes ?? 0) };
    },
    catch: (error) =>
      new Error(`${sql.split("\n")[0]?.trim() ?? "sql"}: ${String(error)}`),
  });

const dbFirst = <T = NotificationRow>(
  db: Db,
  sql: string,
  ...params: unknown[]
): Effect.Effect<T | null, Error, never> =>
  Effect.tryPromise({
    try: async () => {
      const row = await db
        .prepare(sql)
        .bind(...params)
        .first<T>();
      return row ?? null;
    },
    catch: (error) =>
      new Error(`${sql.split("\n")[0]?.trim() ?? "sql"}: ${String(error)}`),
  });

const ack = (message: Message): Effect.Effect<void, never, never> =>
  Effect.sync(() => {
    message.ack();
  });

const retry = (message: Message): Effect.Effect<void, never, never> =>
  Effect.sync(() => {
    message.retry();
  });

export function persistAndEnqueue(
  db: D1Database,
  producer: NotificationQueueProducer,
  message: NotificationMessage,
): Effect.Effect<void, Error, never> {
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () =>
        db
          .prepare(
            `INSERT INTO notifications (id, user_id, type, channel, payload, status, priority, attempt_count, max_attempts, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, 5, CURRENT_TIMESTAMP)`,
          )
          .bind(
            message.notificationId,
            message.userId,
            message.type,
            "TELEGRAM",
            JSON.stringify(message.payload ?? {}),
          )
          .run(),
      catch: (error) => new Error(`persistNotification: ${String(error)}`),
    });

    // If enqueue fails the persisted row would be orphaned (status='pending'
    // forever with no queue message left to drive delivery). Compensate by
    // deleting the row so a future enqueue can recreate it cleanly.
    const enqueueResult = yield* producer.enqueue(message).pipe(Effect.result);

    if (enqueueResult._tag === "Failure") {
      yield* Effect.tryPromise({
        try: () =>
          db
            .prepare("DELETE FROM notifications WHERE id = ?")
            .bind(message.notificationId)
            .run(),
        catch: (error) =>
          new Error(`rollbackPersistedNotification: ${String(error)}`),
      }).pipe(
        Effect.tapError((err) =>
          Effect.sync(() =>
            log.error(
              "persistAndEnqueue",
              `Failed to rollback orphaned notification ${message.notificationId}`,
              { userId: message.userId },
              err,
            ),
          ),
        ),
        Effect.catch(() => Effect.void),
      );
      return yield* Effect.fail(enqueueResult.failure);
    }
  });
}

interface PendingRow {
  id: string;
  user_id: string;
  type: string;
  payload: string | null;
}

/**
 * Re-drives orphaned 'pending' rows whose enqueue never happened
 * (producer crash between INSERT and queue.send — see
 * formal/notifications NoOrphanPending). Sends queue copies for rows
 * pending over 5 minutes; the consumer's atomic claim + terminal
 * short-circuits make re-drives of already-delivered rows harmless.
 * Returns the number of messages successfully re-enqueued.
 */
export async function sweepPendingNotifications(
  db: D1Database,
  producer: NotificationQueueProducer,
): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT id, user_id, type, payload FROM notifications
       WHERE status = 'pending' AND created_at < datetime('now', '-5 minutes')
       LIMIT 100`,
    )
    .all<PendingRow>();
  let swept = 0;
  for (const row of results ?? []) {
    // Stored payloads are JSON text; the queue message carries an object.
    let payload: NotificationMessage["payload"];
    if (row.payload) {
      try {
        payload = JSON.parse(
          String(row.payload),
        ) as NotificationMessage["payload"];
      } catch {
        payload = undefined;
      }
    }
    const exit = await Effect.runPromiseExit(
      producer.enqueue({
        notificationId: String(row.id),
        userId: String(row.user_id),
        type: String(row.type),
        payload,
      }),
    );
    if (exit._tag === "Success") swept++;
  }
  return swept;
}

export class NotificationQueueConsumer {
  constructor(
    private readonly db: Db,
    private readonly botService: Fetcher,
    private readonly internalSecret?: string,
  ) {}

  async processBatch(batch: MessageBatch): Promise<void> {
    // Messages are independent and processOne claims atomically, so a
    // bounded-concurrency fan-out is safe (duplicate deliveries still
    // single-deliver via the claim). 5 bounds bot-service pressure.
    await Effect.runPromise(
      Effect.forEach(
        batch.messages,
        (message) =>
          this.processOne(message).pipe(
            Effect.tapError((error) =>
              Effect.sync(() =>
                log.error(
                  "processBatch",
                  `defect processing message: ${String(error)}`,
                ),
              ),
            ),
            Effect.catch(() => retry(message)),
          ),
        { concurrency: 5, discard: true },
      ),
    );
  }

  private processOne(message: Message): Effect.Effect<void, Error, never> {
    const db = this.db;
    const botService = this.botService;
    const internalSecret = this.internalSecret;
    return Effect.gen(function* () {
      const raw = String(message.body);
      let body: NotificationMessage;
      try {
        body = JSON.parse(raw) as NotificationMessage;
      } catch {
        log.warn("processOne", "Invalid JSON in message body, discarding");
        return yield* ack(message);
      }
      // In-flight legacy messages carry payload as a JSON string;
      // normalize to an object once so downstream sees one shape.
      const payloadAsRecord = Schema.decodeUnknownOption(NotificationPayload)(
        body.payload,
      );
      if (payloadAsRecord._tag === "Some") {
        body = { ...body, payload: payloadAsRecord.value };
      } else {
        const payloadAsString = Schema.decodeUnknownOption(Schema.String)(
          body.payload,
        );
        if (payloadAsString._tag === "Some") {
          try {
            const parsed = Schema.decodeUnknownOption(NotificationPayload)(
              JSON.parse(payloadAsString.value),
            );
            body = {
              ...body,
              payload: parsed._tag === "Some" ? parsed.value : {},
            };
          } catch {
            body = { ...body, payload: {} };
          }
        }
      }
      const notificationId = String(body.notificationId);

      const notification = yield* dbFirst<NotificationRow>(
        db,
        "SELECT id, status FROM notifications WHERE id = ?",
        notificationId,
      );

      if (!notification) {
        log.warn("processOne", `Notification ${notificationId} not found`);
        return yield* ack(message);
      }

      const status = String(notification.status);
      if (status === "delivered" || status === "dlq") {
        return yield* ack(message);
      }

      const result = yield* Effect.result(
        deliverOrMarkFailed(
          db,
          botService,
          internalSecret,
          body,
          notificationId,
        ),
      );

      if (result._tag === "Success") {
        return yield* ack(message);
      }

      log.error(
        "processOne",
        `delivery failed for ${notificationId}: ${result.failure.message}`,
      );
      return yield* retry(message);
    });
  }
}

function deliverOrMarkFailed(
  db: Db,
  botService: Fetcher,
  internalSecret: string | undefined,
  body: NotificationMessage,
  notificationId: string,
): Effect.Effect<void, Error, never> {
  return Effect.gen(function* () {
    // Atomic claim: only one consumer can transition a row from a retryable
    // status ('pending' or 'failed') into 'processing'. A row stuck in
    // 'processing' for over 2 minutes (holder crashed mid-delivery) is
    // reclaimable — this closes the lost-notification window modelled in
    // formal/notifications/NotificationQueueFixed.tla.
    const claim = yield* dbRunWithChanges(
      db,
      "UPDATE notifications SET status = 'processing', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND (status IN ('pending', 'failed') OR (status = 'processing' AND updated_at < datetime('now', '-2 minutes')))",
      notificationId,
    );

    if (claim.changes === 0) {
      // Either a concurrent consumer holds the claim, the row is stuck
      // in 'processing' (not yet stale), or it reached a terminal state
      // between our SELECT and the claim. Ack only terminal states;
      // otherwise fail so the message is retried/redelivered instead of
      // being acked away while its owner may be gone (formal finding).
      const current = yield* dbFirst(
        db,
        "SELECT * FROM notifications WHERE id = ?",
        notificationId,
      );
      if (current?.status === "delivered" || current?.status === "dlq") {
        log.info(
          "deliverOrMarkFailed",
          `Skipping ${notificationId} — already ${current.status}`,
        );
        return;
      }
      return yield* Effect.fail(
        new Error(
          `notification ${notificationId} already claimed (status=${current?.status ?? "missing"})`,
        ),
      );
    }

    const startTime = Date.now();

    // Transport errors leave the row in 'processing'; reset to 'failed' so
    // the retry can reclaim it via the atomic claim.
    const response = yield* Effect.tryPromise({
      try: () =>
        botService.fetch(
          new Request("http://bot/send-notification", {
            method: "POST",
            body: JSON.stringify({
              userId: body.userId,
              type: body.type,
              notificationId: body.notificationId,
              payload: body.payload,
            }),
            headers: (() => {
              const headers = new Headers({
                "Content-Type": "application/json",
              });
              if (internalSecret)
                headers.set("x-internal-secret", internalSecret);
              return headers;
            })(),
          }),
        ),
      catch: (error) => new Error(String(error)),
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((err) =>
        Effect.gen(function* () {
          yield* dbRun(
            db,
            "UPDATE notifications SET status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            `transport: ${err.message}`,
            notificationId,
          );
          yield* dbRun(
            db,
            `INSERT INTO notification_delivery_attempts (notification_id, status, error_message, duration_ms)
             VALUES (?, 'failed', ?, ?)`,
            notificationId,
            `transport: ${err.message}`,
            Date.now() - startTime,
          );
          return yield* Effect.fail(err);
        }),
      ),
    );

    const durationMs = Date.now() - startTime;
    const errorText: string | null = response.ok
      ? null
      : yield* Effect.tryPromise({
          try: () => response.text(),
          catch: (e) => new Error(String(e)),
        });

    if (response.ok) {
      yield* Effect.all(
        [
          dbRun(
            db,
            "UPDATE notifications SET status = 'delivered', delivered_at = CURRENT_TIMESTAMP WHERE id = ?",
            notificationId,
          ),
          dbRun(
            db,
            `INSERT INTO notification_delivery_attempts (notification_id, status, duration_ms)
             VALUES (?, 'success', ?)`,
            notificationId,
            durationMs,
          ),
        ],
        { concurrency: "unbounded" },
      );
      log.info(
        "deliverOrMarkFailed",
        `Delivered ${notificationId} in ${durationMs}ms`,
      );
      return;
    }

    if (response.status === 410) {
      // Terminal: 'dlq' (not 'failed') so processOne's delivered|dlq short-circuit
      // stops redelivery on subsequent redeliveries of the same message.
      yield* Effect.all(
        [
          dbRun(
            db,
            "UPDATE notifications SET status = 'dlq', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            errorText ?? "permanent failure",
            notificationId,
          ),
          dbRun(
            db,
            `INSERT INTO notification_delivery_attempts (notification_id, status, error_message, duration_ms)
             VALUES (?, 'failed', ?, ?)`,
            notificationId,
            errorText ?? "permanent failure",
            durationMs,
          ),
        ],
        { concurrency: "unbounded" },
      );
      log.warn(
        "deliverOrMarkFailed",
        `Permanent failure ${notificationId}: ${errorText ?? ""}`,
      );
      return;
    }

    // Transient failure: mark failed and bubble up so the caller retries.
    yield* Effect.all(
      [
        dbRun(
          db,
          "UPDATE notifications SET status = 'failed', last_error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          errorText ?? "transient failure",
          notificationId,
        ),
        dbRun(
          db,
          `INSERT INTO notification_delivery_attempts (notification_id, status, error_message, duration_ms)
           VALUES (?, 'failed', ?, ?)`,
          notificationId,
          errorText ?? "transient failure",
          durationMs,
        ),
      ],
      { concurrency: "unbounded" },
    );
    log.error(
      "deliverOrMarkFailed",
      `Failed ${notificationId}: ${errorText ?? "unknown"}`,
    );
    return yield* Effect.fail(
      new Error(errorText ?? `bot returned ${response.status}`),
    );
  });
}
