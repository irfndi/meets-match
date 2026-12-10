import { describe, it, expect, vi, beforeEach } from "vitest";
import { matchesCommand } from "../matches.js";
import { addNotification } from "../../lib/notifications.js";
import type { MyContext } from "../../types.js";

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

function asMyContext<T>(ctx: T): MyContext {
  return ctx as MyContext;
}

function mockCtx(overrides?: Partial<MyContext>): MyContext {
  return asMyContext({
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    replyWithPhoto: vi.fn().mockResolvedValue(undefined),
    replyWithVideo: vi.fn().mockResolvedValue(undefined),
    from: { id: 123, first_name: "Test", is_bot: false, language_code: "en" },
    callbackQuery: {
      id: "cb1",
      from: { id: 123, is_bot: false, first_name: "Test" },
      data: "",
      message: { message_id: 1, chat: { id: 123, type: "private" }, date: 1 },
    },
    chat: { id: 123, type: "private" },
    ...overrides,
  });
}

function createMockApiService(responseMap: Record<string, () => Response>) {
  return {
    fetch: vi.fn().mockImplementation((req: Request) => {
      const url = req.url;
      const sortedPatterns = Object.entries(responseMap).sort(
        (a, b) => b[0].length - a[0].length,
      );
      for (const [pattern, factory] of sortedPatterns) {
        if (url.includes(pattern)) return Promise.resolve(factory());
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    }),
  };
}

const completeUser = {
  id: "123",
  displayName: "Test",
  birthDate: "1999-03-15",
  age: 25,
  gender: "male",
  bio: "Hello",
  location: { city: "Jakarta", country: "Indonesia" },
  interests: ["Hiking"],
  mediaUrls: [{ url: "test", type: "image", uploadedAt: "2024-01-01" }],
  phoneNumber: "+1234567890",
  isProfileComplete: true,
  language: "en",
};

describe("Matches Handlers", () => {
  let kv: ReturnType<typeof mockKV>;
  let ctx: MyContext;
  let env: any;

  beforeEach(() => {
    kv = mockKV();
    ctx = mockCtx();
    env = {
      KV: kv,
      API_SERVICE: createMockApiService({
        "/users/123": () =>
          new Response(JSON.stringify({ user: completeUser }), { status: 200 }),
        "/matches?userId=123": () =>
          new Response(JSON.stringify({ matches: [] }), { status: 200 }),
        "/users/123/pending-likes": () =>
          new Response(JSON.stringify({ pendingLikes: [] }), { status: 200 }),
      }),
    };
  });

  describe("matchesCommand", () => {
    it("should show incomplete profile warning when profile is incomplete", async () => {
      env.API_SERVICE = createMockApiService({
        "/users/123": () =>
          new Response(
            JSON.stringify({
              user: {
                id: "123",
                displayName: "Test",
                isProfileComplete: false,
              },
            }),
            { status: 200 },
          ),
      });
      await matchesCommand(ctx, env);
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining("Almost there"),
        expect.anything(),
      );
    });

    it("should prompt phone verification when phone is not set", async () => {
      env.API_SERVICE = createMockApiService({
        "/users/123": () =>
          new Response(
            JSON.stringify({
              user: {
                id: "123",
                displayName: "Test",
                birthDate: "1999-03-15",
                gender: "male",
                bio: "Hello",
                location: { city: "Jakarta", country: "Indonesia" },
                interests: ["Hiking"],
                mediaUrls: [{ url: "test", type: "image" }],
                phoneNumber: "",
                isProfileComplete: true,
                language: "en",
              },
            }),
            { status: 200 },
          ),
      });
      await matchesCommand(ctx, env);
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining("verify your phone"),
        expect.any(Object),
      );
    });

    it("should show mutual match notification when present", async () => {
      await addNotification(env, "123", {
        type: "mutual_match",
        matchId: "m99",
        otherUserId: "999",
        otherDisplayName: "Bob",
        otherUsername: "bob_telegram",
        timestamp: "t1",
      });
      env.API_SERVICE = createMockApiService({
        "/users/123": () =>
          new Response(JSON.stringify({ user: completeUser }), { status: 200 }),
        "/matches?userId=123": () =>
          new Response(JSON.stringify({ matches: [] }), { status: 200 }),
        "/users/123/pending-likes": () =>
          new Response(JSON.stringify({ pendingLikes: [] }), { status: 200 }),
      });
      await matchesCommand(ctx, env);
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining("new mutual match"),
      );
    });
  });
});
