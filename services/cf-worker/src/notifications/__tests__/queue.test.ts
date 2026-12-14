import { Cause, Effect, Exit } from "effect";
import { describe, it, expect, vi } from "vitest";
import type { Queue, Fetcher, Message } from "@cloudflare/workers-types";
import {
  NotificationQueueProducer,
  NotificationQueueConsumer,
  persistAndEnqueue,
  persistAndEnqueueMany,
  type NotificationMessage,
} from "../../notifications/queue.js";

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

/** Notification row shape returned by the mock D1 query handler. */
interface MockNotificationRow {
  id: string;
  status: string;
}

interface MockD1Options {
  handler?: (
    sql: string,
    values: unknown[],
  ) => {
    results?: MockNotificationRow[];
  };
  /** Return value for each `.run()` call. Defaults to `{ changes: 1 }`. */
  runResult?: (sql: string, values: unknown[]) => { changes: number };
}

function createMockD1(options: MockD1Options = {}) {
  const handler =
    options.handler ?? (() => ({ results: [] as MockNotificationRow[] }));
  const mockD1 = {
    prepare: vi.fn((sql: string) => {
      return {
        bind: vi.fn((...values: unknown[]) => ({
          run: vi.fn(async () => {
            const runResult = options.runResult?.(sql, values) ?? {
              changes: 1,
            };
            return {
              success: true,
              meta: {
                changes: runResult.changes,
                last_row_id: 0,
                duration: 0,
              },
            };
          }),
          first: vi.fn(async () => {
            const result = await handler(sql, values);
            return result.results?.[0] ?? null;
          }),
          all: vi.fn(async () => {
            const result = await handler(sql, values);
            return { results: result.results ?? [] };
          }),
        })),
      };
    }),
    batch: vi.fn(async (statements: Array<{ run: () => Promise<unknown> }>) => {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      return results;
    }),
  };
  return castForTest<import("@cloudflare/workers-types").D1Database>(mockD1);
}

async function runEffect<A, E>(effect: Effect.Effect<A, E, never>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag === "Some") throw failure.value;
  throw new Error(String(exit.cause));
}

describe("persistAndEnqueue", () => {
  it("rolls back the persisted row when enqueue fails (no orphan)", async () => {
    const db = createMockD1();
    const queue = {
      send: vi.fn(() => Promise.reject(new Error("queue full"))),
    } as Queue & object;
    const producer = new NotificationQueueProducer(queue);

    await expect(
      runEffect(
        persistAndEnqueue(db, producer, {
          notificationId: "n1",
          userId: "u1",
          type: "LIKE",
        }),
      ),
    ).rejects.toThrow("queue full");

    const sqls = (db.prepare as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
      (c[0] as string).trim().split(/\s+/)[0]?.toUpperCase(),
    );
    expect(sqls).toContain("INSERT");
    expect(sqls).toContain("DELETE");
  });
});

