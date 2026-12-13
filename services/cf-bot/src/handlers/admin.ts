import { InlineKeyboard } from "grammy";
import type { MyContext } from "../types.js";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";

const log = createLogger("cf-bot.admin");

/**
 * Admin access is identity-based, never advertised: only the
 * ADMIN_CHAT_ID account in a private chat may use these commands, and
 * the command is intentionally not registered with BotFather.
 */
export function isAdmin(ctx: MyContext, env: Env): boolean {
  return (
    !!env.ADMIN_CHAT_ID &&
    !!ctx.from &&
    String(ctx.from.id) === env.ADMIN_CHAT_ID &&
    ctx.chat?.type === "private"
  );
}

interface QueueStats {
  pendingCount: number;
  processingCount: number;
  deliveredCount: number;
  failedCount: number;
  dlqCount: number;
}

interface ErrorSummary {
  count: number;
  latestAt?: string;
}

async function apiJson<T>(env: Env, path: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (env.API_SECRET) headers["x-api-secret"] = env.API_SECRET;
  const res = await env.API_SERVICE.fetch(
    new Request(`http://api${path}`, { method: "GET", headers }),
  );
  if (!res.ok) throw new Error(`API ${res.status} on ${path}`);
  return (await res.json()) as T;
}

export const adminCommand = async (ctx: MyContext, env: Env): Promise<void> => {
  if (!isAdmin(ctx, env)) return;
  const sub = (ctx.message?.text ?? "").split(/\s+/)[1];

  try {
    if (sub === "stats" || sub === "dlq") {
      const stats = await apiJson<QueueStats>(env, "/queue-stats");
      const lines = [
        "🛠 *Admin stats*",
        `Pending: ${stats.pendingCount}`,
        `Processing: ${stats.processingCount}`,
        `Delivered: ${stats.deliveredCount}`,
        `Failed: ${stats.failedCount}`,
        `DLQ: ${stats.dlqCount}`,
      ];
      if (sub === "stats") {
        const summary = await apiJson<ErrorSummary>(
          env,
          "/error-reports/summary?hours=6",
        ).catch(() => null);
        if (summary) {
          lines.push(`\nLow-severity errors (6h): ${summary.count}`);
        }
      }
      const keyboard =
        stats.dlqCount > 0
          ? new InlineKeyboard().text(
              "↩ Replay DLQ to pending",
              "admin:dlq:replay",
            )
          : undefined;
      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: keyboard,
      });
      return;
    }

    await ctx.reply(
      "Admin commands (private chat only):\n/admin stats\n/admin dlq",
    );
  } catch (error) {
    log.error("adminCommand", "Admin command failed", undefined, error);
    await ctx.reply("Admin command failed.").catch(() => {});
  }
};

export async function adminCallback(
  ctx: MyContext,
  env: Env,
  data: string,
): Promise<boolean> {
  if (!isAdmin(ctx, env)) return false;
  if (data !== "admin:dlq:replay") return false;

  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (env.ADMIN_SECRET) headers.set("x-admin-secret", env.ADMIN_SECRET);
    const res = await env.API_SERVICE.fetch(
      new Request("http://api/admin/dlq/replay", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      }),
    );
    if (!res.ok) throw new Error(`API ${res.status} on /admin/dlq/replay`);
    const body = (await res.json()) as { replayedCount?: number };
    await ctx
      .answerCallbackQuery(
        `Replayed ${body.replayedCount ?? 0} DLQ notifications`,
      )
      .catch(() => {});
    await ctx.deleteMessage().catch(() => {});
  } catch (error) {
    log.error("adminCallback", "DLQ replay failed", undefined, error);
    await ctx.answerCallbackQuery("DLQ replay failed").catch(() => {});
  }
  return true;
}
