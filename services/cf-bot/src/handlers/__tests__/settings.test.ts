import { describe, it, expect, vi, beforeEach } from "vitest";
import * as fc from "fast-check";
import {
  handleAgeRangeCallback,
  handleDistanceCallback,
  handleGenderPrefCallback,
} from "../settings.js";
import type { MyContext } from "../../types.js";

/** Single-assertion test helper for partial mocks. */
interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

interface MockUser {
  id: number;
  first_name: string;
  is_bot: boolean;
  language_code?: string;
}

interface MockChat {
  id: number;
  type: string;
}

interface MockCallbackQuery {
  id: string;
  from: MockUser;
  data: string | null;
  message: { message_id: number; chat: MockChat; date: number };
}

// ---------------------------------------------------------------------------
// Mock helpers (following same patterns as match.test.ts and start.test.ts)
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
    _store: store,
  };
}

interface CtxOverrides {
  editMessageText?: ReturnType<typeof vi.fn>;
  reply?: ReturnType<typeof vi.fn>;
  answerCallbackQuery?: ReturnType<typeof vi.fn>;
  deleteMessage?: ReturnType<typeof vi.fn>;
  from?: MockUser | undefined;
  callbackQuery?: MockCallbackQuery | undefined;
  chat?: MockChat;
}

