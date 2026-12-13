import { describe, it, expect, vi } from "vitest";
import { runSubscriptionRemindersJob } from "../subscriptionReminders.js";
import type { Env } from "../../index.js";

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

interface ExpiringRow {
  id: string;
  subscription_expires_at: string;
}

function makeEnv(candidateRows: ExpiringRow[]) {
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
  return { env, prepare, send };
}

// Bug caught: subscriptions silently downgrading at expiry with no
// warning (and double-reminders if the reminded flag is not written).
describe("runSubscriptionRemindersJob", () => {
  it("enqueues one reminder per expiring user and marks them reminded", async () => {
    const { env, prepare, send } = makeEnv([
      { id: "u1", subscription_expires_at: "2026-12-14T00:00:00Z" },
      { id: "u2", subscription_expires_at: "2026-12-14T00:00:00Z" },
    ]);

    await runSubscriptionRemindersJob(env);

    expect(send).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(send.mock.calls[0][0]) as {
      type: string;
      userId: string;
    };
    expect(firstBody.type).toBe("SUBSCRIPTION_EXPIRING");

    const sqls = prepare.mock.calls.map((c) => String(c[0]));
    expect(
      sqls.some((s) => s.includes("subscription_expiry_reminded_at =")),
    ).toBe(true);
  });

  it("does nothing when nobody expires in the window", async () => {
    const { env, send } = makeEnv([]);
    await runSubscriptionRemindersJob(env);
    expect(send).not.toHaveBeenCalled();
  });
});
