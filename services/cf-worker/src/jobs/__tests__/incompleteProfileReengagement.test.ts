import { describe, it, expect, vi } from "vitest";
import { runIncompleteProfileReengagementJob } from "../incompleteProfileReengagement.js";

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString();
}

interface IncompleteProfileCandidate {
  id: string;
  first_name: string | null;
  language: string;
  created_at: string;
  last_reengagement_stage?: number;
  last_reengagement_at?: string;
}

interface NotificationBody {
  userId?: string;
  type?: string;
  payload: string;
}

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

function createEnv(overrides?: {
  candidates?: Array<IncompleteProfileCandidate>;
  queueOk?: boolean;
}) {
  const candidates = overrides?.candidates ?? [];
  const queueOk = overrides?.queueOk ?? true;

  const runMock = vi.fn(async () => ({ success: true }));
  const allMock = vi.fn(async () => ({ results: candidates }));
  const sendMock = vi.fn(async (_body: string) => {
    if (!queueOk) throw new Error("queue down");
  });
  const sendBatchMock = vi.fn(async (messages: Iterable<{ body: string }>) => {
    for (const message of messages) {
      await sendMock(message.body);
    }
  });

  const db = {
    prepare: vi.fn((_sql: string) => ({
      bind: vi.fn(() => ({
        all: allMock,
        run: runMock,
      })),
      all: allMock,
      run: runMock,
    })),
    batch: vi.fn(async (statements: Array<{ run: () => Promise<unknown> }>) => {
      const results = [];
      for (const statement of statements) {
        results.push(await statement.run());
      }
      return results;
    }),
  };

  return {
    DB: castForTest<D1Database>(db),
    KV: {} as KVNamespace,
    NOTIFICATION_QUEUE: { send: sendMock, sendBatch: sendBatchMock } as Queue &
      object,
    API_SERVICE: castForTest<Fetcher>({ fetch: vi.fn() }),
    BOT_SERVICE: castForTest<Fetcher>({}),
    _send: sendMock,
    _runMock: runMock,
  };
}

describe("runIncompleteProfileReengagementJob", () => {
  it("updates last_reengagement_at after successful send", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "u1",
          first_name: "Alice",
          language: "en",
          created_at: daysAgo(4),
        },
      ],
    });

    await runIncompleteProfileReengagementJob(env);

    expect(env._runMock).toHaveBeenCalled();
  });

  it("sends INCOMPLETE_PROFILE_LAST_CHANCE for accounts 14+ days old", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "u1",
          first_name: "Old",
          language: "en",
          created_at: daysAgo(20),
        },
      ],
    });
    await runIncompleteProfileReengagementJob(env);
    const call = (env._send.mock.calls as unknown[][])[0]![0] as string;
    const body = JSON.parse(call) as NotificationBody;
    expect(body.type).toBe("INCOMPLETE_PROFILE_LAST_CHANCE");
  });

  it("skips accounts less than 3 days old", async () => {
    const env = createEnv({
      candidates: [
        { id: "u1", first_name: "New", language: "en", created_at: daysAgo(1) },
      ],
    });
    await runIncompleteProfileReengagementJob(env);
    expect(env._send).not.toHaveBeenCalled();
  });

  it("respects stage cooldown (no re-send within cooldown window)", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "u1",
          first_name: "Alice",
          language: "en",
          created_at: daysAgo(4),
          last_reengagement_stage: 1,
          last_reengagement_at: daysAgo(1), // within GENTLE cooldown of 2 days
        },
      ],
    });
    await runIncompleteProfileReengagementJob(env);
    expect(env._send).not.toHaveBeenCalled();
  });

  it("skips candidates with malformed last_reengagement_at (fail closed)", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "u1",
          first_name: "Alice",
          language: "en",
          created_at: daysAgo(4),
          last_reengagement_stage: 1,
          last_reengagement_at: "not-a-valid-date",
        },
      ],
    });
    await runIncompleteProfileReengagementJob(env);
    expect(env._send).not.toHaveBeenCalled();
  });
});
