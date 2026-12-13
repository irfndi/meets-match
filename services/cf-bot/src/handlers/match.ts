import { InlineKeyboard, Keyboard } from "grammy";
import type { MyContext } from "../types.js";
import type { Env } from "../index.js";
import type { Preferences, User, MatchCandidate } from "@meetsmatch/cf-shared";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import { haversineDistanceKm } from "@meetsmatch/cf-shared/geo";
import { DM_BYPASS_DAILY_LIMIT } from "@meetsmatch/cf-shared/preferences";
import {
  isBooleanValue,
  isNumberValue,
  isRecordValue,
  isStringArrayValue,
  isStringValue,
  type GuardInput,
} from "@meetsmatch/cf-shared/guards";

const log = createLogger("cf-bot");
import {
  ensureUserExists,
  getProfileCompleteness,
  getMissingFieldsDisplay,
  isPhoneVerified,
  isBirthdayToday,
  getDefaultPreferences,
} from "../lib/user-utils.js";
import {
  addNotification,
  removeNotificationsFrom,
} from "../lib/notifications.js";
import {
  replyWithPhotoCached,
  replyWithVideoCached,
} from "../lib/telegram-media.js";
import { GIFTS, DM_CREDIT_STARS } from "../lib/payments.js";
import { track, userDims } from "../lib/analytics.js";
import { replyWithError, recordActionJourney } from "../lib/error-feedback.js";
import {
  getConversationState,
  setConversationState,
  clearConversationState,
  hasSkippedPhone,
} from "../lib/conversations.js";

interface NotificationPayload {
  fromDisplayName?: string;
  fromMediaUrl?: string;
  otherDisplayName?: string;
  otherUsername?: string;
  otherMediaUrl?: string;
  mediaUrl?: string;
  messageText?: string;
  giftEmoji?: string;
  giftName?: string;
  tier?: string;
}

interface LangUser {
  language?: string;
}

async function enqueueNotification(
  env: Env,
  userId: string,
  type: string,
  payload: NotificationPayload,
): Promise<void> {
  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);
    await env.API_SERVICE.fetch(
      new Request("http://api/notifications", {
        method: "POST",
        headers,
        body: JSON.stringify({
          userId,
          type,
          payload,
        }),
      }),
    );
  } catch (error) {
    console.error("Failed to enqueue notification:", error);
  }
}

async function getInteractionStatus(
  env: Env,
  userId: string,
): Promise<{
  likesRemaining: number;
  dislikesRemaining: number;
  tier: string;
} | null> {
  try {
    const res = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}/interaction-status`, {
        method: "GET",
        headers: env.API_SECRET
          ? { "x-api-secret": env.API_SECRET }
          : undefined,
      }),
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      likesRemaining: number;
      dislikesRemaining: number;
      tier: string;
    };
    return data;
  } catch (error) {
    console.error("Failed to get interaction status:", error);
    return null;
  }
}
import { promptPhoneVerification } from "../lib/conversations.js";
import { ApiServiceClient } from "../services/api-client.js";
import { getMainMenuKeyboard } from "../lib/main-menu.js";
import { t, type Language, mdv2, escapeMd } from "../lib/i18n.js";

function getLang(user: LangUser): Language {
  return (user.language as Language) ?? "en";
}

const USER_LANG_TTL_MS = 5 * 60 * 1000;
const USER_LANG_CACHE_MAX = 10000;

// Per-isolate cache keyed by API_SERVICE binding identity so fresh mock
// bindings in tests never read stale entries from another binding.
const userLangCache = new WeakMap<
  Fetcher,
  Map<string, { lang: Language; expiresAt: number }>
>();

function getUserLangCacheMap(
  env: Env,
): Map<string, { lang: Language; expiresAt: number }> | null {
  const binding = env.API_SERVICE;
  if (!binding) return null;
  let perBinding = userLangCache.get(binding);
  if (!perBinding) {
    perBinding = new Map();
    userLangCache.set(binding, perBinding);
  }
  return perBinding;
}

export function invalidateUserLang(env: Env, userId: string): void {
  const binding = env.API_SERVICE;
  if (!binding) return;
  userLangCache.get(binding)?.delete(userId);
}

export async function fetchUserLang(
  env: Env,
  userId: string,
): Promise<Language> {
  if (!userId) return "en";
  const cache = getUserLangCacheMap(env);
  const cached = cache?.get(userId);
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.lang;
    cache?.delete(userId);
  }
  try {
    const res = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}?fields=language`, {
        method: "GET",
        headers: env.API_SECRET
          ? { "x-api-secret": env.API_SECRET }
          : undefined,
      }),
    );
    // Failures are not cached: a transient error must not pin "en" for 5min.
    if (!res.ok) return "en";
    const data = (await res.json()) as { user?: User };
    const lang = getLang(data.user ?? {});
    if (cache) {
      if (cache.size >= USER_LANG_CACHE_MAX) cache.clear();
      cache.set(userId, { lang, expiresAt: Date.now() + USER_LANG_TTL_MS });
    }
    return lang;
  } catch (error) {
    log.error(
      "fetchUserLang",
      "Failed to fetch user language",
      { userId },
      error,
    );
    return "en";
  }
}

async function safeAnswerCallbackQuery(
  ctx: MyContext,
  text?: string,
): Promise<void> {
  if (!ctx.callbackQuery) return;
  try {
    await ctx.answerCallbackQuery(text);
  } catch {}
}

