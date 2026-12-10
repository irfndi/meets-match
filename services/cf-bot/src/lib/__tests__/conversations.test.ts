import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  getConversationState,
  setConversationState,
  startConversation,
  continueOnboarding,
  handleConversationMessage,
  handleContactMessage,
  handleLocationMessage,
  checkAndUpdateProfileComplete,
} from "../conversations.js";
import type { MyContext } from "../../types.js";

/** Single-assertion test helper for partial mocks. */
interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

// ================================================================
// Mock helpers
// ================================================================

interface MockUserProfile {
  id?: string;
  displayName?: string;
  birthDate?: string;
  gender?: string;
  bio?: string;
  language?: string;
  age?: number;
  location?: {
    city?: string;
    country?: string;
    latitude?: number;
    longitude?: number;
  };
  mediaUrls?: Array<{ url: string; type: string; uploadedAt?: string }>;
  interests?: string[];
  phoneNumber?: string;
  isProfileComplete?: boolean;
}

function mockKV() {
  const store = new Map<string, string>();
  return castForTest<KVNamespace & { _store: Map<string, string> }>({
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    _store: store,
  });
}

/**
 * Creates a mock Env where API_SERVICE.fetch returns the given user
 * for GET /users/*, returns 200 for PUT /users/*, and geo-data for
 * geocode endpoints.
 */
function createEnvWithUser(
  kv: ReturnType<typeof mockKV>,
  user: MockUserProfile,
) {
  return {
    DB: {} as D1Database,
    KV: kv,
    API_SERVICE: castForTest<Fetcher>({
      fetch: vi.fn().mockImplementation((req: Request) => {
        const url = String(req.url);
        if (url.includes("/users/") && req.method === "GET") {
          return Promise.resolve(
            new Response(JSON.stringify({ user }), { status: 200 }),
          );
        }
        if (url.includes("/users/") && req.method === "PUT") {
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true }), { status: 200 }),
          );
        }
        // Geocode endpoint
        if (url.includes("/geocode")) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                result: { city: "TestCity", country: "TestCountry" },
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({}), { status: 200 }),
        );
      }),
    }),
    BOT_TOKEN: "test-token",
  };
}

function createMockCtx(overrides: Partial<MyContext> = {}): MyContext {
  return castForTest<MyContext>({
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    from: { id: 123, first_name: "Test", is_bot: false, language_code: "en" },
    message: {
      text: undefined as string | undefined,
      message_id: 1,
      date: 1,
      chat: { id: 123, type: "private" as const },
    },
    ...overrides,
  });
}

// ================================================================
// 1. Conversation State Management
// ================================================================

// ================================================================
// 2. continueOnboarding
// ================================================================

describe("continueOnboarding", () => {
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    kv = mockKV();
  });

  it("skips phone when already verified (skipIfVerified)", async () => {
    await kv.put("onboarding:seen:123", JSON.stringify(["name", "interests"]));
    await kv.put("onboarding:interests-skipped:123", "true");
    const env = createEnvWithUser(kv, {
      id: "123",
      displayName: "TestUser",
      birthDate: "1995-03-15",
      gender: "male",
      bio: "Hello world",
      location: { city: "Jakarta", country: "Indonesia" },
      mediaUrls: [{ url: "test.jpg", type: "image", uploadedAt: "2024-01-01" }],
      interests: ["Hiking"],
      phoneNumber: "+1234567890",
      language: "en",
    });
    const ctx = createMockCtx();

    const result = await continueOnboarding(ctx, env, "123", "en");
    expect(result).toBe(false);
    expect(kv._store.get("onboarding:seen:123")).toBeUndefined();
  });
});

// ================================================================
// 3. checkMandatoryUpdates
// ================================================================

// ================================================================
// 4. handleConversationMessage
// ================================================================