function mockCtx(overrides: CtxOverrides = {}): MyContext {
  return castForTest<MyContext>({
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
 * Creates a mock API service that routes requests based on URL patterns.
 *
 * Patterns can be:
 *   "/users/123"         – matches any method where URL includes this
 *   "PUT:/users/123"     – matches only PUT requests where URL includes "/users/123"
 */
interface ApiResponseMap {
  [key: string]: () => Response;
}

function createMockApiService(responseMap: ApiResponseMap) {
  return {
    fetch: vi.fn().mockImplementation((req: Request) => {
      const url = req.url;
      const method = req.method || "GET";
      // Sort by pattern length descending so more specific patterns match first
      const sortedPatterns = Object.entries(responseMap).sort(
        (a, b) => b[0].length - a[0].length,
      );
      for (const [pattern, factory] of sortedPatterns) {
        if (pattern.includes(":")) {
          // Method-specific pattern: e.g. "PUT:/users/123"
          const colonIdx = pattern.indexOf(":");
          const patternMethod = pattern.slice(0, colonIdx);
          const patternUrl = pattern.slice(colonIdx + 1);
          if (method === patternMethod && url.includes(patternUrl)) {
            return Promise.resolve(factory());
          }
        } else if (url.includes(pattern)) {
          return Promise.resolve(factory());
        }
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    }),
  };
}

/**
 * Helper: build a standard user profile response for API_SERVICE.fetch.
 */
interface UserPreferences {
  minAge?: number;
  maxAge?: number;
  maxDistance?: number;
  genderPreference?: string[];
}

interface UserOverrides {
  id?: string;
  displayName?: string;
  birthDate?: string | undefined;
  age?: number | undefined;
  gender?: string | undefined;
  language?: string | undefined;
  bio?: string;
  location?: {
    city?: string;
    country?: string;
    latitude?: number;
    longitude?: number;
  };
  interests?: string[];
  mediaUrls?: Array<{ url: string; type: string }>;
  phoneNumber?: string;
  isProfileComplete?: boolean;
  preferences?: UserPreferences | undefined;
}

function makeUserResponse(overrides: UserOverrides = {}): Response {
  return new Response(
    JSON.stringify({
      user: {
        id: "123",
        displayName: "Test",
        birthDate: "1999-03-15",
        age: 25,
        gender: "female",
        language: "en",
        bio: "Hello",
        location: {
          city: "NYC",
          country: "USA",
          latitude: 40.7,
          longitude: -74,
        },
        interests: ["music"],
        mediaUrls: [{ url: "https://example.com/photo.jpg", type: "image" }],
        phoneNumber: "+1234567890",
        isProfileComplete: true,
        preferences: {
          minAge: 18,
          maxAge: 35,
          maxDistance: 25,
          genderPreference: ["male"],
        },
        ...overrides,
      },
    }),
    { status: 200 },
  );
}

function makePutOkResponse(): Response {
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}

function makeErrorResponse(status = 500): Response {
  return new Response(JSON.stringify({ error: "Internal Server Error" }), {
    status,
  });
}

interface PutBody {
  user?: {
    preferences?: UserPreferences;
  };
}

/**
 * Helper to extract PUT request body from mock API fetch calls.
 * The mock receives a Request object; we await .text() to get the body.
 */
async function getPutRequestBody(
  fetchMock: ReturnType<typeof vi.fn>,
): Promise<PutBody | null> {
  const calls = (fetchMock as any).mock.calls as any[];
  for (const call of calls) {
    const req = call[0] as Request;
    if ((req as any).method === "PUT") {
      const text = await req.text();
      return JSON.parse(text);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("Settings Handlers", () => {
  let kv: ReturnType<typeof mockKV>;
  let ctx: MyContext;
  let env: any;

  function makeEnvForCommand(apiExtra: ApiResponseMap = {}) {
    return {
      KV: kv,
      API_SERVICE: createMockApiService({
        "/users/123": () => makeUserResponse(),
        ...apiExtra,
      }),
    };
  }

  beforeEach(() => {
    kv = mockKV();
    ctx = mockCtx();
    env = makeEnvForCommand();
  });

  // =========================================================================
  // settingsCommand
  // =========================================================================

  // =========================================================================
  // settingsCallbacks
  // =========================================================================

  // =========================================================================
  // handleAgeRangeCallback
  // =========================================================================
  describe("handleAgeRangeCallback", () => {
    function makeEnvForAge(
      userOverrides: UserOverrides = {},
      putResponseOverride?: Response,
    ) {
      const responses: ApiResponseMap = {
        "/users/123": () => makeUserResponse(userOverrides),
      };
      if (putResponseOverride) {
        responses["PUT:/users/123"] = () => putResponseOverride;
      }
      return {
        KV: kv,
        API_SERVICE: createMockApiService(responses),
      };
    }

    beforeEach(() => {
      kv = mockKV();
      ctx = mockCtx({ editMessageText: vi.fn().mockResolvedValue(undefined) });
      env = makeEnvForAge();
    });

    describe("agerange:max:X", () => {
      it("validates max >= min and updates preferences on success", async () => {
        await kv.put(
          "conversation:123",
          JSON.stringify({
            userId: "123",
            field: "age-range",
            step: 1,
            data: { min: 20 },
          }),
        );
        env = makeEnvForAge({}, makePutOkResponse());

        const result = await handleAgeRangeCallback(
          ctx,
          env,
          "agerange:max:30",
        );
        expect(result).toBe(true);

        expect(ctx.editMessageText).toHaveBeenCalledWith(
          expect.stringContaining("20–30"),
          expect.any(Object),
        );
        expect(ctx.reply).toHaveBeenCalledWith(
          "👇 Use the menu below to navigate:",
          expect.any(Object),
        );
        const stateAfter = await kv.get("conversation:123");
        expect(stateAfter).toBeNull();
      });

      it("shows error when max < min", async () => {
        await kv.put(
          "conversation:123",
          JSON.stringify({
            userId: "123",
            field: "age-range",
            step: 1,
            data: { min: 35 },
          }),
        );

        const result = await handleAgeRangeCallback(
          ctx,
          env,
          "agerange:max:30",
        );
        expect(result).toBe(true);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
          "Max must be ≥ 35",
        );
        expect(ctx.editMessageText).not.toHaveBeenCalled();
      });

      it("handles invalid selection (NaN max)", async () => {
        const result = await handleAgeRangeCallback(
          ctx,
          env,
          "agerange:max:xyz",
        );
        expect(result).toBe(true);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
          "Invalid selection.",
        );
      });

      it("handles update failure (PUT returns error)", async () => {
        await kv.put(
          "conversation:123",
          JSON.stringify({
            userId: "123",
            field: "age-range",
            step: 1,
            data: { min: 18 },
          }),
        );
        env = makeEnvForAge({}, makeErrorResponse(500));

        const result = await handleAgeRangeCallback(
          ctx,
          env,
          "agerange:max:30",
        );
        expect(result).toBe(true);
        // On update failure: genericError reply with main menu
        expect(ctx.reply).toHaveBeenCalledWith(
          expect.stringContaining("❌ Sorry, something went wrong"),
          expect.objectContaining({ reply_markup: expect.anything() }),
        );
        expect(ctx.editMessageText).not.toHaveBeenCalled();
      });
    });
  });

  // =========================================================================
  // handleDistanceCallback
  // =========================================================================
  describe("handleDistanceCallback", () => {
    function makeEnvForDistance(
      userOverrides: UserOverrides = {},
      putResponseOverride?: Response,
    ) {
      const responses: ApiResponseMap = {
        "/users/123": () => makeUserResponse(userOverrides),
      };
      if (putResponseOverride) {
        responses["PUT:/users/123"] = () => putResponseOverride;
      }
      return {
        KV: kv,
        API_SERVICE: createMockApiService(responses),
      };
    }

    beforeEach(() => {
      kv = mockKV();
      ctx = mockCtx({ editMessageText: vi.fn().mockResolvedValue(undefined) });
      env = makeEnvForDistance();
    });

    describe("distance:X", () => {
      it("rejects distance < 1", async () => {
        const result = await handleDistanceCallback(ctx, env, "distance:0");
        expect(result).toBe(true);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
          "Invalid distance.",
        );
        expect(ctx.editMessageText).not.toHaveBeenCalled();
      });

      it("rejects distance > 500", async () => {
        const result = await handleDistanceCallback(ctx, env, "distance:501");
        expect(result).toBe(true);
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
          "Invalid distance.",
        );
      });

      it("handles update failure (PUT returns error)", async () => {
        env = makeEnvForDistance({}, makeErrorResponse(500));
        const result = await handleDistanceCallback(ctx, env, "distance:25");
        expect(result).toBe(true);

        expect(ctx.reply).toHaveBeenCalledWith(
          expect.stringContaining("❌ Sorry, something went wrong"),
          expect.objectContaining({ reply_markup: expect.anything() }),
        );
        expect(ctx.editMessageText).not.toHaveBeenCalled();
      });

      it("merges with existing preferences on update", async () => {
        env = makeEnvForDistance(
          {
            preferences: {
              minAge: 20,
              maxAge: 40,
              maxDistance: 50,
              genderPreference: ["female"],
            },
          },
          makePutOkResponse(),
        );
        const result = await handleDistanceCallback(ctx, env, "distance:100");
        expect(result).toBe(true);

        const body = await getPutRequestBody(env.API_SERVICE.fetch);
        expect(body).not.toBeNull();
        expect((body! as any).user.preferences.maxDistance).toBe(100);
        expect((body! as any).user.preferences.minAge).toBe(20);

        expect(ctx.editMessageText).toHaveBeenCalledWith(
          expect.stringContaining("100 km"),
          expect.any(Object),
        );
      });
    });

    it("uses fallback language en when user has no language set", async () => {
      env = makeEnvForDistance({ language: undefined }, makePutOkResponse());
      const result = await handleDistanceCallback(ctx, env, "distance:5");
      expect(result).toBe(true);
      expect(ctx.editMessageText).toHaveBeenCalledWith(
        expect.stringContaining("5 km"),
        expect.any(Object),
      );
    });
  });

  // =========================================================================
  // handleGenderPrefCallback
  // =========================================================================
  describe("handleGenderPrefCallback", () => {
    function makeEnvForGender(
      userOverrides: UserOverrides = {},
      putResponseOverride?: Response,
    ) {
      const responses: ApiResponseMap = {
        "/users/123": () => makeUserResponse(userOverrides),
      };
      if (putResponseOverride) {
        responses["PUT:/users/123"] = () => putResponseOverride;
      }
      return {
        KV: kv,
        API_SERVICE: createMockApiService(responses),
      };
    }

    beforeEach(() => {
      kv = mockKV();
      ctx = mockCtx({ editMessageText: vi.fn().mockResolvedValue(undefined) });
      env = makeEnvForGender({}, makePutOkResponse());
    });

    describe("update failure", () => {
      it("shows error when PUT fails", async () => {
        env = makeEnvForGender({}, makeErrorResponse(500));
        const result = await handleGenderPrefCallback(
          ctx,
          env,
          "genderpref:male",
        );
        expect(result).toBe(true);

        expect(ctx.reply).toHaveBeenCalledWith(
          expect.stringContaining("❌ Sorry, something went wrong"),
          expect.objectContaining({ reply_markup: expect.anything() }),
        );
        expect(ctx.editMessageText).not.toHaveBeenCalled();
      });
    });

    it("merges with existing preferences on update", async () => {
      env = makeEnvForGender(
        {
          preferences: {
            minAge: 20,
            maxAge: 35,
            maxDistance: 50,
            genderPreference: ["male"],
          },
        },
        makePutOkResponse(),
      );
      const result = await handleGenderPrefCallback(
        ctx,
        env,
        "genderpref:female",
      );
      expect(result).toBe(true);

      const body = await getPutRequestBody(env.API_SERVICE.fetch);
      expect((body! as any).user.preferences.genderPreference).toEqual([
        "female",
      ]);
      expect((body! as any).user.preferences.minAge).toBe(20);
      expect((body! as any).user.preferences.maxDistance).toBe(50);
    });
  });

  // =========================================================================
  // Full settings flow (callback chain)
  // =========================================================================

  // =========================================================================
  // settingsCallbacks — settings:language case
  // =========================================================================

  // =========================================================================
  // handleSettingsLanguageCallback
  // =========================================================================

  // =========================================================================
  // Pure function coverage via exported handlers — formatGenderPreference
  // =========================================================================

  // =========================================================================
  // Pure function coverage via exported handlers — buildAgeGridKeyboard
  // =========================================================================
  describe("buildAgeGridKeyboard (via handleAgeRangeCallback)", () => {
    beforeEach(() => {
      kv = mockKV();
      ctx = mockCtx({ editMessageText: vi.fn().mockResolvedValue(undefined) });
    });

    it("generates max grid with selectedMin filtering (skips ages below min)", async () => {
      await kv.put(
        "conversation:123",
        JSON.stringify({
          userId: "123",
          field: "age-range",
          step: 1,
          data: { min: 25 },
        }),
      );
      env = {
        KV: kv,
        API_SERVICE: createMockApiService({
          "/users/123": () =>
            makeUserResponse({ age: 25, birthDate: undefined }),
        }),
      };
      await handleAgeRangeCallback(ctx, env, "agerange:min:25");
      const editCall = (ctx.editMessageText as any).mock.calls[0];
      const replyMarkup = editCall[1]?.reply_markup as any;
      const buttons = (replyMarkup?.inline_keyboard ?? []).flat();
      const ageButtons = buttons.filter(
        (b: any) =>
          b.callback_data && b.callback_data.startsWith("agerange:max:"),
      );
      // Should start at 25 (the selected min), not at gridStart
      expect(ageButtons[0].text).toBe("25");
    });
  });

  // =========================================================================
  // Pure function coverage via exported handlers — buildDistanceKeyboard
  // =========================================================================

  // =========================================================================
  // Pure function coverage via exported handlers — buildGenderPrefKeyboard
  // =========================================================================

  // =========================================================================
  // Pure function coverage via exported handlers — getSettingsKeyboard
  // =========================================================================

  // =========================================================================
  // Pure function coverage — getLanguageLabel (via settingsCommand)
  // =========================================================================

  // =========================================================================
  // handleDistanceCallback — edge case: distance:manual with unknown user
  // =========================================================================

  // =========================================================================
  // handleAgeRangeCallback — edge cases for age extremes
  // =========================================================================
});

// =========================================================================
// Age-range callback bounds fuzz (forged/stale callback_data)
// Bug caught: agerange:min/max accepted any integer (e.g. 9999),
// persisting inverted/huge ranges that zero out match eligibility.
// =========================================================================
describe("handleAgeRangeCallback bounds fuzz", () => {
  function makeAgeEnv(kv: ReturnType<typeof mockKV>) {
    return {
      KV: kv,
      API_SERVICE: createMockApiService({
        "/users/123": () => makeUserResponse({ age: 25 }),
        "PUT:/users/123": () => makePutOkResponse(),
      }),
    };
  }

  it("min callback only saves state for ages in [12, 80]", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -999, max: 99999 }), async (min) => {
        const kv2 = mockKV();
        const ctx2 = mockCtx({
          editMessageText: vi.fn().mockResolvedValue(undefined),
        });
        const result = await handleAgeRangeCallback(
          ctx2,
          makeAgeEnv(kv2) as never,
          `agerange:min:${min}`,
        );
        expect(result).toBe(true);
        const raw = await kv2.get("conversation:123");
        if (min >= 12 && min <= 80) {
          expect(JSON.parse(raw!).data.min).toBe(min);
        } else {
          expect(raw).toBeNull();
          expect(ctx2.answerCallbackQuery).toHaveBeenCalledWith(
            "Age must be between 12 and 80.",
          );
        }
      }),
      { numRuns: 200 },
    );
  });

  it("max callback only persists prefs within [max(min,12), 80]", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -999, max: 99999 }), async (max) => {
        const kv2 = mockKV();
        await kv2.put(
          "conversation:123",
          JSON.stringify({
            userId: "123",
            field: "age-range",
            step: 1,
            data: { min: 20 },
          }),
        );
        const ctx2 = mockCtx({
          editMessageText: vi.fn().mockResolvedValue(undefined),
        });
        const result = await handleAgeRangeCallback(
          ctx2,
          makeAgeEnv(kv2) as never,
          `agerange:max:${max}`,
        );
        expect(result).toBe(true);
        const raw = await kv2.get("conversation:123");
        if (max >= 20 && max <= 80) {
          // Success clears conversation state.
          expect(raw).toBeNull();
        } else {
          // Rejected: seeded state untouched, no preference write path.
          expect(raw).not.toBeNull();
          expect(JSON.parse(raw!).data.min).toBe(20);
        }
      }),
      { numRuns: 200 },
    );
  });
});
