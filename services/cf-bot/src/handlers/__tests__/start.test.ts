import { describe, it, expect, vi } from "vitest";
import { startCommand, languageCallback } from "../start.js";

describe("start handler", () => {
  function createCtx<T>(overrides?: T) {
    return {
      from: { id: 123, first_name: "Test" },
      message: { text: "/start" },
      chat: { id: 123 },
      reply: vi.fn(async () => {}),
      answerCallbackQuery: vi.fn(async () => {}),
      editMessageText: vi.fn(async () => {}),
      callbackQuery: undefined,
      ...overrides,
    } as any;
  }

  function createEnv<T>(overrides?: T) {
    return {
      API_SERVICE: {
        fetch: vi.fn(async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            user: {
              id: "123",
              displayName: "Test",
              language: "en",
              isProfileComplete: true,
              phoneNumber: "+123",
            },
          }),
          text: async () => "ok",
        })),
      },
      KV: {
        get: vi.fn(async () => null),
        put: vi.fn(async () => {}),
        delete: vi.fn(async () => {}),
      },
      ...overrides,
    } as any;
  }

  describe("startCommand", () => {
    it("handles referral code from deep link", async () => {
      const ctx = createCtx({ message: { text: "/start ref_ABC123" } });
      const env = createEnv();

      await startCommand(ctx, env);
      expect(env.API_SERVICE.fetch).toHaveBeenCalled();
    });
  });

  describe("languageCallback", () => {
    it("falls back to DEFAULT_LANGUAGE for unsupported lang code", async () => {
      const ctx = createCtx({ callbackQuery: { data: "lang:fr" } });
      const env = createEnv();

      const result = await languageCallback(ctx, env, "lang:fr");
      expect(result).toBe(true);

      const putCall = (
        env.API_SERVICE.fetch as ReturnType<typeof vi.fn>
      ).mock.calls.find((c: unknown[]) => (c[0] as Request)?.method === "PUT");
      expect(putCall).toBeDefined();
      const body = JSON.parse(await (putCall![0] as Request).text());
      expect(["en", "id"]).toContain(body.user.language);
      expect(body.user.language).not.toBe("fr");
    });
  });

  describe("startCommand edge cases", () => {
    it("prompts phone verification for complete user without phone", async () => {
      const ctx = createCtx();
      const env = createEnv({
        API_SERVICE: {
          fetch: vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              user: {
                id: "123",
                displayName: "Test",
                birthDate: "1990-01-01",
                gender: "female",
                bio: "Hello",
                location: {
                  city: "NYC",
                  country: "USA",
                },
                interests: ["music"],
                mediaUrls: [
                  { url: "https://example.com/photo.jpg", type: "image" },
                ],
                language: "en",
                isProfileComplete: true,
                phoneNumber: "",
              },
            }),
            text: async () => "ok",
          })),
        },
      });

      await startCommand(ctx, env);
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining("verify your phone"),
        expect.any(Object),
      );
    });
  });
});