async function ensureDefaultPreferences(
  env: Env,
  userId: string,
): Promise<void> {
  // Always fetch fresh preferences from the API to avoid overwriting
  // custom preferences with stale data from a previous fetch
  let freshPrefs: Preferences = {};
  let user: User | undefined;
  try {
    const res = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}`, {
        method: "GET",
        headers: env.API_SECRET
          ? { "x-api-secret": env.API_SECRET }
          : undefined,
      }),
    );
    if (res.ok) {
      const data = (await res.json()) as { user?: User };
      user = data.user;
      freshPrefs = data.user?.preferences ?? {};
    }
  } catch {
    // transient failure — treated as no prefs; the PUT below will then
    // only run if defaults are calculable and fail-fast if the API stays up
  }

  const hasPrefs =
    freshPrefs.minAge !== undefined ||
    freshPrefs.maxAge !== undefined ||
    freshPrefs.maxDistance !== undefined ||
    freshPrefs.genderPreference !== undefined;
  if (hasPrefs) return;
  if (!user) return;

  const defaults = getDefaultPreferences({
    age: user.age,
    birthDate: user.birthDate,
    gender: user.gender,
  });
  if (Object.keys(defaults).length === 0) return;

  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);
    const res = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}`, {
        method: "PUT",
        body: JSON.stringify({
          user: { preferences: defaults },
        }),
        headers,
      }),
    );
    if (!res.ok) {
      log.error("ensureDefaultPreferences", "API returned non-ok", {
        userId,
        status: res.status,
      });
    }
  } catch (error) {
    log.error(
      "ensureDefaultPreferences",
      "Failed to set default preferences",
      { userId },
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

async function fetchPotentialMatches(
  env: Env,
  userId: string,
  limit = 5,
): Promise<{ matches: Array<MatchCandidate>; relaxed: boolean }> {
  try {
    const res = await env.API_SERVICE.fetch(
      new Request(
        `http://api/users/${userId}/potential-matches?limit=${limit}`,
        {
          method: "GET",
          headers: env.API_SECRET
            ? { "x-api-secret": env.API_SECRET }
            : undefined,
        },
      ),
    );
    if (!res.ok) return { matches: [], relaxed: false };
    const data = (await res.json()) as {
      potentialMatches?: Array<MatchCandidate>;
      relaxed?: boolean;
    };
    return {
      matches: data.potentialMatches ?? [],
      relaxed: data.relaxed ?? false,
    };
  } catch (error) {
    log.error(
      "fetchPotentialMatches",
      "Failed to fetch potential matches",
      { userId },
      error,
    );
    return { matches: [], relaxed: false };
  }
}

const MATCH_QUEUE_TTL = 600; // 10 minutes
const LAST_ACTION_TTL = 3600; // 1 hour
const ACTION_LOCK_TTL = 60; // 60 seconds — prevent double-processing (KV min TTL)

interface MatchQueue {
  matches: readonly MatchCandidate[];
  index: number;
  tier: string;
  relaxed: boolean;
  myLocation?: { latitude: number; longitude: number };
  referralCode?: string;
}

interface LastAction {
  matchId: string;
  targetUserId: string;
  action: string;
  timestamp: string;
}

// Hand-rolled parsers mirroring the former Schema definitions
// (whole-value failure on any malformed field; excess keys ignored).
// MatchCandidate's schema-derived type is readonly, so parsing builds a
// mutable mirror and returns it (mutable → readonly is assignable).
interface MutableMatchCandidate {
  id: string;
  username?: string;
  displayName?: string;
  bio?: string;
  age?: number;
  birthDate?: string;
  gender?: "male" | "female" | "other" | "prefer_not_to_say";
  interests?: string[];
  mediaUrls?: Array<{ url: string; type: "image" | "video" }>;
  location?: {
    latitude?: number;
    longitude?: number;
    city?: string;
    country?: string;
  };
  phoneVerified?: boolean;
}

function parseMatchCandidate(value: GuardInput): MatchCandidate | undefined {
  if (!isRecordValue(value)) return undefined;
  if (!isStringValue(value.id)) return undefined;
  const candidate: MutableMatchCandidate = { id: value.id };
  if (value.username !== undefined) {
    if (!isStringValue(value.username)) return undefined;
    candidate.username = value.username;
  }
  if (value.displayName !== undefined) {
    if (!isStringValue(value.displayName)) return undefined;
    candidate.displayName = value.displayName;
  }
  if (value.bio !== undefined) {
    if (!isStringValue(value.bio)) return undefined;
    candidate.bio = value.bio;
  }
  if (value.age !== undefined) {
    if (!isNumberValue(value.age)) return undefined;
    candidate.age = value.age;
  }
  if (value.birthDate !== undefined) {
    if (!isStringValue(value.birthDate)) return undefined;
    candidate.birthDate = value.birthDate;
  }
  if (value.gender !== undefined) {
    if (
      value.gender !== "male" &&
      value.gender !== "female" &&
      value.gender !== "other" &&
      value.gender !== "prefer_not_to_say"
    ) {
      return undefined;
    }
    candidate.gender = value.gender;
  }
  if (value.interests !== undefined) {
    if (!isStringArrayValue(value.interests)) return undefined;
    candidate.interests = value.interests;
  }
  if (value.mediaUrls !== undefined) {
    if (!Array.isArray(value.mediaUrls)) return undefined;
    const mediaUrls: Array<{ url: string; type: "image" | "video" }> = [];
    for (const item of value.mediaUrls) {
      if (!isRecordValue(item) || !isStringValue(item.url)) return undefined;
      if (item.type !== "image" && item.type !== "video") return undefined;
      mediaUrls.push({ url: item.url, type: item.type });
    }
    candidate.mediaUrls = mediaUrls;
  }
  if (value.location !== undefined) {
    if (!isRecordValue(value.location)) return undefined;
    const location: NonNullable<MutableMatchCandidate["location"]> = {};
    if (value.location.latitude !== undefined) {
      if (!isNumberValue(value.location.latitude)) return undefined;
      location.latitude = value.location.latitude;
    }
    if (value.location.longitude !== undefined) {
      if (!isNumberValue(value.location.longitude)) return undefined;
      location.longitude = value.location.longitude;
    }
    if (value.location.city !== undefined) {
      if (!isStringValue(value.location.city)) return undefined;
      location.city = value.location.city;
    }
    if (value.location.country !== undefined) {
      if (!isStringValue(value.location.country)) return undefined;
      location.country = value.location.country;
    }
    candidate.location = location;
  }
  if (value.phoneVerified !== undefined) {
    if (!isBooleanValue(value.phoneVerified)) return undefined;
    candidate.phoneVerified = value.phoneVerified;
  }
  return candidate;
}

function parseMatchQueue(value: GuardInput): MatchQueue | undefined {
  if (!isRecordValue(value)) return undefined;
  if (!Array.isArray(value.matches)) return undefined;
  const matches: MatchCandidate[] = [];
  for (const item of value.matches) {
    const candidate = parseMatchCandidate(item);
    if (candidate === undefined) return undefined;
    matches.push(candidate);
  }
  if (!isNumberValue(value.index) || !isStringValue(value.tier)) {
    return undefined;
  }
  const queue: MatchQueue = {
    matches,
    index: value.index,
    tier: value.tier,
    relaxed: false,
  };
  if (value.relaxed !== undefined) {
    if (!isBooleanValue(value.relaxed)) return undefined;
    queue.relaxed = value.relaxed;
  }
  if (value.myLocation !== undefined) {
    if (!isRecordValue(value.myLocation)) return undefined;
    if (
      !isNumberValue(value.myLocation.latitude) ||
      !isNumberValue(value.myLocation.longitude)
    ) {
      return undefined;
    }
    queue.myLocation = {
      latitude: value.myLocation.latitude,
      longitude: value.myLocation.longitude,
    };
  }
  if (value.referralCode !== undefined) {
    if (!isStringValue(value.referralCode)) return undefined;
    queue.referralCode = value.referralCode;
  }
  return queue;
}

function parseLastAction(value: GuardInput): LastAction | undefined {
  if (!isRecordValue(value)) return undefined;
  if (
    !isStringValue(value.matchId) ||
    !isStringValue(value.targetUserId) ||
    !isStringValue(value.action) ||
    !isStringValue(value.timestamp)
  ) {
    return undefined;
  }
  return {
    matchId: value.matchId,
    targetUserId: value.targetUserId,
    action: value.action,
    timestamp: value.timestamp,
  };
}

async function getMatchQueue(
  kv: KVNamespace,
  userId: string,
): Promise<MatchQueue | null> {
  const value = await kv.get(`match_queue:${userId}`);
  if (!value) return null;
  try {
    return parseMatchQueue(JSON.parse(value)) ?? null;
  } catch {
    return null;
  }
}

async function setMatchQueue(
  kv: KVNamespace,
  userId: string,
  queue: MatchQueue,
): Promise<void> {
  await kv.put(`match_queue:${userId}`, JSON.stringify(queue), {
    expirationTtl: MATCH_QUEUE_TTL,
  });
}

async function clearMatchQueue(kv: KVNamespace, userId: string): Promise<void> {
  await kv.delete(`match_queue:${userId}`);
}

async function getLastAction(
  kv: KVNamespace,
  userId: string,
): Promise<LastAction | null> {
  const value = await kv.get(`last_action:${userId}`);
  if (!value) return null;
  try {
    return parseLastAction(JSON.parse(value)) ?? null;
  } catch {
    return null;
  }
}

async function setLastAction(
  kv: KVNamespace,
  userId: string,
  action: LastAction,
): Promise<void> {
  await kv.put(`last_action:${userId}`, JSON.stringify(action), {
    expirationTtl: LAST_ACTION_TTL,
  });
}

async function clearLastAction(kv: KVNamespace, userId: string): Promise<void> {
  await kv.delete(`last_action:${userId}`);
}

export async function acquireActionLock(
  kv: KVNamespace,
  userId: string,
): Promise<boolean> {
  // NOTE: KV does not support atomic compare-and-swap. This check-then-set
  // pattern has a TOCTOU race window. Concurrent requests may both read null
  // and both acquire the lock. Mitigated by short TTL and idempotency keys
  // in downstream API calls. For true serialization, use Durable Objects.
  const key = `action_lock:${userId}`;
  const existing = await kv.get(key);
  if (existing) return false;
  await kv.put(key, "1", { expirationTtl: ACTION_LOCK_TTL });
  return true;
}

export async function releaseActionLock(
  kv: KVNamespace,
  userId: string,
): Promise<void> {
  await kv.delete(`action_lock:${userId}`);
}

// --- Premium+ DM Bypass tracking ---

export function buildMatchCardKeyboard(
  targetUserId: string,
  tier: string,
  lang: Language,
) {
  const isPremium = tier === "premium" || tier === "premium_plus";
  const keyboard = new InlineKeyboard();
  if (isPremium) {
    keyboard.text("↩️", `match:undo:${targetUserId}`);
  }
  keyboard.text("👎", `match:dislike:${targetUserId}`);
  keyboard.text("❤️", `match:like:${targetUserId}`);
  keyboard.row();
  keyboard.text("💌", `match:like-message:${targetUserId}`);
  keyboard.text(t("matchSendDM", lang), `dm:send:${targetUserId}`);
  keyboard.row();
  keyboard.text(
    t("matchGiftPremium", lang),
    `gift_premium:show:${targetUserId}`,
  );
  keyboard.row();
  keyboard.text(t("matchBlock", lang), `match:block:${targetUserId}`);
  return keyboard;
}

export function getMatchActionKeyboard(tier: string, lang: Language): Keyboard {
  const isPremium = tier === "premium" || tier === "premium_plus";
  const keyboard = new Keyboard();

  if (isPremium) {
    keyboard.text("↩️").text("👎").text("⏩");
    keyboard.row();
    keyboard.text("⚠️").text("💌").text("❤️");
    keyboard.row();
  } else {
    keyboard.text("👎").text("⚠️").text("❤️");
    keyboard.row();
    keyboard.text("💌");
    keyboard.row();
  }

  keyboard.text(t("matchMainMenu", lang));
  if (isPremium) {
    keyboard.text(t("matchSendGift", lang));
  }

  return keyboard.resized();
}

function getGenderPronoun(gender: string | undefined, lang: Language): string {
  switch (gender) {
    case "male":
      return t("genderPronounHim", lang);
    case "female":
      return t("genderPronounHer", lang);
    default:
      return t("genderPronounThem", lang);
  }
}

function formatDistance(km: number): string {
  if (km < 0.1) return "<100m";
  if (km < 0.5) return `${Math.round(km * 1000)}m`;
  if (km < 1) return "<1km";
  if (km < 10) return `${Math.round(km * 10) / 10}km`;
  return `${Math.round(km)}km+`;
}

function buildMatchCard(
  otherUser: MatchCandidate,
  lang: Language,
  myLocation?: { latitude: number; longitude: number },
): string {
  const name = otherUser.displayName ?? "Someone";
  const age = otherUser.age ?? "?";
  const genderRaw = otherUser.gender?.toLowerCase();
  const gender =
    genderRaw === "male"
      ? t("matchCardMale", lang)
      : genderRaw === "female"
        ? t("matchCardFemale", lang)
        : t("matchCardOther", lang);
  const birthdayBadge = isBirthdayToday(otherUser.birthDate) ? " 🎂" : "";
  const verifiedBadge = otherUser.phoneVerified ? " ✅" : "";

  const loc = otherUser.location;
  const city = loc?.city;
  const country = loc?.country;
  const lat = loc?.latitude;
  const lon = loc?.longitude;

  // Distance
  let distanceText = "";
  if (myLocation && lat != null && lon != null) {
    const distKm = haversineDistanceKm(
      myLocation.latitude,
      myLocation.longitude,
      lat,
      lon,
    );
    distanceText = formatDistance(distKm);
  }

  // Location line: "📍 5.2km · Jakarta, Indonesia"
  let locationLine = "";
  if (city && country) {
    locationLine = mdv2`📍 ${distanceText ? distanceText + " · " : ""}${city}, ${country}`;
  } else if (distanceText) {
    locationLine = mdv2`📍 ${distanceText}`;
  } else if (lat != null) {
    locationLine = "📍 Nearby";
  }

  let bio = "";
  if (otherUser.bio) {
    const bioText = String(otherUser.bio);
    const maxBioLen = 180;
    if (bioText.length > maxBioLen) {
      const visiblePart = bioText.slice(0, maxBioLen);
      const spoilerPart = bioText.slice(maxBioLen);
      bio = mdv2`\n📝 ${visiblePart}||${spoilerPart}||`;
    } else {
      bio = mdv2`\n📝 ${bioText}`;
    }
  }
  const interestsText = otherUser.interests
    ? Array.isArray(otherUser.interests)
      ? otherUser.interests.join(", ")
      : String(otherUser.interests)
    : "";
  const interests = interestsText ? mdv2`\n🌟 ${interestsText}` : "";

  // Format: "👤 Name, F20 🎂"
  const parts = [
    mdv2`👤 ${name}, ${gender}${age}${verifiedBadge}${birthdayBadge}`,
  ];
  if (locationLine) parts.push(locationLine);
  if (bio) parts.push(bio);
  if (interests) parts.push(interests);
  return parts.join("\n");
}

function buildChatLink(otherUser: MatchCandidate): string {
  const username = otherUser.username;
  const displayName = otherUser.displayName ?? "Someone";
  if (username) {
    return `👉 [Start chatting with ${escapeMd(displayName)}](https://t.me/${username})`;
  }
  return `💬 ${escapeMd(displayName)} hasn't set a username yet. You can share your username with them!`;
}

async function sendMatchCard(
  ctx: MyContext,
  env: Env,
  match: MatchCandidate,
  lang: Language,
  tier: string,
  myLocation?: { latitude: number; longitude: number },
): Promise<void> {
  const text = buildMatchCard(match, lang, myLocation);
  const mediaUrls = match.mediaUrls ?? [];
  // Preserve media order: show the first uploaded item (image or video)
  const firstRenderable = mediaUrls.find(
    (m) => m.type === "image" || m.type === "video",
  );
  const inlineKeyboard = buildMatchCardKeyboard(String(match.id), tier, lang);

  try {
    if (firstRenderable?.type === "image") {
      await replyWithPhotoCached(ctx, env.KV, firstRenderable.url, {
        caption: text,
        parse_mode: "MarkdownV2",
        reply_markup: inlineKeyboard,
      });
      return;
    }
    if (firstRenderable?.type === "video") {
      await replyWithVideoCached(ctx, env.KV, firstRenderable.url, {
        caption: text,
        parse_mode: "MarkdownV2",
        reply_markup: inlineKeyboard,
      });
      return;
    }
    await ctx.reply(text, {
      parse_mode: "MarkdownV2",
      reply_markup: inlineKeyboard,
    });
  } catch (err) {
    log.error(
      "sendMatchCard",
      "Failed to send match card, trying text fallback",
      { userId: String(ctx.from?.id ?? "unknown") },
      err instanceof Error ? err : new Error(String(err)),
    );
    try {
      await ctx.reply(text, {
        parse_mode: "MarkdownV2",
        reply_markup: inlineKeyboard,
      });
    } catch (err2) {
      log.error(
        "sendMatchCard",
        "Text fallback also failed",
        { userId: String(ctx.from?.id ?? "unknown") },
        err2 instanceof Error ? err2 : new Error(String(err2)),
      );
      await ctx.reply(t("matchFailedToShow", lang));
    }
  }
}

export async function showNextMatch(
  ctx: MyContext,
  env: Env,
  userId: string,
  lang: Language,
): Promise<void> {
  try {
    const queue = await getMatchQueue(env.KV, userId);
    if (!queue || queue.index >= queue.matches.length) {
      await ctx.reply(t("matchNoMatches", lang), {
        parse_mode: "Markdown",
        reply_markup: getMainMenuKeyboard(),
      });
      await clearMatchQueue(env.KV, userId);
      return;
    }

    const match = queue.matches[queue.index];

    // Defensive: skip own profile if it somehow ended up in the queue
    if (String(match.id) === userId) {
      queue.index++;
      await setMatchQueue(env.KV, userId, queue);
      await showNextMatch(ctx, env, userId, lang);
      return;
    }

    await sendMatchCard(ctx, env, match, lang, queue.tier, queue.myLocation);
  } catch {
    await replyWithError(ctx, env, lang, { action: "show_next_match" });
  }
}

export const matchCommand = async (ctx: MyContext, env: Env): Promise<void> => {
  if (!ctx.from) {
    await ctx.reply(t("matchCouldNotIdentify", "en"));
    return;
  }

  const userId = String(ctx.from.id);
  let lang: Language = "en";

  // Command lock: prevent duplicate /match processing from webhook retries
  const lockKey = `match_command_lock:${userId}`;
  const existing = await env.KV.get(lockKey);
  if (existing) {
    // Already processing — silently ignore duplicate invocation
    return;
  }
  await env.KV.put(lockKey, "1", { expirationTtl: 60 });

  try {
    const result = await ensureUserExists(ctx, env);
    if (!result) {
      await ctx.reply(t("genericError"));
      return;
    }

    const { user } = result;
    lang = getLang(user);
    const { complete, missing } = getProfileCompleteness(user);

    if (!complete) {
      await ctx.reply(
        t("matchProfileIncomplete", lang, {
          missing: getMissingFieldsDisplay(missing),
        }),
      );
      return;
    }

    if (!isPhoneVerified(user) && !(await hasSkippedPhone(env.KV, userId))) {
      await promptPhoneVerification(ctx, env, lang);
      return;
    }

    const tier = (user.subscriptionTier as string) ?? "free";

    // Set default preferences if none exist
    await ensureDefaultPreferences(env, userId);

    // Clear any existing queue to start fresh
    await clearMatchQueue(env.KV, userId);
    await clearLastAction(env.KV, userId);

    await ctx.reply(t("matchFinding", lang), {
      parse_mode: "Markdown",
      reply_markup: getMatchActionKeyboard(tier, lang),
    });

    let { matches: users, relaxed } = await fetchPotentialMatches(
      env,
      userId,
      5,
    );
    // Defensive: filter out own profile if API somehow returns it
    users = users.filter((u) => String(u.id) !== userId);
    if (users.length === 0) {
      track(env, "queue_empty", userId, {
        ...userDims(user),
        extra: relaxed ? "relaxed" : "strict",
      });
      const noMatchKeyboard = new InlineKeyboard()
        .text("🎁 Invite Friends", "referral:show")
        .row()
        .text("⚙️ Update Settings", "settings:show");
      await ctx.reply(
        mdv2`🔍 *No potential matches found right now*\n\nYour community is still growing\\. Invite friends to discover more people and earn bonus likes\\!\n\nOr broaden your search in *⚙️ Settings*`,
        { parse_mode: "MarkdownV2", reply_markup: noMatchKeyboard },
      );
      return;
    }

    // Extract current user's location for distance display on cards
    const userLocation = user.location;
    const userLat = userLocation?.latitude;
    const userLon = userLocation?.longitude;
    const myLocation =
      userLat != null && userLon != null
        ? { latitude: Number(userLat), longitude: Number(userLon) }
        : undefined;

    track(env, "queue_shown", userId, {
      ...userDims(user),
      extra: relaxed ? "relaxed" : "strict",
      value: users.length,
    });

    // Store queue and show first match only. Lazily mint the referral
    // code for legacy users who predated code-at-creation (the prompt
    // previously rendered a literal "N/A" for them).
    let referralCode = user.referralCode as string | undefined;
    if (!referralCode) {
      try {
        referralCode = (
          await new ApiServiceClient(
            env.API_SERVICE,
            env.API_SECRET,
          ).getReferralCode(userId)
        ).code;
      } catch {
        referralCode = undefined;
      }
    }
    await setMatchQueue(env.KV, userId, {
      matches: users,
      index: 0,
      tier,
      relaxed,
      myLocation,
      referralCode,
    });
    await showNextMatch(ctx, env, userId, lang);
  } catch (error) {
    log.error(
      "matchCommand",
      "Unhandled error in match command",
      { userId },
      error instanceof Error ? error : new Error(String(error)),
    );
    await replyWithError(ctx, env, lang, { command: "match" });
  } finally {
    // Release command lock immediately after processing
    await env.KV.delete(lockKey);
  }
};

async function handleMatchAction(
  ctx: MyContext,
  env: Env,
  action: string,
  targetUserId: string,
) {
  if (!ctx.from) {
    await safeAnswerCallbackQuery(ctx, t("matchCouldNotIdentify", "en"));
    return;
  }
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);
  if (targetUserId === userId) {
    await ctx.reply(t("matchOwnProfile", lang));
    await safeAnswerCallbackQuery(ctx);
    return;
  }

  // Acquire action lock to prevent double-processing from rapid taps
  const locked = await acquireActionLock(env.KV, userId);
  if (!locked) {
    await safeAnswerCallbackQuery(ctx, t("matchProcessing", lang));
    return;
  }

  const myName = ctx.from.first_name ?? "Someone";

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);

    // Fetch current user profile for media URL to include in notifications
    let myMediaUrl: string | undefined;
    try {
      const myProfile = await client.getUser({ userId });
      const myMediaUrls = myProfile.user?.mediaUrls ?? [];
      myMediaUrl = myMediaUrls.find((m) => m.type === "image")?.url;
    } catch {
      // ignore — notification will be text-only
    }

    // Check interaction limits for free tier
    const status = await getInteractionStatus(env, userId);
    const tier = status?.tier ?? "free";

    // Fail closed when status is unavailable: limits are enforced here
    // and server-side; proceeding blind would bypass the daily caps
    // (server enforcement is the backstop, this avoids wasted calls).
    if (!status) {
      await ctx.reply(t("matchError", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      return;
    }

    if (action === "skip" && tier === "free") {
      const keyboard = new InlineKeyboard()
        .text("👑 Get Premium", "premium:show")
        .row()
        .text("🎁 Share for Bonus", "referral:show");
      await ctx.reply(t("matchSkipGated", lang), {
        parse_mode: "Markdown",
        reply_markup: keyboard,
      });
      return;
    }

    if ((action === "like" || action === "dislike") && tier === "free") {
      if (action === "like" && (status.likesRemaining ?? 0) <= 0) {
        const keyboard = new InlineKeyboard()
          .text("👑 Get Premium", "premium:show")
          .row()
          .text("🎁 Share for Bonus", "referral:show");
        await ctx.reply(t("matchLikeLimitReached", lang), {
          parse_mode: "Markdown",
          reply_markup: keyboard,
        });
        return;
      }
      if (action === "dislike" && (status.dislikesRemaining ?? 0) <= 0) {
        const keyboard = new InlineKeyboard()
          .text("👑 Get Premium", "premium:show")
          .row()
          .text("🎁 Share for Bonus", "referral:show");
        await ctx.reply(t("matchDislikeLimitReached", lang), {
          parse_mode: "Markdown",
          reply_markup: keyboard,
        });
        return;
      }
    }

    // Create match (normalized in API layer)
    const createRes = await client.createMatch({
      user1Id: userId,
      user2Id: targetUserId,
    });
    const matchId = createRes.id;

    if (action === "like") {
      const likeRes = await client.likeMatch({ matchId, userId });
      await client.recordLike(userId);

      if (likeRes.isMutual) {
        track(env, "mutual", userId, { tier, extra: targetUserId });
        const otherUserRes = await client.getUser({ userId: targetUserId });
        const otherUser = otherUserRes.user;
        const name = otherUser.displayName ?? "Someone";
        const pronoun = getGenderPronoun(otherUser.gender, lang);
        const chatLink = buildChatLink(otherUser);

        await ctx.reply(t("matchItsAMatch", lang, { name }), {
          parse_mode: "Markdown",
        });

        await ctx.reply(
          `${chatLink}\n\n${t("matchSayHiTo", lang, { pronoun })}`,
          {
            parse_mode: "Markdown",
            link_preview_options: { is_disabled: false },
            reply_markup: new InlineKeyboard().text(
              t("matchInviteFriendsButton", lang),
              "referral:show",
            ),
          },
        );

        await addNotification(env, targetUserId, {
          type: "mutual_match",
          matchId,
          otherUserId: userId,
          otherDisplayName: myName,
          otherUsername: ctx.from.username ?? undefined,
          timestamp: new Date().toISOString(),
        });
        await enqueueNotification(env, targetUserId, "mutual_match", {
          otherDisplayName: myName,
          otherUsername: ctx.from.username ?? undefined,
          otherMediaUrl: myMediaUrl,
        });
      } else {
        await addNotification(env, targetUserId, {
          type: "like",
          fromUserId: userId,
          fromDisplayName: myName,
          timestamp: new Date().toISOString(),
        });
        await enqueueNotification(env, targetUserId, "like", {
          fromDisplayName: myName,
          fromMediaUrl: myMediaUrl,
        });
      }
    } else if (action === "dislike") {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);
      const dislikeRes = await env.API_SERVICE.fetch(
        new Request(`http://api/matches/${matchId}/dislike`, {
          method: "POST",
          headers,
          body: JSON.stringify({ userId }),
        }),
      );
      if (dislikeRes.ok) {
        await client.recordDislike(userId);
      }
    } else if (action === "skip") {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);
      await env.API_SERVICE.fetch(
        new Request(`http://api/matches/${matchId}/skip`, {
          method: "POST",
          headers,
          body: JSON.stringify({ userId }),
        }),
      );
    }

    // Visual feedback
    if (action === "like") {
      await recordActionJourney(ctx, env, "like", targetUserId);
      track(env, "like", userId, { tier, extra: targetUserId });
      await ctx.reply(t("matchLikeSuccess", lang), {
        reply_markup: getMatchActionKeyboard(tier, lang),
      });
    } else if (action === "dislike") {
      await recordActionJourney(ctx, env, "dislike", targetUserId);
      track(env, "dislike", userId, { tier, extra: targetUserId });
      await ctx.reply(t("matchDislikeSuccess", lang), {
        reply_markup: getMatchActionKeyboard(tier, lang),
      });
    } else if (action === "skip") {
      await recordActionJourney(ctx, env, "skip", targetUserId);
      track(env, "skip", userId, { tier, extra: targetUserId });
      await ctx.reply(t("matchSkipSuccess", lang), {
        reply_markup: getMatchActionKeyboard(tier, lang),
      });
    }

    // --- One-by-one flow: mark current match as acted and show next ---
    // Only advance when the acted target is the queue head: stale-card
    // taps and like-backs from the likes list must not skip the current
    // card or corrupt lastAction.
    const queue = await getMatchQueue(env.KV, userId);
    const isQueueHead =
      queue && String(queue.matches[queue.index]?.id) === String(targetUserId);
    if (queue && isQueueHead) {
      await setLastAction(env.KV, userId, {
        matchId,
        targetUserId,
        action,
        timestamp: new Date().toISOString(),
      });

      let showedAdOrPrompt = false;

      try {
        if (queue.index === 2) {
          const referralKeyboard = new InlineKeyboard()
            .text("🎁 Share & Earn", "referral:show")
            .row()
            .text("❌ Dismiss", "referral:dismiss");
          await ctx.reply(
            t("matchReferralPrompt", lang, {
              code: queue.referralCode ?? "N/A",
            }),
            { reply_markup: referralKeyboard },
          );
          showedAdOrPrompt = true;
        } else if (queue.tier === "free") {
          const adKey = `ad_last_shown:${userId}`;
          const adLastShown = await env.KV.get(adKey);
          const lastIndex = adLastShown ? Number(adLastShown) : -999;
          const minGap = 4;
          const maxGap = 7;
          const gap =
            minGap +
            (Array.from(userId).reduce((a, c) => a + c.charCodeAt(0), 0) %
              (maxGap - minGap + 1));

          if (queue.index - lastIndex >= gap) {
            await env.KV.put(adKey, String(queue.index), {
              expirationTtl: 600,
            });
            const adKeyboard = new InlineKeyboard()
              .text("👑 Upgrade to Premium", "premium:show")
              .row()
              .text(t("premiumAdDismiss", lang), "premium_ad:dismiss");
            await ctx.reply(t("premiumAdPrompt", lang), {
              parse_mode: "Markdown",
              reply_markup: adKeyboard,
            });
            showedAdOrPrompt = true;
          }
        }
      } catch {
        // Best-effort promo display; failures should not block the flow
      }

      try {
        await ctx.editMessageReplyMarkup({
          reply_markup: new InlineKeyboard(),
        });
      } catch {
        // Message might be too old or not editable; ignore
      }

      if (showedAdOrPrompt) {
        // Don't advance queue yet — the dismiss callback will do it
        await env.KV.put(`ad_pending:${userId}`, "1", {
          expirationTtl: 300,
        });
      } else {
        await env.KV.delete(`ad_pending:${userId}`);
        if (queue.index === 0 && queue.relaxed) {
          const adjustKeyboard = new InlineKeyboard()
            .text(t("matchUpdateSettingsButton", lang), "settings:show")
            .row()
            .text(t("matchDismissButton", lang), "relaxed:dismiss");
          await ctx.reply(
            mdv2`🔍 *${t("matchRelaxedSearchTitle", lang)}*\n\n${t("matchRelaxedSearchBody", lang)}`,
            { parse_mode: "MarkdownV2", reply_markup: adjustKeyboard },
          );
        }
        queue.index++;
        await setMatchQueue(env.KV, userId, queue);
        await showNextMatch(ctx, env, userId, lang);
      }
    }
  } catch (error) {
    console.error("Match action error:", error);
    await replyWithError(ctx, env, lang, {
      action: "match_action",
      targetUserId,
    });
  } finally {
    await releaseActionLock(env.KV, userId);
    await safeAnswerCallbackQuery(ctx);
  }
}