describe("persistAndEnqueueMany", () => {
  const messages: NotificationMessage[] = [
    { notificationId: "n1", userId: "u1", type: "LIKE" },
    { notificationId: "n2", userId: "u2", type: "LIKE" },
  ];

  it("inserts all rows in one batch and enqueues via one sendBatch", async () => {
    const db = createMockD1();
    const sendBatch = vi.fn(async (_messages: Array<{ body: string }>) => {});
    const producer = new NotificationQueueProducer({
      send: vi.fn(async () => {}),
      sendBatch,
    } as Queue & object);

    const result = await runEffect(
      persistAndEnqueueMany(db, producer, messages),
    );

    expect(result).toEqual(messages);
    const batch = db.batch as ReturnType<typeof vi.fn>;
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toHaveLength(2);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    const sent = sendBatch.mock.calls[0][0] as Array<{ body: string }>;
    expect(sent.map((m) => JSON.parse(m.body).notificationId)).toEqual([
      "n1",
      "n2",
    ]);
  });

  it("chunks sendBatch at 100 messages", async () => {
    const db = createMockD1();
    const sendBatch = vi.fn(async (_messages: Array<{ body: string }>) => {});
    const producer = new NotificationQueueProducer({
      send: vi.fn(async () => {}),
      sendBatch,
    } as Queue & object);
    const many = Array.from({ length: 101 }, (_, i) => ({
      notificationId: `n${i}`,
      userId: `u${i}`,
      type: "LIKE",
    }));

    const result = await runEffect(persistAndEnqueueMany(db, producer, many));

    expect(result).toHaveLength(101);
    expect(sendBatch).toHaveBeenCalledTimes(2);
    expect((sendBatch.mock.calls[0][0] as unknown[]).length).toBe(100);
    expect((sendBatch.mock.calls[1][0] as unknown[]).length).toBe(1);
  });

  it("deletes the chunk's rows and returns an empty subset when sendBatch fails", async () => {
    const db = createMockD1();
    const sendBatch = vi.fn(async () => {
      throw new Error("queue full");
    });
    const producer = new NotificationQueueProducer({
      send: vi.fn(async () => {}),
      sendBatch,
    } as Queue & object);

    const result = await runEffect(
      persistAndEnqueueMany(db, producer, messages),
    );

    expect(result).toEqual([]);
    const batch = db.batch as ReturnType<typeof vi.fn>;
    // First batch: inserts. Second batch: compensating deletes.
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[1][0]).toHaveLength(2);
    const deleteSqls = (db.prepare as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((sql) => sql.startsWith("DELETE"));
    expect(deleteSqls).toHaveLength(2);
  });

  it("falls back to individual sends when sendBatch is missing, isolating failures", async () => {
    const db = createMockD1();
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("first fails"))
      .mockResolvedValue(undefined);
    const producer = new NotificationQueueProducer({ send } as Queue & object);

    const result = await runEffect(
      persistAndEnqueueMany(db, producer, messages),
    );

    expect(send).toHaveBeenCalledTimes(2);
    expect(result).toEqual([messages[1]]);
  });

  it("falls back to per-message persist when a chunk insert fails, and still sends later chunks", async () => {
    const db = createMockD1();
    (db.batch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("db down"),
    );
    const send = vi.fn(async (_body: string) => {});
    const sendBatch = vi.fn(async (_messages: Array<{ body: string }>) => {});
    const producer = new NotificationQueueProducer({
      send,
      sendBatch,
    } as Queue & object);
    const many = Array.from({ length: 101 }, (_, i) => ({
      notificationId: `n${i}`,
      userId: `u${i}`,
      type: "LIKE",
    }));

    const result = await runEffect(persistAndEnqueueMany(db, producer, many));

    // First chunk's batch INSERT failed whole; per-message fallback
    // persisted+sent those 100 individually, and the second chunk still
    // went through the batch path.
    expect(result).toHaveLength(101);
    expect(send).toHaveBeenCalledTimes(100);
    expect(sendBatch).toHaveBeenCalledTimes(1);
    const sent = sendBatch.mock.calls[0][0] as Array<{ body: string }>;
    expect(JSON.parse(sent[0].body).notificationId).toBe("n100");
  });

  it("returns [] for no messages without touching db or queue", async () => {
    const db = createMockD1();
    const sendBatch = vi.fn(async () => {});
    const producer = new NotificationQueueProducer({
      send: vi.fn(async () => {}),
      sendBatch,
    } as Queue & object);

    const result = await runEffect(persistAndEnqueueMany(db, producer, []));

    expect(result).toEqual([]);
    expect(db.batch).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });
});

