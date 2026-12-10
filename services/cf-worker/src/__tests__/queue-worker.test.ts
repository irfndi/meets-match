import { describe, it, expect, vi } from "vitest";
import worker from "../index.js";
import type { NotificationMessage } from "../notifications/queue.js";

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

/** Notification row shape returned by the mock D1. */
interface MockNotificationRow {
  id: string;
  status: string;
  user_id: string;
  type: string;
}

function createMockD1(notification: MockNotificationRow | null = null) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const mockD1 = {
    prepare: vi.fn((sql: string) => ({
      bind: vi.fn((...values: unknown[]) => {
        queries.push({ sql, values });
        return {
          run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
          first: vi.fn(async () => notification),
          all: vi.fn(async () => ({ results: [] })),
        };
      }),
    })),
    _queries: queries,
  };
  return castForTest<
    D1Database &
      object & { _queries: Array<{ sql: string; values: unknown[] }> }
  >(mockD1);
}

function createMockFetcher(response: Response) {
  return castForTest<Fetcher & object>({
    fetch: vi.fn(async () => response),
  });
}

function createMockMessage(body: NotificationMessage): Message {
  return castForTest<Message & object>({
    id: crypto.randomUUID(),
    timestamp: new Date(),
    body: JSON.stringify(body),
    ack: vi.fn(),
    retry: vi.fn(),
    attempts: 1,
  });
}

function createMockBatch(queue: string, messages: Message[]): MessageBatch {
  return castForTest<MessageBatch & object>({
    queue,
    messages,
    retryAll: vi.fn(),
    ackAll: vi.fn(),
  });
}

describe("cf-worker queue handler", () => {
  it("moves DLQ messages to dlq status in DB", async () => {
    const notification = {
      id: "notif-3",
      status: "failed",
      user_id: "user-3",
      type: "like",
    };
    const mockD1 = createMockD1(notification);
    const mockBot = createMockFetcher(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );

    const message = createMockMessage({
      notificationId: "notif-3",
      userId: "user-3",
      type: "like",
    });
    const batch = createMockBatch("dlq", [message]);

    await worker.queue(
      batch,
      { DB: mockD1, BOT_SERVICE: mockBot } as any,
      {} as any,
    );

    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();

    const updateDlq = mockD1._queries.find((q) =>
      q.sql.includes("status = 'dlq'"),
    );
    expect(updateDlq).toBeDefined();

    const attempt = mockD1._queries.find((q) =>
      q.sql.includes("notification_delivery_attempts"),
    );
    expect(attempt).toBeDefined();
    expect(attempt?.values).toContain("Moved to DLQ after max retries");
  });
});
