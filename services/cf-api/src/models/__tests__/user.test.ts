type TestRowValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | TestRowValue[]
  | { [key: string]: TestRowValue };

interface TestRow {
  [key: string]: TestRowValue;
}

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { UserRepository } from "../user.js";
import { createMockD1 } from "@meetsmatch/cf-shared/testing";

function mockD1() {
  const store = new Map<string, TestRow>();
  function seed(id: string, data: TestRow = {}) {
    store.set(id, {
      id,
      first_name: "Test",
      last_name: null,
      username: null,
      bio: null,
      age: 25,
      gender: "male",
      interests: "[]",
      media_urls: "[]",
      location: "{}",
      preferences: "{}",
      is_active: 1,
      is_sleeping: 0,
      is_profile_complete: 0,
      created_at: "2025-01-01",
      updated_at: "2025-01-01",
      last_active: "2025-01-01",
      last_reminded_at: null,
      ...data,
    });
  }
  return {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            run: async () => ({ success: true }),
            first: async () => {
              if (sql.includes("SELECT id FROM users"))
                return store.get(String(values[0]))
                  ? { id: String(values[0]) }
                  : null;
              if (sql.includes("FROM users WHERE id ="))
                return store.get(String(values[0])) ?? null;
              return null;
            },
            all: async () => ({ results: [...store.values()] }),
          };
        },
      };
    },
    _seed: seed,
    _store: store,
  };
}

describe("UserRepository", () => {
  let repo: UserRepository;
  let db: ReturnType<typeof mockD1>;

  beforeEach(() => {
    db = mockD1();
    repo = new UserRepository(castForTest<D1Database>(db));
  });

  it("should throw NotFoundError for missing user", async () => {
    const { Effect } = await import("effect");
    await expect(
      Effect.runPromise(repo.getById({ userId: "999" })),
    ).rejects.toThrow(/User not found|not found/);
  });
});

describe("UserRepository quota methods", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createRepo(row: TestRow = {}) {
    const db = createMockD1((sql, _values) => {
      if (sql.includes("FROM users WHERE id =")) {
        return {
          results: [
            {
              id: "u1",
              subscription_tier: "free",
              daily_likes_used: 5,
              daily_likes_reset_at: today,
              daily_dislikes_used: 10,
              daily_dislikes_reset_at: today,
              daily_swipes_used: 3,
              daily_swipes_reset_at: today,
              referral_bonus_swipes: 0,
              ...row,
            },
          ],
        };
      }
      return { results: [] };
    });
    return { repo: new UserRepository(db), db };
  }

  describe("recordLike", () => {
    it("returns remaining likes for premium user", async () => {
      const { repo } = createRepo({ subscription_tier: "premium" });
      const { Effect } = await import("effect");
      const result = await Effect.runPromise(repo.recordLike("u1"));
      expect(result.total).toBe(9999);
    });

    it("returns zero remaining when at limit", async () => {
      const db = createMockD1((sql) => {
        if (sql.includes("FROM users WHERE id =")) {
          return {
            results: [
              {
                id: "u1",
                subscription_tier: "free",
                daily_likes_used: 15,
                daily_likes_reset_at: today,
                referral_bonus_swipes: 0,
              },
            ],
          };
        }
        return { results: [] };
      });
      const repo = new UserRepository(db);
      const { Effect } = await import("effect");
      const result = await Effect.runPromise(repo.recordLike("u1"));
      expect(result.remaining).toBe(0);
      expect(result.total).toBe(15);
    });
  });
});