describe("NotificationQueueConsumer", () => {
  function createConsumer(
    dbRows: MockNotificationRow[] = [],
    botResponse: { ok: boolean; text?: string } = { ok: true },
    runResult?: (sql: string, values: unknown[]) => { changes: number },
  ) {
    const db = createMockD1({
      handler: (sql) => {
        if (sql.includes("SELECT id, status FROM notifications WHERE id")) {
          return { results: dbRows };
        }
        return { results: [] };
      },
      runResult,
    });

    const bot = castForTest<Fetcher & object>({
      fetch: vi.fn(async () => ({
        ok: botResponse.ok,
        text: async () => botResponse.text ?? "ok",
      })),
    });

    return { consumer: new NotificationQueueConsumer(db, bot), db, bot };
  }

  function createMessage(body: NotificationMessage): Message {
    return castForTest<Message & object>({
      body: JSON.stringify(body),
      ack: vi.fn(),
      retry: vi.fn(),
    });
  }

  it("retries when bot service returns transient error (non-410)", async () => {
    const { consumer, bot } = createConsumer(
      [{ id: "n1", status: "pending" }],
      { ok: false, text: "bot error" },
    );
    const msg = createMessage({
      notificationId: "n1",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(bot.fetch).toHaveBeenCalledTimes(1);
    expect(msg.retry).toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
  });

  it("acks and marks dlq when bot service returns 410 (permanent)", async () => {
    const botFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "chat not found" }), {
          status: 410,
        }),
    );
    const db = createMockD1({
      handler: (sql) => {
        if (sql.includes("SELECT id, status FROM notifications WHERE id")) {
          return { results: [{ id: "n1", status: "pending" }] };
        }
        return { results: [] };
      },
    });
    const consumer = new NotificationQueueConsumer(
      db,
      castForTest<Fetcher & object>({ fetch: botFetch }),
    );
    const msg = createMessage({
      notificationId: "n1",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();

    // 410 must persist as terminal 'dlq' (not retryable 'failed').
    const dlqUpdate = (db.prepare as ReturnType<typeof vi.fn>).mock.calls.find(
      (c) => (c[0] as string).includes("status = 'dlq'"),
    );
    expect(dlqUpdate).toBeDefined();
  });

  it("retries (does not ack) when atomic claim finds zero rows on a non-terminal row", async () => {
    // Formal finding: acking away the last copy while another consumer
    // holds (or crashed holding) the claim loses the notification.
    // Claim-zero on a non-terminal row must retry via redelivery.
    const { consumer, bot } = createConsumer(
      [{ id: "n1", status: "pending" }],
      { ok: true },
      () => ({ changes: 0 }),
    );
    const msg = createMessage({
      notificationId: "n1",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(bot.fetch).not.toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(msg.retry).toHaveBeenCalled();
  });

  it("reclaims a stale processing row and delivers", async () => {
    // Holder crashed mid-delivery: row stuck in 'processing'. The
    // reclaim clause (updated_at older than 2 minutes) lets this
    // consumer claim it and deliver exactly once.
    const { consumer, bot } = createConsumer(
      [{ id: "n1", status: "processing" }],
      { ok: true },
      () => ({ changes: 1 }),
    );
    const msg = createMessage({
      notificationId: "n1",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(bot.fetch).toHaveBeenCalledTimes(1);
    expect(msg.ack).toHaveBeenCalled();
  });

  it("acks invalid JSON (retry won't fix bad JSON)", async () => {
    const { consumer } = createConsumer();
    const msg = castForTest<Message & object>({
      body: "not-json",
      ack: vi.fn(),
      retry: vi.fn(),
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it("skips DLQ notifications", async () => {
    const { consumer, bot } = createConsumer([{ id: "n1", status: "dlq" }]);
    const msg = createMessage({
      notificationId: "n1",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(bot.fetch).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
  });

  it("retries when bot service fetch throws", async () => {
    const db = createMockD1({
      handler: (sql) => {
        if (sql.includes("SELECT id, status FROM notifications WHERE id")) {
          return { results: [{ id: "n1", status: "pending" }] };
        }
        return { results: [] };
      },
    });

    const bot = castForTest<Fetcher & object>({
      fetch: vi.fn(async () => {
        throw new Error("network down");
      }),
    });

    const consumer = new NotificationQueueConsumer(db, bot);
    const msg = createMessage({
      notificationId: "n1",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);

    // Network/transport errors should trigger a retry, not an ack.
    expect(msg.retry).toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();

    const failedUpdate = (
      db.prepare as ReturnType<typeof vi.fn>
    ).mock.calls.find((c) => (c[0] as string).includes("status = 'failed'"));
    expect(failedUpdate).toBeDefined();
  });

  it("returns early when notification not found in DB", async () => {
    const { consumer, bot } = createConsumer([]);
    const msg = createMessage({
      notificationId: "n-missing",
      userId: "u1",
      type: "LIKE",
    });
    await consumer.processBatch({ messages: [msg] } as any);
    expect(bot.fetch).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
  });
});