describe("handleConversationMessage", () => {
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    kv = mockKV();
  });

  // --- Core routing tests ---

  // --- Cancel button ---

  // --- Bio conversation ---

  // --- Birthdate conversation ---

  // --- Name conversation ---

  // --- Gender conversation ---

  // --- Interests conversation ---

  // --- Interests Skip button ---

  // --- Media Done button ---

  // --- Location text conversation ---

  it("handles location text with geocoding failure (falls back gracefully)", async () => {
    // Mock global fetch to fail for geocoding
    const originalFetch = (globalThis as any).fetch;
    (globalThis as any).fetch = vi
      .fn()
      .mockRejectedValue(new Error("Network error")) as any;

    try {
      await startConversation(kv as any, "123", "location");
      const env = createEnvWithUser(kv, {
        id: "123",
        displayName: "TestUser",
        birthDate: "1995-03-15",
        gender: "male",
        bio: "Hello",
        location: { city: "Bogor", country: "Indonesia" },
        mediaUrls: [
          { url: "test.jpg", type: "image", uploadedAt: "2024-01-01" },
        ],
        interests: ["Hiking"],
        phoneNumber: "+1234567890",
        language: "en",
      });
      const ctx = createMockCtx({
        message: {
          text: "Bogor, Indonesia",
          message_id: 1,
          date: 1,
          chat: { id: 123, type: "private" },
        },
      } as any);

      const result = await handleConversationMessage(ctx, env);
      expect(result).toBe(true);
      // Should still attempt to update user with city/country (no lat/lon)
      expect(env.API_SERVICE.fetch).toHaveBeenCalledWith(
        expect.objectContaining({ method: "PUT" }),
      );
    } finally {
      (globalThis as any).fetch = originalFetch;
    }
  });

  // --- Age-range conversation ---

  it("rejects invalid age range (min > max)", async () => {
    await startConversation(kv as any, "123", "age-range");
    const env = createEnvWithUser(kv, { id: "123", language: "en" });
    const ctx = createMockCtx({
      message: {
        text: "50-20",
        message_id: 1,
        date: 1,
        chat: { id: 123, type: "private" },
      },
    } as any);

    const result = await handleConversationMessage(ctx, env);
    expect(result).toBe(true);
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Invalid"));
  });

  // --- Distance conversation ---

  // --- Gender-pref conversation ---

  // --- Edge case: default/unrecognized field ---

  it("returns false and clears state for unrecognized field", async () => {
    await setConversationState(kv as any, {
      userId: "123",
      field: "unknown-field",
      step: 0,
    });
    const env = createEnvWithUser(kv, { id: "123", language: "en" });
    const ctx = createMockCtx({
      message: {
        text: "anything",
        message_id: 1,
        date: 1,
        chat: { id: 123, type: "private" },
      },
    } as any);

    const result = await handleConversationMessage(ctx, env);
    expect(result).toBe(false);
    // State should be cleared
    const state = await getConversationState(kv as any, "123");
    expect(state).toBeNull();
  });
});

// ================================================================
// 5. handleContactMessage
// ================================================================

describe("handleContactMessage", () => {
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    kv = mockKV();
  });

  it("rejects contact from another user", async () => {
    const env = createEnvWithUser(kv, { id: "123", language: "en" });
    const ctx = createMockCtx({
      message: {
        contact: {
          user_id: 999,
          phone_number: "+1234567890",
          first_name: "Other",
        },
        message_id: 1,
        date: 1,
        chat: { id: 123, type: "private" },
      },
    } as any);

    const result = await handleContactMessage(ctx, env);
    expect(result).toBe(true);
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining("own contact"),
      expect.anything(),
    );
  });
});

// ================================================================
// 6. handleLocationMessage
// ================================================================

describe("handleLocationMessage", () => {
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    kv = mockKV();
  });

  it("handles reverse geocoding failure gracefully", async () => {
    const env = {
      DB: {} as D1Database,
      KV: kv,
      API_SERVICE: castForTest<Fetcher>({
        fetch: vi.fn().mockImplementation((req: Request) => {
          const url = String(req.url);
          if (url.includes("/geocode")) {
            return Promise.resolve(new Response(null, { status: 500 }));
          }
          if (url.includes("/users/") && req.method === "GET") {
            return Promise.resolve(
              new Response(
                JSON.stringify({ user: { id: "123", language: "en" } }),
                { status: 200 },
              ),
            );
          }
          if (url.includes("/users/") && req.method === "PUT") {
            return Promise.resolve(
              new Response(JSON.stringify({ ok: true }), { status: 200 }),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({}), { status: 200 }),
          );
        }),
      }),
      BOT_TOKEN: "test-token",
    };

    const ctx = createMockCtx({
      message: {
        location: { latitude: -6.2, longitude: 106.8 },
        message_id: 1,
        date: 1,
        chat: { id: 123, type: "private" },
      },
    } as any);

    const result = await handleLocationMessage(ctx, env);
    expect(result).toBe(true);
    // Should still update user with raw lat/lon
    expect(env.API_SERVICE.fetch).toHaveBeenCalledWith(
      expect.objectContaining({ method: "PUT" }),
    );
  });
});

// ================================================================
// 7. checkAndUpdateProfileComplete
// ================================================================

describe("checkAndUpdateProfileComplete", () => {
  let kv: ReturnType<typeof mockKV>;

  beforeEach(() => {
    kv = mockKV();
  });

  it("returns true when profile becomes complete (was not complete before)", async () => {
    const env = createEnvWithUser(kv, {
      id: "123",
      displayName: "TestUser",
      birthDate: "1995-03-15",
      gender: "male",
      bio: "Hello world",
      location: { city: "Jakarta", country: "Indonesia" },
      interests: ["Hiking"],
      mediaUrls: [{ url: "test.jpg", type: "image", uploadedAt: "2024-01-01" }],
      isProfileComplete: false,
    });

    const result = await checkAndUpdateProfileComplete(env, "123");
    expect(result).toBe(true);
    // Should have called PUT to set isProfileComplete = true
    const putCalls = (env.API_SERVICE.fetch as any).mock.calls.filter(
      (call: any) => call[0] instanceof Request && call[0].method === "PUT",
    );
    expect(putCalls.length).toBeGreaterThanOrEqual(1);
    const putBody = await putCalls[putCalls.length - 1][0].text();
    expect(putBody).toContain('"isProfileComplete":true');
  });
});
