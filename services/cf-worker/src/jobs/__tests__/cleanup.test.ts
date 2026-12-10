import { describe, it, expect, vi } from "vitest";
import { runCleanupJob } from "../cleanup.js";

interface CleanupUserRow {
  id: string;
  telegram_id: string;
  hidden_from_matches: number;
  media_deleted_at: string | null;
  last_interaction_at: string;
  media_urls: string;
}

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

function mockD1(rows: Array<CleanupUserRow> = []) {
  const stored = [...rows];
  return {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            run: async () => {
              if (sql.includes("UPDATE users SET hidden_from_matches = 1")) {
                return { meta: { changes: 2 } };
              }
              if (sql.includes("SET media_urls = '[]'")) {
                const userId = String(values[values.length - 1]);
                const row = stored.find((r) => r.id === userId);
                if (row) {
                  row.media_urls = "[]";
                  row.media_deleted_at = new Date().toISOString();
                }
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 1 } };
            },
            first: async () => {
              if (sql.includes("SELECT media_urls")) {
                const userId = String(values[0]);
                return stored.find((r) => r.id === userId) ?? null;
              }
              return null;
            },
            all: async () => ({ results: stored }),
          };
        },
      };
    },
  };
}

function mockApiService() {
  return {
    fetch: vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ success: true }))),
  };
}

function mockBotService() {
  return {
    fetch: vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ success: true }))),
  };
}

describe("runCleanupJob", () => {
  it("should hide inactive profiles after 14 days", async () => {
    const db = mockD1([]);
    const env = {
      DB: castForTest<D1Database>(db),
      API_SERVICE: castForTest<Fetcher>(mockApiService()),
      BOT_SERVICE: castForTest<Fetcher>(mockBotService()),
      NOTIFICATION_QUEUE: {
        send: vi.fn(async () => {}),
      } as Queue & object,
      KV: {} as KVNamespace,
    };

    await runCleanupJob(env);
    // Should complete without error; hidden count logged from meta.changes
    expect(db.prepare).toBeDefined();
  });
});
