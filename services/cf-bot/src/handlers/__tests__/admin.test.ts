import { describe, it, expect, vi } from "vitest";
import { adminCommand, adminCallback } from "../admin.js";
import type { Env } from "../../index.js";

interface TestCastInput {}

function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

function mockCtx(
  overrides: {
    fromId?: number;
    chatType?: string;
    text?: string;
    data?: string;
  } = {},
) {
  return {
    from: { id: overrides.fromId ?? 999, first_name: "Admin" },
    chat: {
      id: overrides.fromId ?? 999,
      type: overrides.chatType ?? "private",
    },
    message: {
      text: overrides.text ?? "/admin stats",
      message_id: 1,
      chat: {
        id: overrides.fromId ?? 999,
        type: overrides.chatType ?? "private",
      },
      date: 1,
    },
    callbackQuery: overrides.data
      ? {
          id: "cb1",
          data: overrides.data,
          message: {
            message_id: 1,
            chat: { id: overrides.fromId ?? 999, type: "private" },
            date: 1,
          },
        }
      : undefined,
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
  };
}

function mockEnv(fetchImpl: (req: Request) => Promise<Response>) {
  return castForTest<Env>({
    ADMIN_CHAT_ID: "999",
    ADMIN_SECRET: "admsec",
    API_SECRET: "svcsec",
    API_SERVICE: castForTest<Fetcher>({ fetch: vi.fn(fetchImpl) }),
  });
}

// Bugs caught: admin surfaces reachable by non-admins (identity is only
// an outbound alert destination today), and DLQ replay without the
// dedicated admin secret.
describe("admin commands", () => {
  it("ignores non-admin users silently", async () => {
    const ctx = mockCtx({ fromId: 123 });
    const env = mockEnv(async () => new Response("{}", { status: 200 }));
    await adminCommand(ctx as never, env);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("ignores admin command in group chats", async () => {
    const ctx = mockCtx({ chatType: "group" });
    const env = mockEnv(async () => new Response("{}", { status: 200 }));
    await adminCommand(ctx as never, env);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("replies with queue stats for /admin stats", async () => {
    const ctx = mockCtx({ text: "/admin stats" });
    const env = mockEnv(async (req) => {
      if (req.url.includes("/queue-stats")) {
        return Response.json({
          pendingCount: 3,
          processingCount: 1,
          deliveredCount: 10,
          failedCount: 2,
          dlqCount: 4,
        });
      }
      return Response.json({ count: 7, sources: [], latestAt: "2026-01-01" });
    });
    await adminCommand(ctx as never, env);
    const text = String(
      (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0][0],
    );
    expect(text).toContain("DLQ: 4");
    expect(text).toContain("Pending: 3");
  });

  it("replays DLQ with the admin secret header", async () => {
    const seen: Array<{ url: string; adminHeader: string | null }> = [];
    const ctx = mockCtx({ data: "admin:dlq:replay" });
    const env = mockEnv(async (req) => {
      seen.push({
        url: req.url,
        adminHeader: req.headers.get("x-admin-secret"),
      });
      return Response.json({ replayedCount: 5 });
    });
    const handled = await adminCallback(ctx as never, env, "admin:dlq:replay");
    expect(handled).toBe(true);
    expect(seen[0].url).toContain("/admin/dlq/replay");
    expect(seen[0].adminHeader).toBe("admsec");
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
      "Replayed 5 DLQ notifications",
    );
  });

  it("does not handle admin callbacks from non-admins", async () => {
    const ctx = mockCtx({ fromId: 123, data: "admin:dlq:replay" });
    const env = mockEnv(async () => Response.json({ replayedCount: 1 }));
    const handled = await adminCallback(ctx as never, env, "admin:dlq:replay");
    expect(handled).toBe(false);
  });
});
