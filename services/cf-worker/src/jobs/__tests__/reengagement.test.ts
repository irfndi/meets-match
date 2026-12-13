import { describe, it, expect, vi } from "vitest";
import { runReengagementJob } from "../reengagement.js";

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString();
}

interface ReengagementCandidate {
  id: string | null;
  first_name: string | null;
  gender?: string | null;
  location?: string | null;
  preferences?: string | null;
  last_active: string;
  last_reengagement_stage: number | null;
  last_reengagement_at?: string | null;
}

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

describe("runReengagementJob", () => {
  const createEnv = (
    opts: {
      candidates?: Array<ReengagementCandidate>;
      nearbyCount?: number;
      queueOk?: boolean;
    } = {},
  ) => {
    const candidates = opts.candidates ?? [];
    const nearbyCount = opts.nearbyCount ?? 3;
    const queueOk = opts.queueOk ?? true;

    const sendMock = vi.fn(async (_body: string) => {
      if (!queueOk) throw new Error("queue down");
    });
    const sendBatchMock = vi.fn(
      async (messages: Iterable<{ body: string }>) => {
        for (const message of messages) {
          await sendMock(message.body);
        }
      },
    );
    const queue = { send: sendMock, sendBatch: sendBatchMock } as Queue &
      object;

    const countRows = [
      { gender: "male", c: nearbyCount },
      { gender: "female", c: nearbyCount },
      { gender: "other", c: nearbyCount },
    ];

    return {
      DB: castForTest<import("@cloudflare/workers-types").D1Database>({
        prepare: vi.fn((sql: string) => {
          const isCountQuery = sql.includes("COUNT(*)");
          const stmt = {
            bind: vi.fn(() => stmt),
            all: vi.fn(async () => ({
              results: isCountQuery ? countRows : candidates,
            })),
            first: vi.fn(async () => ({ c: isCountQuery ? nearbyCount : 0 })),
            run: vi.fn(async () => ({ success: true })),
          };
          return stmt;
        }),
        batch: vi.fn(
          async (statements: Array<{ run: () => Promise<unknown> }>) => {
            const results = [];
            for (const statement of statements) {
              results.push(await statement.run());
            }
            return results;
          },
        ),
      }),
      NOTIFICATION_QUEUE: queue,
      KV: castForTest<import("@cloudflare/workers-types").KVNamespace>({}),
      API_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
      BOT_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
      _send: sendMock,
      _sendBatch: sendBatchMock,
    };
  };

  it("sends REENGAGEMENT_GENTLE for users inactive 7-13 days", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_1",
          first_name: "Alice",
          gender: "female",
          location: null,
          preferences: null,
          last_active: daysAgo(8),
          last_reengagement_stage: 0,
          last_reengagement_at: null,
        },
      ],
      nearbyCount: 5,
    });

    await runReengagementJob(env);
    expect(env._send).toHaveBeenCalledTimes(1);
    const sent = (env._send as any).mock.calls[0][0] as string;
    const body = JSON.parse(sent);
    expect(body.userId).toBe("user_1");
    expect(body.type).toBe("REENGAGEMENT_GENTLE");
  });

  it("sends REENGAGEMENT_URGENT for users inactive 14-29 days", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_2",
          first_name: "Bob",
          gender: "male",
          location: null,
          preferences: null,
          last_active: daysAgo(20),
          last_reengagement_stage: 0,
          last_reengagement_at: null,
        },
      ],
    });
    await runReengagementJob(env);
    const sent = (env._send as any).mock.calls[0][0] as string;
    expect(JSON.parse(sent).type).toBe("REENGAGEMENT_URGENT");
  });

  it("sends REENGAGEMENT_LAST_CHANCE for users inactive 30+ days", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_3",
          first_name: "Cara",
          gender: "female",
          location: null,
          preferences: null,
          last_active: daysAgo(60),
          last_reengagement_stage: 0,
          last_reengagement_at: null,
        },
      ],
    });
    await runReengagementJob(env);
    const sent = (env._send as any).mock.calls[0][0] as string;
    expect(JSON.parse(sent).type).toBe("REENGAGEMENT_LAST_CHANCE");
  });

  it("skips users inactive less than 7 days", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_4",
          first_name: "Dan",
          gender: "male",
          location: null,
          preferences: null,
          last_active: daysAgo(3),
          last_reengagement_stage: 0,
          last_reengagement_at: null,
        },
      ],
    });
    await runReengagementJob(env);
    expect(env._send).not.toHaveBeenCalled();
  });

  it("respects stage cooldown (no re-send within cooldown window)", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_5",
          first_name: "Eve",
          gender: "female",
          location: null,
          preferences: null,
          last_active: daysAgo(8),
          last_reengagement_stage: 1,
          last_reengagement_at: daysAgo(1), // within GENTLE cooldown of 5 days
        },
      ],
    });
    await runReengagementJob(env);
    expect(env._send).not.toHaveBeenCalled();
  });

  it("skips candidates with malformed last_reengagement_at (fail closed)", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_5b",
          first_name: "Eve",
          gender: "female",
          location: null,
          preferences: null,
          last_active: daysAgo(8),
          last_reengagement_stage: 1,
          last_reengagement_at: "not-a-valid-date",
        },
      ],
    });
    await runReengagementJob(env);
    expect(env._send).not.toHaveBeenCalled();
  });

  it("counts all preferred genders when preference includes three genders", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_1",
          first_name: "Alex",
          gender: "other",
          location: null,
          preferences: JSON.stringify({
            genderPreference: ["male", "female", "other"],
          }),
          last_active: daysAgo(8),
          last_reengagement_stage: 0,
          last_reengagement_at: null,
        },
      ],
      // Per-gender count in the mock; marketingCount is the sum over the
      // preferred genders (4+4+4) minus the candidate themself ("other").
      nearbyCount: 4,
    });
    await runReengagementJob(env);
    const countCalls = (env.DB.prepare as any).mock.calls.filter(
      (c: [string]) => c[0].includes("COUNT(*)"),
    );
    // One grouped count query for the whole run, not one per candidate.
    expect(countCalls).toHaveLength(1);
    expect(countCalls[0][0]).toContain("GROUP BY gender");
    const sent = (env._send as any).mock.calls[0][0] as string;
    expect(JSON.parse(sent).payload.marketingCount).toBe(11);
  });

  it("continues processing other candidates when one fails", async () => {
    let callCount = 0;
    const sendMock = vi.fn(async () => {
      callCount++;
      if (callCount === 1) throw new Error("first call fails");
    });
    const env = {
      DB: castForTest<import("@cloudflare/workers-types").D1Database>({
        prepare: vi.fn((sql: string) => {
          const isCountQuery = sql.includes("COUNT(*)");
          const stmt = {
            bind: vi.fn(() => stmt),
            all: vi.fn(async () => ({
              results: isCountQuery
                ? [
                    { gender: "male", c: 5 },
                    { gender: "female", c: 5 },
                  ]
                : [
                    {
                      id: "u1",
                      first_name: "A",
                      gender: "female",
                      location: null,
                      preferences: null,
                      last_active: daysAgo(8),
                      last_reengagement_stage: 0,
                      last_reengagement_at: null,
                    },
                    {
                      id: "u2",
                      first_name: "B",
                      gender: "male",
                      location: null,
                      preferences: null,
                      last_active: daysAgo(20),
                      last_reengagement_stage: 0,
                      last_reengagement_at: null,
                    },
                  ],
            })),
            first: vi.fn(async () => ({ c: 5 })),
            run: vi.fn(async () => ({ success: true })),
          };
          return stmt;
        }),
        batch: vi.fn(
          async (statements: Array<{ run: () => Promise<unknown> }>) => {
            const results = [];
            for (const statement of statements) {
              results.push(await statement.run());
            }
            return results;
          },
        ),
      }),
      // No sendBatch here: exercises the per-message fallback, where one
      // failed send must not abort the other candidate.
      NOTIFICATION_QUEUE: { send: sendMock } as Queue & object,
      API_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(),
      }),
      KV: castForTest<import("@cloudflare/workers-types").KVNamespace>({}),
      BOT_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
    };

    await expect(runReengagementJob(env)).resolves.toBeUndefined();
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("uses the real nearby count in the payload", async () => {
    const env = createEnv({
      candidates: [
        {
          id: "user_1",
          first_name: "Alice",
          gender: "female",
          location: null,
          preferences: null,
          last_active: daysAgo(8),
          last_reengagement_stage: 0,
          last_reengagement_at: null,
        },
      ],
      nearbyCount: 1,
    });
    await runReengagementJob(env);
    const sent = (env._send as any).mock.calls[0][0] as string;
    const body = JSON.parse(sent);
    const payload = body.payload;
    expect(payload.marketingCount).toBe(1);
  });

  it("does not update last_reengagement_at when queue send fails", async () => {
    const updateRun = vi.fn(async () => ({ success: true }));
    const env = {
      DB: castForTest<import("@cloudflare/workers-types").D1Database>({
        prepare: vi.fn((sql: string) => {
          const isCountQuery = sql.includes("COUNT(*)");
          if (
            sql.includes("UPDATE users") &&
            sql.includes("last_reengagement")
          ) {
            return {
              bind: vi.fn(() => ({ run: updateRun })),
            };
          }
          const stmt = {
            bind: vi.fn(() => stmt),
            all: vi.fn(async () => ({
              results: isCountQuery
                ? [
                    { gender: "male", c: 5 },
                    { gender: "female", c: 5 },
                  ]
                : [
                    {
                      id: "u1",
                      first_name: "Alice",
                      gender: "female",
                      location: null,
                      preferences: null,
                      last_active: daysAgo(8),
                      last_reengagement_stage: 0,
                      last_reengagement_at: null,
                    },
                  ],
            })),
            first: vi.fn(async () => ({ c: 5 })),
            run: vi.fn(async () => ({ success: true })),
          };
          return stmt;
        }),
        batch: vi.fn(
          async (statements: Array<{ run: () => Promise<unknown> }>) => {
            const results = [];
            for (const statement of statements) {
              results.push(await statement.run());
            }
            return results;
          },
        ),
      }),
      NOTIFICATION_QUEUE: {
        send: vi.fn(async () => {
          throw new Error("queue error");
        }),
      } as Queue & object,
      API_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
      KV: castForTest<import("@cloudflare/workers-types").KVNamespace>({}),
      BOT_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
    };

    await runReengagementJob(env);
    expect(updateRun).not.toHaveBeenCalled();
  });
});
