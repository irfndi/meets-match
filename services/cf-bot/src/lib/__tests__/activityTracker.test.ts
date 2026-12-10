import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  activityTrackerMiddleware,
  lastActiveCache,
} from "../activityTracker.js";

// ================================================================
// Helpers
// ================================================================

function createMockApiFetch() {
  return vi.fn().mockImplementation((req: Request) => {
    const url = String(req.url);
    if (url.includes("/last-active") && req.method === "POST") {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      );
    }
    return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
  });
}

function createEnv(apiFetch?: ReturnType<typeof createMockApiFetch>) {
  return {
    API_SERVICE: {
      fetch: apiFetch ?? createMockApiFetch(),
    },
    DB: {} as D1Database,
    KV: {} as KVNamespace,
    BOT_TOKEN: "test-token",
  } as any;
}

function createMockCtx<T>(overrides?: T) {
  return {
    from: {
      id: 123,
      first_name: "Test",
      is_bot: false,
      language_code: "en",
    },
    ...overrides,
  } as any;
}

function createNext() {
  return vi.fn().mockResolvedValue(undefined);
}

// ================================================================
// lastActiveCache
// ================================================================

// ================================================================
// activityTrackerMiddleware
// ================================================================

describe("activityTrackerMiddleware", () => {
  let apiFetch: ReturnType<typeof createMockApiFetch>;
  let env: ReturnType<typeof createEnv>;

  beforeEach(() => {
    lastActiveCache.clear();
    apiFetch = createMockApiFetch();
    env = createEnv(apiFetch);
  });

  // ----------------------------------------------------------------
  // Core: next() always called
  // ----------------------------------------------------------------

  // ----------------------------------------------------------------
  // Skip when ctx.from is missing
  // ----------------------------------------------------------------

  it("skips API call and cache update when ctx.from is missing", async () => {
    const next = createNext();
    const ctx = createMockCtx({ from: undefined });
    const middleware = activityTrackerMiddleware(env);

    await middleware(ctx, next);

    expect(apiFetch).not.toHaveBeenCalled();
    expect(lastActiveCache.size).toBe(0);
  });

  it("skips API call and cache update when ctx.from.id is undefined", async () => {
    const next = createNext();
    const ctx = createMockCtx({ from: { first_name: "NoID", is_bot: false } });
    const middleware = activityTrackerMiddleware(env);

    await middleware(ctx, next);

    expect(apiFetch).not.toHaveBeenCalled();
    expect(lastActiveCache.size).toBe(0);
  });

  // ----------------------------------------------------------------
  // Uses userId from ctx.from.id
  // ----------------------------------------------------------------

  // ----------------------------------------------------------------
  // Debounce: skips update within DEBOUNCE_WINDOW_MS (5 minutes)
  // ----------------------------------------------------------------

  it("skips API call when within debounce window (5 minutes)", async () => {
    const now = 1700000000000;
    const insideWindow = now - 200_000; // 200 seconds ago, within 5 min (300s)
    lastActiveCache.set("123", insideWindow);

    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      const next = createNext();
      const ctx = createMockCtx();
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      expect(apiFetch).not.toHaveBeenCalled();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("updates last active when outside debounce window (after 5 minutes)", async () => {
    const now = 1700000000000;
    const outsideWindow = now - 400_000; // 400 seconds ago, outside 5 min (300s)
    lastActiveCache.set("123", outsideWindow);

    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      const next = createNext();
      const ctx = createMockCtx();
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      expect(apiFetch).toHaveBeenCalled();
      // Cache should be updated with the new timestamp
      expect(lastActiveCache.get("123")).toBe(now);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("skips API call exactly at the debounce boundary (now - lastUpdate === DEBOUNCE_WINDOW_MS)", async () => {
    const now = 1700000000000;
    const DEBOUNCE_WINDOW_MS = 5 * 60 * 1000; // 300,000
    const atBoundary = now - DEBOUNCE_WINDOW_MS;
    lastActiveCache.set("123", atBoundary);

    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      const next = createNext();
      const ctx = createMockCtx();
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      // At the boundary, the condition is `now - lastUpdate > DEBOUNCE_WINDOW_MS`
      // 300000 > 300000 is false, so it should NOT update
      expect(apiFetch).not.toHaveBeenCalled();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("updates just past the debounce boundary (now - lastUpdate === DEBOUNCE_WINDOW_MS + 1)", async () => {
    const now = 1700000000000;
    const DEBOUNCE_WINDOW_MS = 5 * 60 * 1000;
    const justPast = now - DEBOUNCE_WINDOW_MS - 1;
    lastActiveCache.set("123", justPast);

    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      const next = createNext();
      const ctx = createMockCtx();
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      // now - lastUpdate === 300001 > 300000 -> true -> should update
      expect(apiFetch).toHaveBeenCalled();
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("updates cache timestamp after successful debounce bypass", async () => {
    const now = 1700000000000;
    // Set a very old timestamp so we bypass debounce
    lastActiveCache.set("123", now - 1_000_000);

    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      const next = createNext();
      const ctx = createMockCtx();
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      expect(lastActiveCache.get("123")).toBe(now);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  // ----------------------------------------------------------------
  // Cache clearing at max size (10,000)
  // ----------------------------------------------------------------

  it("clears cache when size reaches MAX_CACHE_SIZE (10000)", async () => {
    const now = 1700000000000;
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      // Fill cache to exactly 10000 entries with different userIds
      for (let i = 0; i < 10000; i++) {
        lastActiveCache.set(`user_${i}`, now - 1_000_000);
      }

      expect(lastActiveCache.size).toBe(10000);

      const next = createNext();
      // Use a new userId not in the cache so it triggers the update path
      const ctx = createMockCtx({
        from: { id: 99999, first_name: "Full", is_bot: false },
      });
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      // After clear, the cache should contain only the new user
      expect(lastActiveCache.size).toBe(1);
      expect(lastActiveCache.has("99999")).toBe(true);

      // The old entries should be gone
      expect(lastActiveCache.has("user_0")).toBe(false);
      expect(lastActiveCache.has("user_5000")).toBe(false);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("does NOT clear cache when size is just under MAX_CACHE_SIZE (9999)", async () => {
    const now = 1700000000000;
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      // Fill cache to 9999 entries
      for (let i = 0; i < 9999; i++) {
        lastActiveCache.set(`user_${i}`, now - 1_000_000);
      }

      expect(lastActiveCache.size).toBe(9999);

      const next = createNext();
      const ctx = createMockCtx({
        from: { id: 99999, first_name: "Under", is_bot: false },
      });
      const middleware = activityTrackerMiddleware(env);

      await middleware(ctx, next);

      // Cache should have 10000 entries (9999 old + 1 new), not be cleared
      expect(lastActiveCache.size).toBe(10000);
      expect(lastActiveCache.has("99999")).toBe(true);
      expect(lastActiveCache.has("user_0")).toBe(true); // old entries preserved
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  // ----------------------------------------------------------------
  // Graceful error handling
  // ----------------------------------------------------------------

  it("handles API fetch throwing an error gracefully (does not throw)", async () => {
    const next = createNext();
    const ctx = createMockCtx();
    env.API_SERVICE.fetch = vi
      .fn()
      .mockRejectedValue(new Error("Network down"));

    const middleware = activityTrackerMiddleware(env);

    // Should not throw
    await expect(middleware(ctx, next)).resolves.toBeUndefined();
    expect(next).toHaveBeenCalledOnce();
  });

  // ----------------------------------------------------------------
  // Multiple user interaction
  // ----------------------------------------------------------------

  it("debounces the same user across multiple rapid calls", async () => {
    const now = 1700000000000;
    const dateNowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

    try {
      const middleware = activityTrackerMiddleware(env);

      // First call -- should go through
      await middleware(createMockCtx(), createNext());
      expect(apiFetch).toHaveBeenCalledTimes(1);

      // Second call with same user immediately -- should be debounced
      await middleware(createMockCtx(), createNext());
      expect(apiFetch).toHaveBeenCalledTimes(1); // still 1, no additional call
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  // ----------------------------------------------------------------
  // Type coercion and edge case userId values
  // ----------------------------------------------------------------
});
