import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleMediaCallback } from "../profile.js";
import type { MyContext } from "../../types.js";

// ---------------------------------------------------------------------------
// Helpers — same patterns used across the cf-bot test suite
// ---------------------------------------------------------------------------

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
    /** Exposed so tests can inspect stored state directly */
    _store: store,
  };
}

function asMyContext<T>(ctx: T): MyContext {
  return ctx as MyContext;
}

function mockCtx(overrides: Partial<MyContext> = {}): MyContext {
  return asMyContext({
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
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

/**
 * Create an ApiService mock that maps URL patterns to Response factories.
 */
interface MockApiService {
  fetch: ReturnType<typeof vi.fn>;
}

function createMockApiService(
  responseMap: Record<string, () => Response>,
): MockApiService {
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

// ---------------------------------------------------------------------------
// getProfileMenu
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// handleProfileCallback
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// handleMediaCallback
// ---------------------------------------------------------------------------

describe("handleMediaCallback", () => {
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
          new Response(
            JSON.stringify({
              user: {
                language: "en",
                mediaUrls: [
                  {
                    url: "https://a.jpg",
                    type: "image",
                    uploadedAt: "2025-01-01",
                  },
                  {
                    url: "https://b.mp4",
                    type: "video",
                    uploadedAt: "2025-01-02",
                  },
                ],
              },
            }),
            { status: 200 },
          ),
        "/users/123/media": () =>
          new Response(
            JSON.stringify({
              mediaUrls: [{ url: "https://b.mp4", type: "video" }],
            }),
            { status: 200 },
          ),
      }),
    };
  });

  // --- Guard ---------------------------------------------------------------

  // --- media:upload --------------------------------------------------------

  // --- media:delete:X (successful) ----------------------------------------

  // --- media:delete:X (invalid) -------------------------------------------

  it("handles out-of-bounds delete index gracefully", async () => {
    const result = await handleMediaCallback(ctx, env, "media:delete:5");
    expect(result).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith("Item not found");
  });

  // --- media:delete:X (API failure) ---------------------------------------

  it("shows error toast when the delete API call fails", async () => {
    env.API_SERVICE = createMockApiService({
      "/users/123": () =>
        new Response(
          JSON.stringify({
            user: {
              language: "en",
              mediaUrls: [
                {
                  url: "https://a.jpg",
                  type: "image",
                  uploadedAt: "2025-01-01",
                },
              ],
            },
          }),
          { status: 200 },
        ),
      "/users/123/media": () => new Response(null, { status: 500 }),
    });

    const result = await handleMediaCallback(ctx, env, "media:delete:0");
    expect(result).toBe(true);

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
      "❌ Failed to delete. Please try again.",
    );
  });

  // --- Language resolution in media callback -------------------------------
});
