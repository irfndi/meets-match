import { InlineKeyboard } from "grammy";
import type { MyContext } from "../types.js";
import type { Env } from "../index.js";
import {
  getJourney,
  recordJourneyError,
  generateTraceId,
  formatJourneyForReport,
  recordJourneyEvent,
} from "./journey.js";
import { getMainMenuKeyboard } from "./main-menu.js";
import { t, type Language } from "./i18n.js";
import { getVersionInfo } from "./version.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import {
  classifySeverity,
  buildErrorSource,
  sendImmediateAlert,
  queueAlert,
} from "./admin-alerts.js";

const log = createLogger("cf-bot");

export function isBotBlockedError(cause: unknown): boolean {
  // Any permanent delivery failure (blocked, kicked, deactivated, chat
  // not found, never-started) should be swallowed silently — retrying
  // or error-replying can never succeed.
  return isPermanentDeliveryError(cause);
}

/**
 * Detects permanent Telegram delivery failures that should never be retried.
 * These happen when the user deleted their account, blocked the bot,
 * or never started a chat with the bot.
 */
export function isPermanentDeliveryError(cause: unknown): boolean {
  if (cause instanceof Error) {
    const msg = cause.message.toLowerCase();
    return (
      msg.includes("chat not found") ||
      msg.includes("bot was blocked by the user") ||
      msg.includes("user is deactivated") ||
      msg.includes("forbidden: bot was blocked") ||
      // Telegram returns this when the user never started a chat with the
      // bot, so the message can never be delivered.
      msg.includes("can't initiate conversation") ||
      msg.includes("cannot initiate conversation")
    );
  }
  return false;
}

export interface ErrorContext {
  command?: string;
  action?: string;
  targetUserId?: string;
  extra?: string;
  userTier?: string;
  userLanguage?: string;
}

interface ErrorReportPayload {
  reporterId: string;
  traceId: string;
  message: string;
  journey: string;
  severity: "high" | "low";
  source: string;
  botVersion: string;
  apiVersion: string;
  errorStack?: string;
  userLanguage?: string;
  userTier?: string;
  triggerInput?: string;
  kvSession?: string;
  cfMetadata?: string;
}

interface HealthResponse {
  version?: { version?: string };
}

/** Fetch API version via service binding (lightweight health check). */
async function fetchApiVersion(env: Env): Promise<string> {
  try {
    const res = await env.API_SERVICE.fetch(new Request("http://api/health"));
    if (res.ok) {
      const data = (await res.json()) as HealthResponse;
      const version = data.version?.version;
      if (version) return version;
    }
  } catch {
    /* ignore */
  }
  return "unknown";
}

