import { describe, it, expect, vi } from "vitest";
import { runDailyActiveStatesJob } from "../dailyActiveStates.js";
import type { Env } from "../../index.js";

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

interface DailyRow {
  id: string;
  first_name: string | null;
  language: string | null;
  daily_swipes_used: number | null;
  has_pending_likes: number | null;
}

function makeEnv(candidateRows: DailyRow[]) {
  function makeStmt() {
    const stmt = {
      bind: vi.fn(() => stmt),
      run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
      first: vi.fn(async () => null),
      all: vi.fn(async () => ({ results: candidateRows })),
    };
    return stmt;
  }
  const prepare = vi.fn((_sql: string) => makeStmt());
  const batch = vi.fn(
    async (statements: Array<{ run: () => Promise<unknown> }>) => {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      return results;
    },
  );
  const send = vi.fn(async (_msg: string) => {});
  const sendBatch = vi.fn(async (messages: Iterable<{ body: string }>) => {
    for (const message of messages) {
      await send(message.body);
    }
  });
  const env = castForTest<Env>({
    DB: castForTest<D1Database>({ prepare, batch }),
    KV: castForTest<KVNamespace>({}),
    NOTIFICATION_QUEUE: castForTest<Queue>({ send, sendBatch }),
    API_SERVICE: castForTest<Fetcher>({}),
    BOT_SERVICE: castForTest<Fetcher>({}),
  });
  return { env, prepare, batch, send, sendBatch };
}

describe("runDailyActiveStatesJob", () => {
  it("enqueues one batched reminder per candidate and marks them daily-messaged", async () => {
    const { env, prepare, batch, send, sendBatch } = makeEnv([
      {
        id: "u1",
        first_name: "Alice",
        language: "en",
        daily_swipes_used: 0,
        has_pending_likes: 1,
      },
      {
        id: "u2",
        first_name: "Bob",
        language: "en",
        daily_swipes_used: 0,
        has_pending_likes: 0,
      },
    ]);

    await runDailyActiveStatesJob(env);

    expect(sendBatch).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(send.mock.calls[0][0]) as {
      type: string;
      userId: string;
    };
    expect(firstBody.type).toBe("DAILY_LIKES_REMINDER");
    expect(firstBody.userId).toBe("u1");

    const sqls = prepare.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => s.includes("last_daily_message_at"))).toBe(true);
    // Insert statements and follow-up updates each go through db.batch.
    expect(batch.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("does nothing when there are no candidates", async () => {
    const { env, send, sendBatch } = makeEnv([]);

    await runDailyActiveStatesJob(env);

    expect(send).not.toHaveBeenCalled();
    expect(sendBatch).not.toHaveBeenCalled();
  });
});
