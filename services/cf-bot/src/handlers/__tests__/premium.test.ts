import { describe, it, expect, vi } from "vitest";
import { premiumCommand, referralCommand } from "../premium.js";
import type { MyContext } from "../../types.js";
import { mockKV } from "./test-helpers.js";

/** Single-assertion test helper for partial mocks. */
interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

// ────────────────────────────────────────────────────────────────────────────
// Mock response helpers
// ────────────────────────────────────────────────────────────────────────────

interface MockApi {
  createInvoiceLink: ReturnType<typeof vi.fn>;
  getMe: ReturnType<typeof vi.fn>;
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
  data: string | undefined;
  from?: MockUser;
  message?: { message_id: number; chat: MockChat; date: number };
}

interface MockMe {
  username: string;
  id: number;
  is_bot: boolean;
  first_name: string;
}

interface MockApiPayload {
  user?: {
    id: string;
    displayName: string;
    isProfileComplete: boolean;
    phoneNumber: string;
    subscriptionExpiresAt?: string;
    referralCode?: string;
    referralCount?: number;
    referralBonusSwipes?: number;
  };
  tier?: string;
  likesRemaining?: number;
  likesTotal?: number;
  dislikesRemaining?: number;
  dislikesTotal?: number;
}

function ok(data: MockApiPayload): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function err(status = 500): Response {
  return new Response("Internal Server Error", { status });
}

// ────────────────────────────────────────────────────────────────────────────
// Context builder
// ────────────────────────────────────────────────────────────────────────────

interface CtxOverrides {
  from?: MockUser | undefined;
  reply?: ReturnType<typeof vi.fn>;
  answerCallbackQuery?: ReturnType<typeof vi.fn>;
  deleteMessage?: ReturnType<typeof vi.fn>;
  api?: Partial<MockApi>;
  me?: MockMe | undefined;
  callbackQuery?: MockCallbackQuery | undefined;
  chat?: MockChat;
}

function mockCtx(overrides: CtxOverrides = {}): MyContext {
  const defaults = {
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    from: { id: 123, first_name: "Test", is_bot: false, language_code: "en" },
    api: {
      createInvoiceLink: vi.fn().mockResolvedValue("https://t.me/invoice/mock"),
      getMe: vi.fn().mockResolvedValue({ username: "testbot" }),
    },
    me: { username: "testbot", id: 1, is_bot: true, first_name: "TestBot" },
    callbackQuery: undefined,
    chat: { id: 123, type: "private" },
  };
  const merged = { ...defaults, ...overrides };
  // Deep-merge api so partial overrides don't wipe createInvoiceLink/getMe
  if (overrides.api) {
    merged.api = {
      ...defaults.api,
      ...overrides.api,
    };
  }
  return castForTest<MyContext>(merged);
}

// ────────────────────────────────────────────────────────────────────────────
// API service mock factory (matches existing patterns)
// ────────────────────────────────────────────────────────────────────────────

interface ResponseMap {
  [key: string]: () => Response;
}

