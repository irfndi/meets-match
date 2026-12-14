import * as Effect from "effect/Effect";
import type { Queue, Fetcher } from "@cloudflare/workers-types";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import {
  isStringValue,
  parseNotificationPayload,
} from "@meetsmatch/cf-shared/guards";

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
        this.recordSent(message);
      },
      catch: (error) =>
        error instanceof Error ? error : new Error(String(error)),
    });
  }

  /**
   * Enqueues many messages with one `queue.sendBatch` call when the Queue
   * binding supports it. Without `sendBatch`, falls back to individual
   * sends and returns only the messages actually enqueued; a failed
   * `sendBatch` fails the whole batch (the caller compensates the chunk).
   * Analytics are recorded per successfully enqueued message.
   */
  enqueueBatch(
    messages: ReadonlyArray<NotificationMessage>,
  ): Effect.Effect<NotificationMessage[], Error, never> {
    const producer = this;
    return Effect.gen(function* () {
      if (messages.length === 0) return [];
      const sendBatch = producer.queue.sendBatch;
      if (sendBatch) {
        yield* Effect.tryPromise({
          try: async () => {
            await sendBatch.call(
              producer.queue,
              messages.map((message) => ({
                body: JSON.stringify(message),
              })),
            );
            for (const message of messages) {
              producer.recordSent(message);
            }
          },
          catch: (error) =>
            error instanceof Error ? error : new Error(String(error)),
        });
        return [...messages];
      }
      const sent: NotificationMessage[] = [];
      for (const message of messages) {
        const result = yield* producer.enqueue(message).pipe(Effect.result);
        if (result._tag === "Success") {
          sent.push(message);
        } else {
          log.error(
            "enqueueBatch",
            `Failed to enqueue ${message.notificationId}`,
            { userId: message.userId },
            result.failure,
          );
        }
      }
      return sent;
    });
  }

  private recordSent(message: NotificationMessage): void {
    try {
      this.analytics?.writeDataPoint({
        blobs: ["notif_sent", "unknown", "unknown", "unknown", message.type],
        doubles: [1, Date.now(), 0],
        indexes: [message.userId],
      });
    } catch {
      // Analytics must never block delivery.
    }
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

const INSERT_NOTIFICATION_SQL = `INSERT INTO notifications (id, user_id, type, channel, payload, status, priority, attempt_count, max_attempts, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, 5, CURRENT_TIMESTAMP)`;

const QUEUE_SEND_BATCH_SIZE = 100;

function insertNotificationStatement(
  db: D1Database,
  message: NotificationMessage,
): D1PreparedStatement {
  return db
    .prepare(INSERT_NOTIFICATION_SQL)
    .bind(
      message.notificationId,
      message.userId,
      message.type,
      "TELEGRAM",
      JSON.stringify(message.payload ?? {}),
    );
}

export function persistAndEnqueue(
  db: D1Database,
  producer: NotificationQueueProducer,
  message: NotificationMessage,
): Effect.Effect<void, Error, never> {
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => insertNotificationStatement(db, message).run(),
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

function deletePersistedNotifications(
  db: D1Database,
  messages: ReadonlyArray<NotificationMessage>,
): Effect.Effect<void, never, never> {
  if (messages.length === 0) return Effect.void;
  return Effect.tryPromise({
    try: async () => {
      await db.batch(
        messages.map((message) =>
          db
            .prepare("DELETE FROM notifications WHERE id = ?")
            .bind(message.notificationId),
        ),
      );
    },
    catch: (error) =>
      new Error(`rollbackPersistedNotifications: ${String(error)}`),
  }).pipe(
    Effect.tapError((err) =>
      Effect.sync(() =>
        log.error(
          "persistAndEnqueueMany",
          `Failed to rollback ${messages.length} orphaned notification(s)`,
          { count: messages.length },
          err,
        ),
      ),
    ),
    Effect.catch(() => Effect.void),
  );
}

/**
 * Batch form of `persistAndEnqueue`: inserts and enqueues chunk by chunk
 * (at most 100 per chunk, aligned with the queue send-batch size). A chunk
 * whose insert fails is skipped whole; a chunk whose enqueue fails is
 * compensated by deleting its persisted rows (same compensation as
 * `persistAndEnqueue`) and excluded from the result. Later chunks still
 * run. Returns only the messages successfully persisted and enqueued.
 * Never fails.
 */
export function persistAndEnqueueMany(
  db: D1Database,
  producer: NotificationQueueProducer,
  messages: ReadonlyArray<NotificationMessage>,
): Effect.Effect<NotificationMessage[], never, never> {
  return Effect.gen(function* () {
    if (messages.length === 0) return [];

    const succeeded: NotificationMessage[] = [];
    for (
      let start = 0;
      start < messages.length;
      start += QUEUE_SEND_BATCH_SIZE
    ) {
      const chunk = messages.slice(start, start + QUEUE_SEND_BATCH_SIZE);

      const insertResult = yield* Effect.tryPromise({
        try: async () => {
          await db.batch(
            chunk.map((message) => insertNotificationStatement(db, message)),
          );
        },
        catch: (error) => new Error(`persistNotifications: ${String(error)}`),
      }).pipe(Effect.result);

      if (insertResult._tag === "Failure") {
        // One bad statement discards the whole transactional chunk; fall
        // back to per-message persist so a single poison row cannot
        // starve its chunk-mates (they self-heal next cron otherwise,
        // but same-run delivery preserves the old isolation).
        log.error(
          "persistAndEnqueueMany",
          "Failed to persist chunk batch; falling back to per-message persist",
          { count: chunk.length },
          insertResult.failure,
        );
        for (const message of chunk) {
          const single = yield* persistAndEnqueue(db, producer, message).pipe(
            Effect.result,
          );
          if (single._tag === "Success") {
            succeeded.push(message);
          } else {
            log.error(
              "persistAndEnqueueMany",
              "Per-message persist also failed; skipping message",
              { notificationId: message.notificationId },
              single.failure,
            );
          }
        }
        continue;
      }

      const enqueueResult = yield* producer
        .enqueueBatch(chunk)
        .pipe(Effect.result);

      if (enqueueResult._tag === "Failure") {
        log.error(
          "persistAndEnqueueMany",
          `Failed to enqueue chunk of ${chunk.length}; deleting its persisted rows`,
          { count: chunk.length },
          enqueueResult.failure,
        );
        yield* deletePersistedNotifications(db, chunk);
        continue;
      }

      succeeded.push(...enqueueResult.success);
      const sentIds = new Set(
        enqueueResult.success.map((message) => message.notificationId),
      );
      const unsent = chunk.filter(
        (message) => !sentIds.has(message.notificationId),
      );
      if (unsent.length > 0) {
        log.error(
          "persistAndEnqueueMany",
          `Failed to enqueue ${unsent.length} notification(s); deleting their persisted rows`,
          { count: unsent.length },
        );
        yield* deletePersistedNotifications(db, unsent);
      }
    }

    return succeeded;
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
      const payloadAsRecord = parseNotificationPayload(body.payload);
      if (payloadAsRecord !== undefined) {
        body = { ...body, payload: payloadAsRecord };
      } else if (isStringValue(body.payload)) {
        try {
          body = {
            ...body,
            payload: parseNotificationPayload(JSON.parse(body.payload)) ?? {},
          };
        } catch {
          body = { ...body, payload: {} };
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