/** Build the enriched error report payload. */
async function buildErrorReportPayload(
  ctx: MyContext,
  env: Env,
  traceId: string,
  context: ErrorContext | undefined,
  cause: unknown,
): Promise<ErrorReportPayload> {
  const userId = ctx.from ? String(ctx.from.id) : "unknown";
  const source = buildErrorSource(context);
  const severity = classifySeverity(context);

  // Versions
  const botVersion = getVersionInfo().version;
  const apiVersion = await fetchApiVersion(env);

  // Trigger input
  const triggerInput =
    ctx.message?.text ??
    (ctx.callbackQuery?.data
      ? `callback:${ctx.callbackQuery.data}`
      : undefined);

  // User context
  const userLanguage =
    context?.userLanguage ?? ctx.from?.language_code ?? undefined;
  const userTier = context?.userTier ?? undefined;

  // Stack trace
  const errorStack = cause instanceof Error ? cause.stack : String(cause);

  // KV conversation snapshot (the grammy session middleware was removed;
  // conversation state is the live KV state for this user)
  let kvSession: string | undefined;
  try {
    const conversationRaw = await env.KV.get(`conversation:${userId}`);
    if (conversationRaw) {
      kvSession = conversationRaw;
    }
  } catch {
    /* ignore */
  }

  // Journey
  const journey = await getJourney(env.KV, userId);
  const journeyText = formatJourneyForReport(journey);

  // Build report text for admin / message field
  const isUserSubmitted =
    cause instanceof Error &&
    (cause as Error & { code?: string }).code === "USER_SUBMITTED_REPORT";
  const reportLines = [
    t(isUserSubmitted ? "errorFeedbackTitle" : "errorReportTitle", "en"),
    "",
    `🤖 *Bot:* \`${botVersion}\``,
    `🔗 *API:* \`${apiVersion}\``,
    `🎯 *Source:* ${source}`,
    `⚡ *Severity:* ${severity}`,
    "",
    t("errorReportUser", "en", { userId }),
    t("errorReportTraceId", "en", { traceId }),
    t("errorReportTime", "en", { time: new Date().toISOString() }),
  ];
  if (userLanguage) reportLines.push(`🌐 *Language:* ${userLanguage}`);
  if (userTier) reportLines.push(`👑 *Tier:* ${userTier}`);
  if (triggerInput) reportLines.push(`📝 *Trigger:* \`${triggerInput}\``);
  reportLines.push(
    "",
    t("errorReportJourney", "en"),
    "```",
    journeyText || t("errorReportNoActivity", "en"),
    "```",
  );
  if (errorStack) {
    reportLines.push("", "*Stack:*", "```", errorStack.slice(0, 2000), "```");
  }

  return {
    reporterId: userId,
    traceId,
    message: reportLines.join("\n"),
    journey: journeyText,
    severity: severity === "high" ? "high" : "low",
    source,
    botVersion,
    apiVersion,
    errorStack,
    userLanguage,
    userTier,
    triggerInput,
    kvSession,
  };
}

export async function replyWithError(
  ctx: MyContext,
  env: Env,
  lang: Language = "en",
  context?: ErrorContext,
  cause?: unknown,
): Promise<void> {
  const userId = ctx.from ? String(ctx.from.id) : "unknown";
  const traceId = generateTraceId();
  const source = buildErrorSource(context);
  const severity = classifySeverity(context);

  try {
    env.ERROR_ANALYTICS?.writeDataPoint({
      blobs: [
        source,
        severity,
        context?.userTier ?? "unknown",
        context?.userLanguage ?? lang ?? ctx.from?.language_code ?? "unknown",
      ],
      doubles: [1, Date.now()],
      indexes: [userId],
    });
  } catch {
    // Analytics write failure should not block error handling
  }

  // Record error in journey
  await recordJourneyError(env.KV, userId, traceId);

  // Build enriched payload for background submission. Silent severities
  // (bot-blocked etc.) skip the expensive build entirely (health fetch +
  // KV reads whose result was discarded). The built payload is persisted
  // by traceId so the report callback can submit the ORIGINAL error
  // instead of rebuilding a synthetic one from callback context.
  const payloadPromise =
    severity === "silent"
      ? null
      : buildErrorReportPayload(
          ctx,
          env,
          traceId,
          context,
          cause ?? new Error("replyWithError called without error"),
        );

  if (payloadPromise) {
    payloadPromise
      .then((payload) =>
        env.KV.put(`errtrace:${traceId}`, JSON.stringify(payload), {
          expirationTtl: 86_400,
        }),
      )
      .catch(() => {});
  }

  // Admin alerting (skip for silent/expected errors like 403 bot blocked)
  if (payloadPromise) {
    payloadPromise.then((payload) => {
      const alertPayload = {
        traceId,
        userId,
        source,
        severity,
        message: `Error in ${source} for user ${userId} (bot:${payload.botVersion} api:${payload.apiVersion})`,
      };
      if (severity === "high") {
        sendImmediateAlert(env, alertPayload).catch(() => {});
      } else {
        queueAlert(env, alertPayload).catch(() => {});
      }
    });
  }

  // Build contextual message. The raw internal action name is kept out
  // of the user-visible text (it is still in the stored report payload).
  const parts: string[] = [t("genericError", lang)];
  if (context?.command) {
    parts.push(t("errorCommandContext", lang, { command: context.command }));
  }
  parts.push(t("errorTraceId", lang, { traceId }));
  parts.push(t("errorReportPrompt", lang));

  const keyboard = new InlineKeyboard()
    .text(t("errorReportButton", lang), `report_error:${traceId}`)
    .row()
    .text(t("errorMainMenuButton", lang), "menu:main");

  try {
    await ctx.reply(parts.join("\n"), {
      parse_mode: "Markdown",
      reply_markup: keyboard,
    });
  } catch (err) {
    // Never throw from error reporting: callers assume this resolves
    // (a throw strands callback spinners and masks the original error).
    if (isBotBlockedError(err)) {
      log.info("replyWithError", "User blocked bot, skipping error reply", {
        userId,
      });
      return;
    }
    log.error("replyWithError", "Failed to send error reply", { userId }, err);
  }
}

