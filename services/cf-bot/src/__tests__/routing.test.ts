import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Env } from "../index.js";

function asKVNamespace<T>(kv: T): KVNamespace {
  return kv as KVNamespace;
}

function asFetcher<T>(fetcher: T): Fetcher {
  return fetcher as Fetcher;
}

const mockBotInstance = {
  init: vi.fn().mockResolvedValue(undefined),
  handleUpdate: vi.fn().mockResolvedValue(undefined),
  catch: vi.fn().mockReturnThis(),
  api: {
    sendMessage: vi.fn().mockResolvedValue({}),
    deleteMessage: vi.fn().mockResolvedValue({}),
    getMe: vi.fn().mockResolvedValue({
      id: 1,
      is_bot: true,
      first_name: "TestBot",
      username: "test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    }),
  },
  use: vi.fn().mockReturnThis(),
  command: vi.fn().mockReturnThis(),
  on: vi.fn().mockReturnThis(),
};

vi.mock("grammy", () => ({
  Bot: vi.fn(function () {
    return mockBotInstance;
  }),
  session: vi.fn(() => vi.fn()),
  InlineKeyboard: class {
    text() {
      return this;
    }
    row() {
      return this;
    }
  },
}));

function createEnv(overrides: Partial<Env> = {}) {
  return {
    DB: {} as D1Database,
    KV: asKVNamespace({
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    }),
    API_SERVICE: asFetcher({
      fetch: vi.fn().mockResolvedValue(new Response(null, { status: 200 })),
    }),
    BOT_TOKEN: "test-token",
    ...overrides,
  };
}

describe("Fetch Handler Routing", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("GET /health returns ok with service name", async () => {
    const mod = await import("../index.js");
    const res = await mod.default.fetch(
      new Request("http://localhost/health"),
      createEnv(),
      {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, string>;
    expect(body.status).toBe("ok");
    expect(body.service).toBe("cf-bot");
  });

  it("GET / returns ok", async () => {
    const mod = await import("../index.js");
    const res = await mod.default.fetch(
      new Request("http://localhost/"),
      createEnv(),
      {} as ExecutionContext,
    );
    expect(res.status).toBe(200);
  });

  it("GET /webhook returns 405 (only POST allowed)", async () => {
    const mod = await import("../index.js");
    const res = await mod.default.fetch(
      new Request("http://localhost/webhook", { method: "GET" }),
      createEnv(),
      {} as ExecutionContext,
    );
    expect(res.status).toBe(405);
  });

  // Bug caught: Telegram redelivers updates on timeout/5xx — without
  // dedup the same update replays handlers (double likes, duplicate
  // replies). Sequential redelivery is the common case and is covered
  // by the upd: KV marker written after successful handling.
  it("deduplicates redelivered webhook updates by update_id", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      delete: vi.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const env = createEnv({
      KV: asKVNamespace(kv),
      TELEGRAM_WEBHOOK_SECRET: "whsec",
    } as Partial<Env>);
    const mod = await import("../index.js");
    const makeReq = () =>
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "whsec",
        },
        body: JSON.stringify({ update_id: 424242, message: {} }),
      });

    const first = await mod.default.fetch(
      makeReq(),
      env,
      {} as ExecutionContext,
    );
    expect(first.status).toBe(200);
    expect(mockBotInstance.handleUpdate).toHaveBeenCalledTimes(1);
    expect(store.get("upd:424242")).toBe("1");

    const second = await mod.default.fetch(
      makeReq(),
      env,
      {} as ExecutionContext,
    );
    expect(second.status).toBe(200);
    expect(mockBotInstance.handleUpdate).toHaveBeenCalledTimes(1);
  });

  it("does not dedup different update_ids", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      delete: vi.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const env = createEnv({
      KV: asKVNamespace(kv),
      TELEGRAM_WEBHOOK_SECRET: "whsec",
    } as Partial<Env>);
    const mod = await import("../index.js");
    const makeReq = (id: number) =>
      new Request("http://localhost/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "whsec",
        },
        body: JSON.stringify({ update_id: id, message: {} }),
      });

    await mod.default.fetch(makeReq(1), env, {} as ExecutionContext);
    await mod.default.fetch(makeReq(2), env, {} as ExecutionContext);
    expect(mockBotInstance.handleUpdate).toHaveBeenCalledTimes(2);
  });

  // Bug caught: crash-after-send + reclaim resend delivered the same
  // notification twice. Bot dedupes by notificationId in KV.
  it("dedupes /send-notification by notificationId", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: vi.fn(async (k: string) => store.get(k) ?? null),
      put: vi.fn(async (k: string, v: string) => {
        store.set(k, v);
      }),
      delete: vi.fn(async (k: string) => {
        store.delete(k);
      }),
    };
    const env = createEnv({ KV: asKVNamespace(kv) } as Partial<Env>);
    const mod = await import("../index.js");
    const makeReq = () =>
      new Request("http://localhost/send-notification", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: "123",
          type: "like",
          notificationId: "notif-1",
          payload: JSON.stringify({ fromDisplayName: "Alice" }),
        }),
      });

    const first = await mod.default.fetch(
      makeReq(),
      env,
      {} as ExecutionContext,
    );
    expect(first.status).toBe(200);
    expect(mockBotInstance.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get("notif:notif-1")).toBe("1");

    const second = await mod.default.fetch(
      makeReq(),
      env,
      {} as ExecutionContext,
    );
    expect(second.status).toBe(200);
    expect(mockBotInstance.api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("unknown route returns 404", async () => {
    const mod = await import("../index.js");
    const res = await mod.default.fetch(
      new Request("http://localhost/unknown"),
      createEnv(),
      {} as ExecutionContext,
    );
    expect(res.status).toBe(404);
  });
});