async function handleSendDM(ctx: MyContext, env: Env, targetUserId: string) {
  if (!ctx.from) {
    await ctx.answerCallbackQuery("Could not identify you.").catch(() => {});
    return;
  }
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
    const dmStatus = await client.getDMStatus(userId);

    // Premium+ DM bypass (100/day) is enforced server-side in D1;
    // dmStatus already encodes bypass/credit availability.
    let bypassRemaining: number | undefined = dmStatus.dmBypassRemaining;

    const canSend = dmStatus.canSendDM;

    if (!canSend) {
      try {
        const bot = ctx.api;
        const invoiceLink = await bot.createInvoiceLink(
          "1 Direct Message",
          "Send a DM to any user without matching",
          `dm_credit_${userId}_1_${targetUserId}`,
          "",
          "XTR",
          [{ label: "1 DM", amount: DM_CREDIT_STARS }],
        );
        const keyboard = new InlineKeyboard()
          .url(t("payWithStarsButton", lang, { stars: "50" }), invoiceLink)
          .row()
          .text(t("dmGetPremiumButton", lang), "premium:show")
          .row()
          .text(t("genericCancel", lang), "dm:cancel");
        await ctx.reply(
          t("dmGated", lang) + "\n\n" + t("matchTapToPay", lang),
          { parse_mode: "Markdown", reply_markup: keyboard },
        );
      } catch {
        await ctx.reply(t("dmError", lang), {
          reply_markup: getMainMenuKeyboard(),
        });
      }
      await ctx.answerCallbackQuery().catch(() => {});
      return;
    }

    // Load target user details BEFORE consuming credits
    const otherUserRes = await client.getUser({ userId: targetUserId });
    const otherUser = otherUserRes.user;
    const chatLink = buildChatLink(otherUser);
    const name = otherUser.displayName ?? "Someone";

    const result = await client.sendDM(userId);
    if (result.dmBypassRemaining !== undefined) {
      bypassRemaining = result.dmBypassRemaining;
    }
    if (!result.success) {
      await ctx.reply(t("dmFailed", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      await ctx.answerCallbackQuery().catch(() => {});
      return;
    }

    let successText = t("dmSuccess", lang, { name }) + "\n\n" + chatLink;
    if (dmStatus.tier === "premium_plus" && bypassRemaining !== undefined) {
      successText += `\n\n📊 DM bypass: ${bypassRemaining}/${DM_BYPASS_DAILY_LIMIT} remaining today.`;
    }

    await ctx.reply(successText, {
      parse_mode: "Markdown",
      link_preview_options: { is_disabled: false },
    });
    await ctx.answerCallbackQuery().catch(() => {});
  } catch (error) {
    console.error("Send DM error:", error);
    await replyWithError(ctx, env, lang, { action: "send_dm", targetUserId });
    await ctx.answerCallbackQuery().catch(() => {});
  }
}

// --- Report feature ---

export async function startReportConversation(
  ctx: MyContext,
  env: Env,
  targetUserId: string,
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  try {
    await setConversationState(env.KV, {
      userId,
      field: "report",
      step: 0,
      data: { targetUserId },
    });

    const cancelKeyboard = new Keyboard()
      .text(t("genericCancel", lang))
      .resized();
    await ctx.reply(t("reportPrompt", lang), {
      parse_mode: "Markdown",
      reply_markup: cancelKeyboard,
    });
  } catch (error) {
    log.error("startReportConversation", "Unhandled error", undefined, error);
    await replyWithError(ctx, env, lang, {
      action: "start_report",
      targetUserId,
    });
  }
}

export async function handleReportConversation(
  ctx: MyContext,
  env: Env,
  text: string,
  lang: Language,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const state = await getConversationState(env.KV, userId);
  if (!state || state.field !== "report" || !state.data?.targetUserId)
    return false;

  const targetUserId = String(state.data.targetUserId);

  if (text === t("genericCancel", lang)) {
    await clearConversationState(env.KV, userId);
    await ctx.reply(t("genericCancelled", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
    await client.reportUser(targetUserId, userId, text);
    await ctx.reply(t("reportSubmitted", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  } catch (error) {
    console.error("Report error:", error);
    await replyWithError(ctx, env, lang, {
      action: "report_conversation",
      targetUserId,
    });
  }

  await clearConversationState(env.KV, userId);
  return true;
}

// --- Rollback / Undo feature ---

async function handleRollback(ctx: MyContext, env: Env): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  try {
    // Check tier
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
    const userRes = await client.getUser({ userId });
    const tier = (userRes.user?.subscriptionTier as string) ?? "free";

    if (tier !== "premium" && tier !== "premium_plus") {
      const keyboard = new InlineKeyboard()
        .text("👑 Get Premium", "premium:show")
        .row()
        .text("🎁 Share for Bonus", "referral:show");
      await ctx.reply(t("rollbackGated", lang), {
        parse_mode: "Markdown",
        reply_markup: keyboard,
      });
      return;
    }

    const locked = await acquireActionLock(env.KV, userId);
    if (!locked) {
      await ctx.reply(t("matchError", lang), {
        reply_markup: getMatchActionKeyboard(tier, lang),
      });
      return;
    }

    try {
      const lastAction = await getLastAction(env.KV, userId);
      if (!lastAction) {
        await ctx.reply(t("rollbackNoAction", lang), {
          reply_markup: getMatchActionKeyboard(tier, lang),
        });
        return;
      }

      // Call undo API
      const undoRes = await client.undoMatch(lastAction.matchId, userId);
      if (!undoRes.restored) {
        await ctx.reply(t("rollbackNoAction", lang), {
          reply_markup: getMatchActionKeyboard(tier, lang),
        });
        return;
      }

      // Restore previous match to front of queue
      const queue = await getMatchQueue(env.KV, userId);
      if (queue && queue.index > 0) {
        queue.index--;
        await setMatchQueue(env.KV, userId, queue);
      }

      await clearLastAction(env.KV, userId);
      await ctx.reply(t("rollbackSuccess", lang), {
        reply_markup: getMatchActionKeyboard(tier, lang),
      });

      // Show the restored profile
      if (queue) {
        await showNextMatch(ctx, env, userId, lang);
      }
    } finally {
      await releaseActionLock(env.KV, userId);
    }
  } catch (error) {
    console.error("Rollback error:", error);
    await replyWithError(ctx, env, lang, { action: "rollback" });
  }
}

// --- Like with Message feature ---

export async function startLikeMessageConversation(
  ctx: MyContext,
  env: Env,
  targetUserId: string,
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  try {
    // Check interaction limits
    const status = await getInteractionStatus(env, userId);
    if (!status) {
      await ctx.reply(t("matchError", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      return;
    }
    if (status.likesRemaining <= 0 && status.tier === "free") {
      const keyboard = new InlineKeyboard()
        .text("👑 Get Premium", "premium:show")
        .row()
        .text("🎁 Share for Bonus", "referral:show");
      await ctx.reply(t("matchLikeLimitReached", lang), {
        parse_mode: "Markdown",
        reply_markup: keyboard,
      });
      return;
    }

    await setConversationState(env.KV, {
      userId,
      field: "like-message",
      step: 0,
      data: { targetUserId },
    });

    const skipKeyboard = new Keyboard()
      .text(t("likeMessageSkipButton", lang))
      .text(t("genericCancel", lang))
      .resized();
    await ctx.reply(t("likeMessagePrompt", lang), {
      parse_mode: "Markdown",
      reply_markup: skipKeyboard,
    });
  } catch (error) {
    log.error(
      "startLikeMessageConversation",
      "Unhandled error",
      undefined,
      error,
    );
    await replyWithError(ctx, env, lang, {
      action: "start_like_message",
      targetUserId,
    });
  }
}

export async function handleLikeMessageConversation(
  ctx: MyContext,
  env: Env,
  text: string,
  lang: Language,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const state = await getConversationState(env.KV, userId);
  if (!state || state.field !== "like-message" || !state.data?.targetUserId)
    return false;

  const targetUserId = String(state.data.targetUserId);
  if (text === t("genericCancel", lang)) {
    await clearConversationState(env.KV, userId);
    await ctx.reply(t("genericCancelled", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  const myName = ctx.from.first_name ?? "Someone";

  const locked = await acquireActionLock(env.KV, userId);
  if (!locked) {
    await ctx.reply(t("matchError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return false;
  }

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);

    // Fetch current user profile for media URL to include in notifications
    let myMediaUrl: string | undefined;
    try {
      const myProfile = await client.getUser({ userId });
      const myMediaUrls = myProfile.user?.mediaUrls ?? [];
      myMediaUrl = myMediaUrls.find((m) => m.type === "image")?.url;
    } catch {
      // ignore
    }

    const createRes = await client.createMatch({
      user1Id: userId,
      user2Id: targetUserId,
    });
    const matchId = createRes.id;

    const message =
      text === t("likeMessageSkipButton", lang) ? undefined : { text };

    const likeRes = await client.likeMatch({ matchId, userId, message });
    await client.recordLike(userId);

    if (likeRes.isMutual) {
      track(env, "mutual", userId, { extra: targetUserId });
      const otherUserRes = await client.getUser({ userId: targetUserId });
      const otherUser = otherUserRes.user;
      const name = otherUser.displayName ?? "Someone";
      const pronoun = getGenderPronoun(otherUser.gender, lang);
      const chatLink = buildChatLink(otherUser);

      await ctx.reply(t("matchItsAMatch", lang, { name }), {
        parse_mode: "Markdown",
      });
      await ctx.reply(
        `${chatLink}\n\n${t("matchSayHiTo", lang, { pronoun })}`,
        {
          parse_mode: "Markdown",
          link_preview_options: { is_disabled: false },
        },
      );

      await addNotification(env, targetUserId, {
        type: "mutual_match",
        matchId,
        otherUserId: userId,
        otherDisplayName: myName,
        otherUsername: ctx.from.username ?? undefined,
        timestamp: new Date().toISOString(),
      });
      await enqueueNotification(env, targetUserId, "mutual_match", {
        otherDisplayName: myName,
        otherUsername: ctx.from.username ?? undefined,
        otherMediaUrl: myMediaUrl,
      });
    } else {
      await ctx.reply(t("likeMessageSent", lang), {
        reply_markup: getMatchActionKeyboard(
          (await getInteractionStatus(env, userId))?.tier ?? "free",
          lang,
        ),
      });

      // Send notification with the message
      const notificationPayload: NotificationPayload = {
        fromDisplayName: myName,
        fromMediaUrl: myMediaUrl,
      };
      if (message?.text) {
        notificationPayload.messageText = message.text;
      }

      await addNotification(env, targetUserId, {
        type: "like",
        fromUserId: userId,
        fromDisplayName: myName,
        messageText: message?.text ?? undefined,
        timestamp: new Date().toISOString(),
      });
      await enqueueNotification(env, targetUserId, "like", notificationPayload);
    }

    // Advance queue
    const queue = await getMatchQueue(env.KV, userId);
    if (
      queue &&
      String(queue.matches[queue.index]?.id) === String(targetUserId)
    ) {
      await setLastAction(env.KV, userId, {
        matchId,
        targetUserId,
        action: "like",
        timestamp: new Date().toISOString(),
      });
      queue.index++;
      await setMatchQueue(env.KV, userId, queue);
      await showNextMatch(ctx, env, userId, lang);
    }
  } catch (error) {
    console.error("Like with message error:", error);
    await replyWithError(ctx, env, lang, {
      action: "like_message_conversation",
      targetUserId,
    });
  } finally {
    await releaseActionLock(env.KV, userId);
  }

  await clearConversationState(env.KV, userId);
  return true;
}

export async function handleLikeMessageMedia(
  ctx: MyContext,
  env: Env,
  mediaUrl: string,
  _mediaType: "image" | "video",
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const state = await getConversationState(env.KV, userId);
  if (!state || state.field !== "like-message" || !state.data?.targetUserId)
    return false;

  const targetUserId = String(state.data.targetUserId);
  const myName = ctx.from.first_name ?? "Someone";
  const lang = await fetchUserLang(env, userId);

  const locked = await acquireActionLock(env.KV, userId);
  if (!locked) {
    await ctx.reply(t("matchError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return false;
  }

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);

    // Fetch current user profile for media URL to include in notifications
    let myMediaUrl: string | undefined;
    try {
      const myProfile = await client.getUser({ userId });
      const myMediaUrls = myProfile.user?.mediaUrls ?? [];
      myMediaUrl = myMediaUrls.find((m) => m.type === "image")?.url;
    } catch {
      // ignore
    }

    const createRes = await client.createMatch({
      user1Id: userId,
      user2Id: targetUserId,
    });
    const matchId = createRes.id;

    const message = { mediaUrl };
    const likeRes = await client.likeMatch({ matchId, userId, message });
    await client.recordLike(userId);

    if (likeRes.isMutual) {
      track(env, "mutual", userId, { extra: targetUserId });
      const otherUserRes = await client.getUser({ userId: targetUserId });
      const otherUser = otherUserRes.user;
      const name = otherUser.displayName ?? "Someone";
      const pronoun = getGenderPronoun(otherUser.gender, lang);
      const chatLink = buildChatLink(otherUser);

      await ctx.reply(t("matchItsAMatch", lang, { name }), {
        parse_mode: "Markdown",
      });
      await ctx.reply(
        `${chatLink}\n\n${t("matchSayHiTo", lang, { pronoun })}`,
        {
          parse_mode: "Markdown",
          link_preview_options: { is_disabled: false },
        },
      );

      await addNotification(env, targetUserId, {
        type: "mutual_match",
        matchId,
        otherUserId: userId,
        otherDisplayName: myName,
        otherUsername: ctx.from.username ?? undefined,
        otherMediaUrl: myMediaUrl,
        timestamp: new Date().toISOString(),
      });
      await enqueueNotification(env, targetUserId, "mutual_match", {
        otherDisplayName: myName,
        otherUsername: ctx.from.username ?? undefined,
        otherMediaUrl: myMediaUrl,
      });
    } else {
      await ctx.reply(t("likeMessageSent", lang), {
        reply_markup: getMatchActionKeyboard(
          (await getInteractionStatus(env, userId))?.tier ?? "free",
          lang,
        ),
      });

      await addNotification(env, targetUserId, {
        type: "like",
        fromUserId: userId,
        fromDisplayName: myName,
        mediaUrl,
        fromMediaUrl: myMediaUrl,
        timestamp: new Date().toISOString(),
      });
      await enqueueNotification(env, targetUserId, "like", {
        fromDisplayName: myName,
        mediaUrl,
        fromMediaUrl: myMediaUrl,
      });
    }

    const queue = await getMatchQueue(env.KV, userId);
    if (
      queue &&
      String(queue.matches[queue.index]?.id) === String(targetUserId)
    ) {
      await setLastAction(env.KV, userId, {
        matchId,
        targetUserId,
        action: "like",
        timestamp: new Date().toISOString(),
      });
      queue.index++;
      await setMatchQueue(env.KV, userId, queue);
      await showNextMatch(ctx, env, userId, lang);
    }
  } catch (error) {
    console.error("Like with media error:", error);
    await replyWithError(ctx, env, lang, {
      action: "like_message_media",
      targetUserId,
    });
  } finally {
    await releaseActionLock(env.KV, userId);
  }

  await clearConversationState(env.KV, userId);
  return true;
}

// --- Gift feature ---

export async function startGiftSelection(
  ctx: MyContext,
  env: Env,
  targetUserId: string,
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  try {
    // Store gift selection state
    await setConversationState(env.KV, {
      userId,
      field: "gift",
      step: 0,
      data: { targetUserId },
    });

    const keyboard = new InlineKeyboard();
    for (const gift of GIFTS) {
      keyboard
        .text(
          `${gift.emoji} ${gift.name} (${gift.stars} ⭐)`,
          `gift:buy:${gift.id}:${targetUserId}`,
        )
        .row();
    }
    keyboard.text("❌ Cancel", "gift:cancel");

    await ctx.reply(`${t("giftTitle", lang)}\n\n${t("giftSelect", lang)}`, {
      parse_mode: "Markdown",
      reply_markup: keyboard,
    });
  } catch (error) {
    log.error("startGiftSelection", "Unhandled error", undefined, error);
    await replyWithError(ctx, env, lang, {
      action: "start_gift",
      targetUserId,
    });
  }
}

export async function handleGiftCallback(
  ctx: MyContext,
  env: Env,
  data: string,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  if (data === "gift:cancel") {
    await clearConversationState(env.KV, userId);
    await ctx.deleteMessage().catch(() => {});
    await ctx.reply(t("giftCancelled", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    await ctx.answerCallbackQuery().catch(() => {});
    return true;
  }

  if (data.startsWith("gift:buy:")) {
    const parts = data.split(":");
    const giftId = parts[2];
    const targetUserId = parts[3];
    const gift = GIFTS.find((g) => g.id === giftId);

    if (!gift || !targetUserId) {
      await ctx.answerCallbackQuery("Invalid gift.").catch(() => {});
      return true;
    }

    try {
      const bot = ctx.api;
      const invoiceLink = await bot.createInvoiceLink(
        `${gift.emoji} ${gift.name}`,
        `Send a ${gift.name} to your match`,
        `gift_${userId}_${targetUserId}_${gift.id}`,
        "",
        "XTR",
        [{ label: gift.name, amount: gift.stars }],
      );

      const keyboard = new InlineKeyboard()
        .url(
          t("payWithStarsButton", lang, { stars: String(gift.stars) }),
          invoiceLink,
        )
        .row()
        .text(t("genericCancel", lang), "gift:cancel");

      await ctx.reply(
        t("giftTitle", lang) + "\n\n" + t("matchTapToPay", lang),
        { parse_mode: "Markdown", reply_markup: keyboard },
      );
      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error("Gift invoice error:", error);
      await replyWithError(ctx, env, lang, { action: "gift_callback" });
      await ctx.answerCallbackQuery().catch(() => {});
    }
    return true;
  }

  return false;
}

export async function handleGiftPayment(
  ctx: MyContext,
  env: Env,
  payload: string,
  chargeId?: string,
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  // Parse payload: gift_{userId}_{targetUserId}_{giftId}
  const parts = payload.split("_");
  if (parts.length < 4 || parts[0] !== "gift") return;

  const senderId = parts[1];
  const targetUserId = parts[2];
  const giftId = parts[3];
  const gift = GIFTS.find((g) => g.id === giftId);

  if (!gift || senderId !== userId) return;

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
    // Claim the charge first: a replayed successful_payment delivery
    // must not re-send the gift notifications.
    if (chargeId) {
      const claim = await client.claimGiftCharge(senderId, chargeId);
      if (!claim.granted) return;
    }
    // Get sender name
    const senderRes = await client.getUser({ userId: senderId });
    const senderName = (senderRes.user?.displayName ?? "Someone") as string;

    await ctx.reply(
      t("giftSent", lang, { gift: `${gift.emoji} ${gift.name}` }),
      { reply_markup: getMainMenuKeyboard() },
    );

    // Send notification to target user
    await addNotification(env, targetUserId, {
      type: "gift",
      fromUserId: senderId,
      fromDisplayName: senderName,
      giftEmoji: gift.emoji,
      giftName: gift.name,
      timestamp: new Date().toISOString(),
    });
    await enqueueNotification(env, targetUserId, "gift", {
      fromDisplayName: senderName,
      giftEmoji: gift.emoji,
      giftName: gift.name,
    });
  } catch (error) {
    console.error("Gift delivery error:", error);
    await replyWithError(ctx, env, lang, { action: "gift_payment" });
  }
}

// --- Gift Premium feature ---

export async function startGiftPremiumSelection(
  ctx: MyContext,
  env: Env,
  targetUserId: string,
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  try {
    const keyboard = new InlineKeyboard()
      .text("👑 Premium (500 ⭐)", `gift_premium:buy:premium:${targetUserId}`)
      .row()
      .text(
        "💎 Premium+ (1000 ⭐)",
        `gift_premium:buy:premium_plus:${targetUserId}`,
      )
      .row()
      .text("❌ Cancel", "gift_premium:cancel");

    await ctx.reply(
      `${t("giftPremiumTitle", lang)}\n\n${t("giftPremiumSelect", lang)}`,
      { parse_mode: "Markdown", reply_markup: keyboard },
    );
    await ctx.answerCallbackQuery().catch(() => {});
  } catch (error) {
    log.error("startGiftPremiumSelection", "Unhandled error", undefined, error);
    await replyWithError(ctx, env, lang, {
      action: "start_gift_premium",
      targetUserId,
    });
    await ctx.answerCallbackQuery().catch(() => {});
  }
}

export async function handleGiftPremiumCallback(
  ctx: MyContext,
  env: Env,
  data: string,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  if (data === "gift_premium:cancel") {
    await ctx.deleteMessage().catch(() => {});
    await ctx.reply(t("giftCancelled", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    await ctx.answerCallbackQuery().catch(() => {});
    return true;
  }

  if (data.startsWith("gift_premium:show:")) {
    const targetUserId = data.replace("gift_premium:show:", "");
    await startGiftPremiumSelection(ctx, env, targetUserId);
    await ctx.answerCallbackQuery().catch(() => {});
    return true;
  }

  if (data.startsWith("gift_premium:buy:")) {
    const parts = data.split(":");
    const tier = parts[2];
    const targetUserId = parts[3];

    if (
      !tier ||
      !targetUserId ||
      (tier !== "premium" && tier !== "premium_plus")
    ) {
      await ctx.answerCallbackQuery("Invalid selection.").catch(() => {});
      return true;
    }

    try {
      const bot = ctx.api;
      const stars = tier === "premium_plus" ? 1000 : 500;
      const tierLabel = tier === "premium_plus" ? "Premium+" : "Premium";
      const invoiceLink = await bot.createInvoiceLink(
        `Gift ${tierLabel}`,
        `Gift ${tierLabel} to a friend on MeetMatch`,
        `gift_premium_${userId}_${targetUserId}_${tier}`,
        "",
        "XTR",
        [{ label: tierLabel, amount: stars }],
      );

      const keyboard = new InlineKeyboard()
        .url(
          t("payWithStarsButton", lang, { stars: String(stars) }),
          invoiceLink,
        )
        .row()
        .text(t("genericCancel", lang), "gift_premium:cancel");

      await ctx.reply(
        t("giftPremiumTitle", lang) + "\n\n" + t("matchTapToPay", lang),
        { parse_mode: "Markdown", reply_markup: keyboard },
      );
      await ctx.answerCallbackQuery().catch(() => {});
    } catch (error) {
      console.error("Gift premium invoice error:", error);
      await replyWithError(ctx, env, lang, { action: "gift_premium_callback" });
      await ctx.answerCallbackQuery().catch(() => {});
    }
    return true;
  }

  return false;
}

export async function handleGiftPremiumPayment(
  ctx: MyContext,
  env: Env,
  payload: string,
  chargeId: string,
): Promise<void> {
  if (!ctx.from) return;
  const buyerId = String(ctx.from.id);
  const lang = await fetchUserLang(env, buyerId);

  // Parse payload: gift_premium_{buyerId}_{targetUserId}_{tier}
  // Tier may contain underscores (e.g. premium_plus)
  const match = payload.match(/^gift_premium_(\d+)_(\d+)_(.+)$/);
  if (!match) return;

  const parsedBuyerId = match[1];
  const targetUserId = match[2];
  const tier = match[3];

  if (!targetUserId || (tier !== "premium" && tier !== "premium_plus")) {
    return;
  }

  if (parsedBuyerId !== buyerId) {
    log.warn("handleGiftPremiumPayment", "Payer differs from payload buyer", {
      buyerId,
      parsedBuyerId,
      targetUserId,
    });
  }

  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);

    // Get target user name
    const targetRes = await client.getUser({ userId: targetUserId });

    const targetName = (targetRes.user?.displayName ?? "Someone") as string;
    const tierLabel = tier === "premium_plus" ? "Premium+ 💎" : "Premium 👑";

    // Determine effective tier: never downgrade (premium_plus > premium > free)
    const currentTier = (targetRes.user?.subscriptionTier as string) ?? "free";
    const tierRank = {
      premium_plus: 2,
      premium: 1,
      free: 0,
    } as const;
    const effectiveTier =
      (tierRank[tier as keyof typeof tierRank] ?? 0) >=
      (tierRank[currentTier as keyof typeof tierRank] ?? 0)
        ? tier
        : currentTier;

    // Extend from the later of now or current expiry
    const currentExpiresAt = targetRes.user?.subscriptionExpiresAt as
      | string
      | undefined;
    const baseDate = currentExpiresAt ? new Date(currentExpiresAt) : new Date();
    if (isNaN(baseDate.getTime()) || baseDate < new Date()) {
      baseDate.setTime(Date.now());
    }
    const expiresAt = new Date(baseDate);
    expiresAt.setDate(expiresAt.getDate() + 30);

    // grantPremium atomically claims the Telegram charge id and applies the
    // subscription in one D1 batch, so a replayed successful_payment delivery
    // cannot extend the target's premium twice. When the charge is already
    // claimed (granted: false), skip without re-confirming or re-notifying.
    const result = await client.grantPremium(
      targetUserId,
      effectiveTier,
      expiresAt.toISOString(),
      chargeId,
    );
    if (!result.granted) return;

    // Confirm to buyer
    await ctx.reply(
      t("giftPremiumSent", lang, { tier: tierLabel, name: targetName }),
      { reply_markup: getMainMenuKeyboard() },
    );
  } catch (error) {
    log.error(
      "handleGiftPremiumPayment",
      "Payment processing failed",
      { buyerId, targetUserId, tier },
      error,
    );
    await replyWithError(ctx, env, lang, { action: "gift_premium_payment" });
    return;
  }

  // Notify target user — isolated from activation so KV failures don't
  // contradict the success message already sent to the buyer.
  try {
    const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
    const [buyerRes] = await Promise.all([client.getUser({ userId: buyerId })]);
    const buyerName = (buyerRes.user?.displayName ?? "Someone") as string;
    await addNotification(env, targetUserId, {
      type: "gift_premium",
      fromUserId: buyerId,
      fromDisplayName: buyerName,
      tier,
      timestamp: new Date().toISOString(),
    });
    await enqueueNotification(env, targetUserId, "gift_premium", {
      fromDisplayName: buyerName,
      tier: tier === "premium_plus" ? "Premium+ 💎" : "Premium 👑",
    });
  } catch (notifyError) {
    log.error(
      "handleGiftPremiumPayment",
      "Notification side-effect failed",
      { buyerId, targetUserId, tier },
      notifyError,
    );
  }
}

// --- Reply action handler ---

export async function handleMatchReplyAction(
  ctx: MyContext,
  env: Env,
  action: string,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);

  try {
    const queue = await getMatchQueue(env.KV, userId);
    if (!queue || queue.index >= queue.matches.length) {
      await ctx.reply(
        "Start matching first! Use /match or tap 🔍 Find Match.",
        {
          reply_markup: getMainMenuKeyboard(),
        },
      );
      return true;
    }

    const targetUserId = String(queue.matches[queue.index].id);

    if (action === "report") {
      await startReportConversation(ctx, env, targetUserId);
      return true;
    }

    if (action === "undo") {
      await handleRollback(ctx, env);
      return true;
    }

    if (action === "like-message") {
      await startLikeMessageConversation(ctx, env, targetUserId);
      return true;
    }

    if (action === "gift") {
      await startGiftSelection(ctx, env, targetUserId);
      return true;
    }

    await handleMatchAction(ctx, env, action, targetUserId);
    return true;
  } catch (error) {
    log.error("handleMatchReplyAction", "Unhandled error", undefined, error);
    const errLang = await fetchUserLang(env, userId);
    await replyWithError(ctx, env, errLang, { action: "match_reply" }, error);
    return true;
  }
}

// --- Callback handlers ---

export const matchCallbacks = async (
  ctx: MyContext,
  env: Env,
): Promise<void> => {
  if (!ctx.callbackQuery?.data) {
    await ctx.answerCallbackQuery().catch(() => {});
    return;
  }
  const data = ctx.callbackQuery.data;

  try {
    if (data.startsWith("match:like:")) {
      await handleMatchAction(
        ctx,
        env,
        "like",
        data.replace("match:like:", ""),
      );
    } else if (data.startsWith("match:dislike:")) {
      await handleMatchAction(
        ctx,
        env,
        "dislike",
        data.replace("match:dislike:", ""),
      );
    } else if (data.startsWith("match:skip:")) {
      await handleMatchAction(
        ctx,
        env,
        "skip",
        data.replace("match:skip:", ""),
      );
    } else if (data.startsWith("match:like-message:")) {
      await startLikeMessageConversation(
        ctx,
        env,
        data.replace("match:like-message:", ""),
      );
      await ctx.answerCallbackQuery().catch(() => {});
    } else if (data.startsWith("match:undo:")) {
      await handleRollback(ctx, env);
      await ctx.answerCallbackQuery().catch(() => {});
    } else if (data.startsWith("dm:send:")) {
      await handleSendDM(ctx, env, data.replace("dm:send:", ""));
    } else if (data.startsWith("match:block:")) {
      await handleBlock(ctx, env, data.replace("match:block:", ""));
      await ctx.answerCallbackQuery().catch(() => {});
    } else if (data.startsWith("gift_premium:")) {
      const handled = await handleGiftPremiumCallback(ctx, env, data);
      if (!handled) {
        await ctx.answerCallbackQuery("Unknown gift action.").catch(() => {});
      }
    } else if (data.startsWith("dm:buy:")) {
      // Backward compatibility: directly show invoice for the target user
      await handleSendDM(ctx, env, data.replace("dm:buy:", ""));
    } else if (data === "dm:cancel") {
      await ctx.deleteMessage().catch(() => {});
      await ctx.answerCallbackQuery().catch(() => {});
    } else {
      await ctx.answerCallbackQuery("Unknown action.").catch(() => {});
    }
  } catch (error) {
    log.error("matchCallbacks", "Unhandled error", undefined, error);
    const data = ctx.callbackQuery?.data;
    const errLang = ctx.from
      ? await fetchUserLang(env, String(ctx.from.id))
      : "en";
    await replyWithError(ctx, env, errLang, {
      action: data ? `callback:${data}` : "unknown_callback",
    });
    await ctx.answerCallbackQuery().catch(() => {});
  }
};

async function handleBlock(
  ctx: MyContext,
  env: Env,
  targetUserId: string,
): Promise<void> {
  if (!ctx.from) {
    await ctx.answerCallbackQuery("Could not identify you.").catch(() => {});
    return;
  }
  const userId = String(ctx.from.id);
  const lang = await fetchUserLang(env, userId);

  const locked = await acquireActionLock(env.KV, userId);
  if (!locked) {
    await ctx
      .answerCallbackQuery("Action in progress. Please wait.")
      .catch(() => {});
    return;
  }

  try {
    // Step 1: Call API first. If this fails, nothing else should happen.
    try {
      const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
      await client.blockUser(userId, targetUserId);
    } catch (error) {
      log.error(
        "handleBlock",
        "API block call failed",
        { userId, targetUserId },
        error instanceof Error ? error : new Error(String(error)),
      );
      await replyWithError(ctx, env, lang, { action: "block", targetUserId });
      return;
    }

    // Step 2: Clean up UI — each step is independent, failures are non-fatal.
    // Remove only the blocked user from the queue (clearing the whole
    // queue also broke the show-next step below, which read the cleared
    // queue and always landed on the no-matches reply).
    const queue = await getMatchQueue(env.KV, userId);
    if (queue) {
      const blockedIndex = queue.matches.findIndex(
        (m) => String(m.id) === String(targetUserId),
      );
      if (blockedIndex >= 0) {
        queue.matches = queue.matches.filter((_, i) => i !== blockedIndex);
        if (blockedIndex < queue.index) queue.index--;
        await setMatchQueue(env.KV, userId, queue);
      }
    }
    await removeNotificationsFrom(env, userId, targetUserId).catch(() => {});
    await ctx.deleteMessage().catch(() => {});

    await ctx.reply(
      mdv2`🚫 Blocked\\. This user will no longer appear in your matches\\.`,
      { parse_mode: "MarkdownV2" },
    );

    // Step 3: Show next match or main menu
    try {
      const lang = await fetchUserLang(env, userId);
      const queue = await getMatchQueue(env.KV, userId);
      if (queue && queue.index < queue.matches.length) {
        await showNextMatch(ctx, env, userId, lang);
      } else {
        await ctx.reply(t("matchNoMatches", lang), {
          parse_mode: "Markdown",
          reply_markup: getMainMenuKeyboard(),
        });
      }
    } catch {
      // Non-fatal: user sees the block confirmation already
    }
  } finally {
    await releaseActionLock(env.KV, userId);
  }
}
