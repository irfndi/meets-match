import { describe, it, expect, vi } from "vitest";
import { runBirthdayJob } from "../birthday.js";

interface BirthdayUserRow {
  id: string;
  first_name: string | null;
  birth_date: string;
}

interface BirthdayMatchRow {
  match_user_id: string;
}

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

describe("runBirthdayJob", () => {
  const createEnv = (
    overrides: {
      dbResults?: Array<BirthdayUserRow>;
      matchResults?: Array<BirthdayMatchRow>;
      leapResults?: Array<BirthdayUserRow>;
      apiResponse?: { ok: boolean; status?: number; json?: unknown };
    } = {},
  ) => {
    const dbResults = overrides.dbResults ?? [];
    const matchResults = overrides.matchResults ?? [];
    const leapResults = overrides.leapResults ?? [];
    const apiOk = overrides.apiResponse?.ok ?? true;

    const sendMock = vi.fn(async (_body: string) => {});
    const sendBatchMock = vi.fn(
      async (messages: Iterable<{ body: string }>) => {
        for (const message of messages) {
          await sendMock(message.body);
        }
      },
    );

    return {
      DB: castForTest<import("@cloudflare/workers-types").D1Database>({
        prepare: vi.fn((sql: string) => {
          const isMatchQuery = sql.includes("FROM matches m");
          const results = isMatchQuery ? matchResults : dbResults;
          return {
            bind: vi.fn((...params: unknown[]) => ({
              all: vi.fn(async () => {
                if (params[0] === "02-29") return { results: leapResults };
                return { results };
              }),
              first: vi.fn(async () => ({ c: results.length })),
              run: vi.fn(async () => ({ success: true })),
            })),
          };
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
      API_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => ({
          ok: apiOk,
          status: overrides.apiResponse?.status ?? 200,
          text: async () => "ok",
          json: async () => overrides.apiResponse?.json ?? {},
        })),
      }),
      KV: castForTest<import("@cloudflare/workers-types").KVNamespace>({}),
      NOTIFICATION_QUEUE: {
        send: sendMock,
        sendBatch: sendBatchMock,
      } as Queue & object,
      BOT_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
    };
  };

  it("updates age column for birthday users", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T09:00:00Z"));

    const env = createEnv({
      dbResults: [
        { id: "user_1", first_name: "Alice", birth_date: "1990-05-17" },
      ],
      matchResults: [],
      apiResponse: { ok: true },
    });

    await runBirthdayJob(env);

    const prepareCalls = (env.DB.prepare as any).mock.calls;
    const ageUpdateIdx = prepareCalls.findIndex((call: any[]) =>
      call[0].includes("UPDATE users SET age"),
    );
    expect(ageUpdateIdx).toBeGreaterThanOrEqual(0);

    // Verify bind params: age = 36, userId = "user_1"
    const bindMock = (env.DB.prepare as any).mock.results[ageUpdateIdx].value
      .bind;
    const bindCalls = bindMock.mock.calls;
    expect(bindCalls[0][0]).toBe(36);
    expect(bindCalls[0][1]).toBe("user_1");

    vi.useRealTimers();
  });

  it("sends raw names without producer-side escaping", async () => {
    const env = createEnv({
      dbResults: [
        { id: "user_1", first_name: "Alice*Bob", birth_date: "1990-05-17" },
      ],
      matchResults: [{ match_user_id: "match_1" }],
      apiResponse: { ok: true },
    });

    await runBirthdayJob(env);
    const sent = (env.NOTIFICATION_QUEUE.send as any).mock
      .calls[0][0] as string;
    const body = JSON.parse(sent);
    const payload = body.payload;
    expect(payload.message).toContain("Alice*Bob");
  });

  it("refreshes leap-day user ages on Feb 28 of non-leap years", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2023-02-28T09:00:00Z"));

    const env = createEnv({
      dbResults: [],
      matchResults: [],
      leapResults: [
        { id: "leap_1", first_name: "Leap", birth_date: "2000-02-29" },
      ],
    });

    await runBirthdayJob(env);

    // Should query for regular birthdays, leap-day users, and age update
    expect(env.DB.prepare).toHaveBeenCalledTimes(3);

    // Should update age but NOT send notifications (no regular birthday user)
    const runCalls = (env.DB.prepare as any).mock.calls;
    const ageUpdateCall = runCalls.find((call: any[]) =>
      call[0].includes("UPDATE users SET age"),
    );
    expect(ageUpdateCall).toBeDefined();
    expect(env.NOTIFICATION_QUEUE.send).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  it("propagates DB failure instead of silently succeeding", async () => {
    const env = {
      DB: castForTest<import("@cloudflare/workers-types").D1Database>({
        prepare: vi.fn(() => {
          throw new Error("DB down");
        }),
        batch: vi.fn(),
        exec: vi.fn(),
        withSession: vi.fn(),
        dump: vi.fn(),
      }),
      API_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(),
      }),
      KV: castForTest<import("@cloudflare/workers-types").KVNamespace>({}),
      NOTIFICATION_QUEUE: {
        send: vi.fn(async () => {}),
      } as Queue & object,
      BOT_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
        fetch: vi.fn(async () => new Response()),
      }),
    };

    await expect(runBirthdayJob(env)).rejects.toThrow("fetchBirthdays");
  });

  it("does not notify when birthday user has no mutual matches", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T09:00:00Z"));

    const env = createEnv({
      dbResults: [{ id: "u1", first_name: "Alice", birth_date: "1990-05-17" }],
      matchResults: [],
      apiResponse: { ok: true },
    });

    await runBirthdayJob(env);

    expect(env.NOTIFICATION_QUEUE.send).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("does not query for leap-day users when not Feb 28", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T09:00:00Z"));

    const env = createEnv({
      dbResults: [],
      matchResults: [],
      leapResults: [],
    });

    await runBirthdayJob(env);

    const prepareCalls = (env.DB.prepare as any).mock.calls;
    const leapQueries = prepareCalls.filter((c: any[]) =>
      c[0].includes("02-29"),
    );
    // On May 17, should not trigger leap day query
    expect(leapQueries.length).toBe(0);
    vi.useRealTimers();
  });
});