function createMockApiService(responseMap: ResponseMap) {
  return {
    fetch: vi.fn().mockImplementation((req: Request) => {
      const url = req.url;
      const sortedPatterns = Object.entries(responseMap).sort(
        (a, b) => b[0].length - a[0].length,
      );
      for (const [pattern, factory] of sortedPatterns) {
        if (url.includes(pattern)) {
          return Promise.resolve(factory());
        }
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    }),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Reusable payloads
// ────────────────────────────────────────────────────────────────────────────

const existingUser = {
  id: "123",
  displayName: "Test",
  isProfileComplete: true,
  phoneNumber: "+123",
};

const interactionFree = {
  tier: "free",
  likesRemaining: 5,
  likesTotal: 15,
  dislikesRemaining: 10,
  dislikesTotal: 35,
};

const interactionPremium = {
  tier: "premium",
  likesRemaining: 999,
  likesTotal: 999,
  dislikesRemaining: 999,
  dislikesTotal: 999,
};

const interactionPremiumPlus = {
  tier: "premium_plus",
  likesRemaining: 9999,
  likesTotal: 9999,
  dislikesRemaining: 9999,
  dislikesTotal: 9999,
};

/**
 * User data with subscription expiry.
 * Use a date/time safely in the past so toLocaleDateString("en-GB")
 * is timezone-agnostic (no UTC midnight == next-day issues).
 */
const expiryDateStr = "2026-06-15T12:00:00Z"; // June 15, 2026 noon UTC

function userWithExpiry() {
  return { user: { ...existingUser, subscriptionExpiresAt: expiryDateStr } };
}

/**
 * Handlers map with a default GET /users/123 that makes ensureUserExists
 * succeed. Extra entries typically supply interaction-status or similar.
 */
function withUser(extra: ResponseMap = {}): ResponseMap {
  return {
    "/users/123": () => ok({ user: existingUser }),
    ...extra,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Keyboard helpers
// ────────────────────────────────────────────────────────────────────────────

/** Flatten all inline keyboard rows into a single array of buttons. */
function flatButtons(replyCall: any): any[] {
  const opts = replyCall.mock.calls[0]?.[1];
  const kb = opts?.reply_markup as any;
  return (kb?.inline_keyboard ?? []).flat();
}

// ────────────────────────────────────────────────────────────────────────────
// premiumCommand
// ────────────────────────────────────────────────────────────────────────────

describe("premiumCommand", () => {
  // ── free tier ──────────────────────────────────────────────────────────

  // ── premium tier ───────────────────────────────────────────────────────

  describe("premium tier", () => {
    it("creates only Premium+ invoice (no Premium button for premium users)", async () => {
      const ctx = mockCtx();
      const env = {
        API_SERVICE: createMockApiService(
          withUser({
            "/users/123/interaction-status": () => ok(interactionPremium),
          }),
        ),
      } as any;

      await premiumCommand(ctx, env);

      // Only one invoice: Premium+
      expect(ctx.api.createInvoiceLink).toHaveBeenCalledTimes(1);
      expect(ctx.api.createInvoiceLink).toHaveBeenCalledWith(
        expect.stringContaining("MeetMatch Premium+"),
        expect.any(String),
        "premium_123_premium_plus",
        expect.any(String),
        expect.any(String),
        expect.any(Array),
      );

      // URL button is Premium+ only (the text "Buy Premium+" naturally
      // includes "Buy Premium" as a substring, so we verify the exact label).
      const buttons = flatButtons(ctx.reply);
      const urlButtons = buttons.filter((b: any) => b.url);
      expect(urlButtons).toHaveLength(1);
      // The button says "💎 Buy Premium+ (1000 Stars)"
      expect(urlButtons[0].text).toBe(`💎 Buy Premium+ (1000 Stars)`);
    });
  });

  // ── premium_plus tier ──────────────────────────────────────────────────

  describe("premium_plus tier", () => {
    it("displays Premium+ plan with expiry and zero buy buttons", async () => {
      const ctx = mockCtx();
      const env = {
        API_SERVICE: createMockApiService({
          "/users/123/interaction-status": () => ok(interactionPremiumPlus),
          "/users/123": () => ok(userWithExpiry()),
        }),
      } as any;

      await premiumCommand(ctx, env);

      const msg: string = (ctx.reply as any).mock.calls[0][0];
      expect(msg).toContain("*Current plan:* Premium+ 💎");
      expect(msg).toContain("📅 Expires:");

      // No invoice links at all
      expect(ctx.api.createInvoiceLink).not.toHaveBeenCalled();

      // No URL buttons (no buy buttons)
      const buttons = flatButtons(ctx.reply);
      const urlButtons = buttons.filter((b: any) => b.url);
      expect(urlButtons).toHaveLength(0);

      // Still has referral and close text buttons
      const textButtons = buttons.filter((b: any) => b.callback_data);
      expect(
        textButtons.some((b: any) => b.callback_data === "referral:show"),
      ).toBe(true);
      expect(
        textButtons.some((b: any) => b.callback_data === "premium:close"),
      ).toBe(true);
    });
  });

  // ── error paths ────────────────────────────────────────────────────────

  describe("error handling", () => {
    it("handles Premium invoice failure — Premium+ button still created", async () => {
      const ctx = mockCtx();
      const customInvoice = vi
        .fn()
        .mockRejectedValueOnce(new Error("invoice err"))
        .mockResolvedValueOnce("https://t.me/plus-link");
      (ctx as any).api = {
        createInvoiceLink: customInvoice,
        getMe: vi.fn().mockResolvedValue({ username: "testbot" }),
      };

      const env = {
        API_SERVICE: createMockApiService(
          withUser({
            "/users/123/interaction-status": () => ok(interactionFree),
          }),
        ),
      } as any;

      await premiumCommand(ctx, env);

      const buttons = flatButtons(ctx.reply);
      const urlButtons = buttons.filter((b: any) => b.url);
      expect(urlButtons).toHaveLength(1);
      // Only the Premium+ button survives; its exact text should contain "Buy Premium+"
      expect(urlButtons[0].text).toContain("Buy Premium+");
      // But we must NOT see "Buy Premium (" which is the Premium tier button
      expect(urlButtons[0].text).not.toMatch(/Buy Premium\s*\(/);
    });

    it("handles Premium+ invoice failure — Premium button still created", async () => {
      const ctx = mockCtx();
      const customInvoice = vi
        .fn()
        .mockResolvedValueOnce("https://t.me/prem-link")
        .mockRejectedValueOnce(new Error("invoice err"));
      (ctx as any).api = {
        createInvoiceLink: customInvoice,
        getMe: vi.fn().mockResolvedValue({ username: "testbot" }),
      };

      const env = {
        API_SERVICE: createMockApiService(
          withUser({
            "/users/123/interaction-status": () => ok(interactionFree),
          }),
        ),
      } as any;

      await premiumCommand(ctx, env);

      const buttons = flatButtons(ctx.reply);
      const urlButtons = buttons.filter((b: any) => b.url);
      expect(urlButtons).toHaveLength(1);
      expect(urlButtons[0].text).toContain("Buy Premium");
      expect(urlButtons[0].text).not.toContain("Buy Premium+");
    });

    it("handles both invoice links failing — no URL buttons, Share+Close remain", async () => {
      const ctx = mockCtx();
      (ctx as any).api = {
        createInvoiceLink: vi.fn().mockRejectedValue(new Error("fail")),
        getMe: vi.fn().mockResolvedValue({ username: "testbot" }),
      };

      const env = {
        API_SERVICE: createMockApiService(
          withUser({
            "/users/123/interaction-status": () => ok(interactionFree),
          }),
        ),
      } as any;

      await premiumCommand(ctx, env);

      const buttons = flatButtons(ctx.reply);
      const urlButtons = buttons.filter((b: any) => b.url);
      expect(urlButtons).toHaveLength(0);

      const cbButtons = buttons.filter((b: any) => b.callback_data);
      expect(
        cbButtons.some((b: any) => b.callback_data === "referral:show"),
      ).toBe(true);
      expect(
        cbButtons.some((b: any) => b.callback_data === "premium:close"),
      ).toBe(true);
    });

    it("catches unhandled errors and replies with generic message", async () => {
      const ctx = mockCtx();
      // First reply throws — caught by premiumCommand's try/catch.
      // The catch-block also calls reply, which must succeed so we chain.
      ctx.reply = vi
        .fn()
        .mockRejectedValueOnce(new Error("boom"))
        .mockResolvedValue(undefined);

      const env = {
        KV: mockKV(),
        API_SERVICE: createMockApiService(
          withUser({
            "/users/123/interaction-status": () => ok(interactionFree),
          }),
        ),
      } as any;

      await premiumCommand(ctx, env);

      // The catch handler calls replyWithError which replies with trace ID
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining("Trace ID:"),
        expect.anything(),
      );
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// referralCommand
// ────────────────────────────────────────────────────────────────────────────

describe("referralCommand", () => {
  describe("success path", () => {
    it("handles missing referral code — shows N/A, no link, no share/copy buttons", async () => {
      const ctx = mockCtx();
      const env = {
        API_SERVICE: createMockApiService({
          "/users/123": () =>
            ok({
              user: {
                ...existingUser,
                referralCount: 0,
                referralBonusSwipes: 0,
              },
            }),
          "/users/123/referral": () => err(500),
        }),
      } as any;

      await referralCommand(ctx, env);

      const msg: string = (ctx.reply as any).mock.calls[0][0];
      expect(msg).toContain("N/A");
      expect(msg).not.toContain("https://t.me/");

      const buttons = flatButtons(ctx.reply);
      expect(buttons.some((b: any) => b.url)).toBe(false);
      expect(buttons.some((b: any) => b.copy_text)).toBe(false);
    });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// premiumCallbacks
// ────────────────────────────────────────────────────────────────────────────
