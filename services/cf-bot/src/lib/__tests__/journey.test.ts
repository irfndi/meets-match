import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  getJourney,
  recordJourneyEvent,
  recordJourneyError,
} from "../journey.js";

function asKVNamespace<T>(kv: T): KVNamespace {
  return kv as KVNamespace;
}

function mockKV() {
  const store = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    _store: store,
  };
}

describe("Journey Tracking", () => {
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    kv = mockKV();
  });

  describe("getJourney", () => {
    it("should handle corrupted data gracefully", async () => {
      await kv.put("journey:123", "not-json");
      const journey = await getJourney(asKVNamespace(kv), "123");
      expect(journey.events).toEqual([]);
    });
  });

  describe("recordJourneyEvent", () => {
    it("should limit to max events", async () => {
      for (let i = 0; i < 25; i++) {
        await recordJourneyEvent(asKVNamespace(kv), "123", {
          action: `event-${i}`,
        });
      }
      const journey = await getJourney(asKVNamespace(kv), "123");
      expect(journey.events.length).toBeLessThanOrEqual(10);
    });
  });

  describe("recordJourneyEvent failure handling", () => {
    it("should not throw on KV put failure", async () => {
      const failingKv = {
        get: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockRejectedValue(new Error("KV write failed")),
        _store: new Map(),
      };

      await expect(
        recordJourneyEvent(asKVNamespace(failingKv), "123", {
          action: "test",
        }),
      ).resolves.toBeUndefined();
    });

    it("should not throw on KV get failure", async () => {
      const failingKv = {
        get: vi.fn().mockRejectedValue(new Error("KV read failed")),
        put: vi.fn().mockResolvedValue(undefined),
        _store: new Map(),
      };

      await expect(
        recordJourneyEvent(asKVNamespace(failingKv), "123", {
          action: "test",
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe("recordJourneyError failure handling", () => {
    it("should not throw on KV put failure", async () => {
      const failingKv = {
        get: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockRejectedValue(new Error("KV write failed")),
        _store: new Map(),
      };

      await expect(
        recordJourneyError(asKVNamespace(failingKv), "123", "TRACE001"),
      ).resolves.toBeUndefined();
    });

    it("should not throw on KV get failure", async () => {
      const failingKv = {
        get: vi.fn().mockRejectedValue(new Error("KV read failed")),
        put: vi.fn().mockResolvedValue(undefined),
        _store: new Map(),
      };

      await expect(
        recordJourneyError(asKVNamespace(failingKv), "123", "TRACE001"),
      ).resolves.toBeUndefined();
    });
  });
});