export async function handleErrorReportCallback(
  ctx: MyContext,
  env: Env,
  traceId: string,
  lang: Language = "en",
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);

  try {
    // Prefer the payload persisted at error time (original cause/stack);
    // rebuild from callback context only when it has expired/evicted.
    let payload: ErrorReportPayload | null = null;
    try {
      const raw = await env.KV.get(`errtrace:${traceId}`);
      if (raw) payload = JSON.parse(raw) as ErrorReportPayload;
    } catch {
      payload = null;
    }
    if (!payload) {
      payload = await buildErrorReportPayload(
        ctx,
        env,
        traceId,
        { action: "error_report_callback" },
        Object.assign(new Error("User-submitted error report"), {
          code: "USER_SUBMITTED_REPORT",
        }),
      );
    }

    const headers = new Headers({ "Content-Type": "application/json" });
    if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);

    // Persist to database via API
    const apiResponse = await env.API_SERVICE.fetch(
      new Request("http://api/error-reports", {
        method: "POST",
        body: JSON.stringify(payload),
        headers,
      }),
    );

    if (!apiResponse.ok) {
      log.error("handleErrorReport", "API failed to store report", {
        userId,
        status: apiResponse.status,
      });
      await ctx
        .answerCallbackQuery(t("errorReportFailed", lang))
        .catch(() => {});
      await ctx.reply(t("errorReportFailed", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      return;
    }

    // Send to bot owner / admin channel if configured
    const adminChatId = env.ADMIN_CHAT_ID;
    if (adminChatId) {
      await ctx.api.sendMessage(adminChatId, payload.message).catch(() => {});
    }

    // Also log it server-side
    log.error("errorReport", `User ${userId} reported error ${traceId}`, {
      userId,
      traceId,
      botVersion: payload.botVersion,
      apiVersion: payload.apiVersion,
    });

    // One-shot: drop the stored payload and defang the Report button on
    // the original error message so re-taps cannot duplicate the report.
    await env.KV.delete(`errtrace:${traceId}`).catch(() => {});
    await ctx
      .editMessageReplyMarkup?.({
        reply_markup: new InlineKeyboard(),
      })
      .catch(() => {});

    await ctx
      .answerCallbackQuery(t("errorReportThankYou", lang))
      .catch(() => {});
    await ctx.reply(t("errorReportSent", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  } catch (error) {
    log.error("handleErrorReport", "Failed to send report", { userId }, error);
    await ctx.answerCallbackQuery(t("errorReportFailed", lang)).catch(() => {});
  }
}

export async function recordCommandJourney(
  ctx: MyContext,
  env: Env,
  command: string,
  detail?: string,
): Promise<void> {
  if (!ctx.from) return;
  await recordJourneyEvent(env.KV, String(ctx.from.id), {
    action: `cmd/${command}`,
    detail,
  });
}

export async function recordActionJourney(
  ctx: MyContext,
  env: Env,
  action: string,
  targetId?: string,
): Promise<void> {
  if (!ctx.from) return;
  await recordJourneyEvent(env.KV, String(ctx.from.id), {
    action,
    targetId,
  });
}
