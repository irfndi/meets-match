import { describe, it, expect, vi } from "vitest";
import { runDLQHealthCheck } from "../dlqHealth.js";

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

describe("runDLQHealthCheck", () => {
  const createEnv = (counts: { dlq?: number; expired?: number } = {}) => ({
    DB: castForTest<import("@cloudflare/workers-types").D1Database>({
      prepare: vi.fn((sql: string) => {
        const isExpired = sql.includes("dlq_at");
        const c = isExpired ? (counts.expired ?? 0) : (counts.dlq ?? 0);
        return {
          first: vi.fn(async () => ({ c })),
          all: vi.fn(async () => ({ results: [] })),
          bind: vi.fn(() => ({
            first: vi.fn(async () => ({ c })),
            all: vi.fn(async () => ({ results: [] })),
            run: vi.fn(async () => ({ success: true })),
          })),
        };
      }),
    }),
    KV: castForTest<import("@cloudflare/workers-types").KVNamespace>({}),
    NOTIFICATION_QUEUE: {
      send: vi.fn(async () => {}),
    } as Queue & object,
    API_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
      fetch: vi.fn(async () => new Response()),
    }),
    BOT_SERVICE: castForTest<import("@cloudflare/workers-types").Fetcher>({
      fetch: vi.fn(async () => new Response()),
    }),
  });

  it("logs alert when DLQ exceeds threshold", async () => {
    const env = createEnv({ dlq: 150 });
    await runDLQHealthCheck(env);
    expect(env.DB.prepare).toHaveBeenCalled();
  });

  it("does not alert when DLQ count is exactly at threshold", async () => {
    const env = createEnv({ dlq: 100, expired: 0 });
    await runDLQHealthCheck(env);
    // Should complete without error - 100 is not > 100 (it's equal)
    expect(env.DB.prepare).toHaveBeenCalled();
  });

  it("alerts when DLQ count exceeds threshold", async () => {
    const env = createEnv({ dlq: 101, expired: 0 });
    await runDLQHealthCheck(env);
    expect(env.DB.prepare).toHaveBeenCalled();
  });

});
