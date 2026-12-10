import { describe, it, expect, vi } from "vitest";
import { profileCommand } from "../profile.js";

describe("profile handler", () => {
  function createCtx<T>(overrides?: T) {
    return {
      from: { id: 123, first_name: "Test" },
      chat: { id: 123 },
      reply: vi.fn(async () => {}),
      replyWithPhoto: vi.fn(async () => {}),
      replyWithVideo: vi.fn(async () => {}),
      ...overrides,
    } as any;
  }

  function createEnv<T>(userOverrides?: T) {
    return {
      API_SERVICE: {
        fetch: vi.fn(async () => ({
          ok: true,
          json: async () => ({
            user: {
              id: "123",
              displayName: "Alice",
              age: 25,
              gender: "female",
              bio: "Hello",
              location: {
                city: "NYC",
                country: "USA",
                latitude: 40.7,
                longitude: -74,
              },
              interests: ["music", "travel"],
              mediaUrls: [],
              isProfileComplete: true,
              phoneNumber: "+1234567890",
              ...userOverrides,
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
    } as any;
  }

  it("falls back to text reply on media send error", async () => {
    const ctx = createCtx({
      replyWithPhoto: vi.fn(async () => {
        throw new Error("send failed");
      }),
    });
    const env = createEnv({
      mediaUrls: [{ url: "https://example.com/photo.jpg", type: "image" }],
    });

    await profileCommand(ctx, env);
    expect(ctx.reply).toHaveBeenCalled();
  });

  it("trusts the age column over birthDate when manually updated", async () => {
    const ctx = createCtx();
    const env = createEnv({
      birthDate: "1990-01-01",
      age: 99,
    });

    await profileCommand(ctx, env);
    const call = (ctx.reply as any).mock.calls[0];
    expect(call[0]).toContain("99");
    expect(call[0]).not.toContain("35"); // ~age from 1990-01-01
  });

  it("falls back to birthDate computation when age column is missing", async () => {
    const ctx = createCtx();
    const env = createEnv({
      birthDate: "1990-01-01",
      age: undefined,
    });

    await profileCommand(ctx, env);
    const call = (ctx.reply as any).mock.calls[0];
    expect(call[0]).toMatch(/3[456]/);
  });
});
