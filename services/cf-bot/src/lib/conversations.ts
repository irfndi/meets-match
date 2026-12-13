import type { MyContext } from "../types.js";
import type { Env } from "../index.js";
import {
  getProfileCompleteness,
  updateUserProfileComplete,
  parseBirthDate,
  isPhoneVerified,
  type UserProfile,
} from "./user-utils.js";
import { getMainMenuKeyboard } from "./main-menu.js";
import { track, userDims } from "./analytics.js";
import { t, type Language, type Translations } from "./i18n.js";
import { InlineKeyboard, Keyboard } from "grammy";
import { isBotBlockedError } from "./error-feedback.js";
import { cacheTelegramFileId } from "./telegram-media.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import {
  buildMediaKey,
  buildMediaPublicUrl,
} from "@meetsmatch/cf-shared/media";

const log = createLogger("cf-bot");
import {
  handleReportConversation,
  handleLikeMessageConversation,
} from "../handlers/match.js";

export interface ConversationState {
  userId: string;
  field: string;
  step: number;
  data?: Record<string, string | number>;
}

/** Concrete subset of the profile fields updated through conversations. */
interface ProfileUpdate {
  phoneNumber?: string;
  bio?: string;
  birthDate?: string;
  displayName?: string;
  gender?: string;
  interests?: string[];
  location?: {
    latitude?: number;
    longitude?: number;
    city?: string;
    country?: string;
    source?: string;
  };
  preferences?: {
    minAge?: number;
    maxAge?: number;
    maxDistance?: number;
    genderPreference?: string[];
  };
}

interface StepKeyboardOptions {
  keyboard: Array<Array<{ text: string; request_location?: boolean }>>;
  resize_keyboard: boolean;
  one_time_keyboard: boolean;
}

function apiJsonHeaders(env: Env): Headers {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);
  return headers;
}

/**
 * Map profile completeness field names to conversation fields and i18n prompt keys.
 * Exported so the start handler can use the same mapping.
 */
export const FIELD_TO_CONVERSATION = {
  displayName: { field: "name", promptKey: "namePrompt" as const },
  birthDate: { field: "birthdate", promptKey: "birthDatePrompt" as const },
  gender: { field: "gender", promptKey: "genderPrompt" as const },
  bio: { field: "bio", promptKey: "bioPrompt" as const },
  location: { field: "location", promptKey: "locationPrompt" as const },
  interests: { field: "interests", promptKey: "interestsPrompt" as const },
  mediaUrls: { field: "media", promptKey: "mediaPrompt" as const },
};

/**
 * Explicit onboarding step sequence.
 * Each step defines when it should be shown during onboarding.
 */
const ONBOARDING_STEPS: Array<{
  field: string;
  promptKey: keyof Translations;
  showOnce?: boolean;
  skipIfPresent?: boolean;
  skipIfVerified?: boolean;
  keyboardType?: "text" | "gender" | "location" | "interests" | "name";
}> = [
  {
    field: "name",
    promptKey: "namePrompt",
    showOnce: true,
    keyboardType: "name",
  },
  {
    field: "birthdate",
    promptKey: "birthDatePrompt",
    skipIfPresent: true,
    keyboardType: "text",
  },
  {
    field: "gender",
    promptKey: "genderPrompt",
    skipIfPresent: true,
    keyboardType: "gender",
  },
  {
    field: "bio",
    promptKey: "bioPrompt",
    skipIfPresent: true,
    keyboardType: "text",
  },
  {
    field: "location",
    promptKey: "locationPrompt",
    skipIfPresent: true,
    keyboardType: "location",
  },
  {
    field: "media",
    promptKey: "mediaPrompt",
    skipIfPresent: true,
    keyboardType: "text",
  },
  {
    field: "interests",
    promptKey: "interestsPrompt",
    showOnce: true,
    keyboardType: "interests",
  },
  {
    field: "phone",
    promptKey: "phoneVerifyPrompt",
    skipIfVerified: true,
    keyboardType: "text",
  },
];

const ONBOARDING_SEEN_TTL = 60 * 60 * 24; // 24 hours

async function getOnboardingSeen(
  kv: KVNamespace,
  userId: string,
): Promise<string[]> {
  const raw = await kv.get(`onboarding:seen:${userId}`);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return [];
  }
}

async function markOnboardingSeen(
  kv: KVNamespace,
  userId: string,
  field: string,
): Promise<void> {
  const seen = await getOnboardingSeen(kv, userId);
  if (!seen.includes(field)) {
    seen.push(field);
    await kv.put(`onboarding:seen:${userId}`, JSON.stringify(seen), {
      expirationTtl: ONBOARDING_SEEN_TTL,
    });
  }
}

export async function clearOnboardingProgress(
  kv: KVNamespace,
  userId: string,
): Promise<void> {
  await kv.delete(`onboarding:seen:${userId}`);
  await kv.delete(`onboarding:interests-skipped:${userId}`);
}

function shouldSkipStep(
  step: (typeof ONBOARDING_STEPS)[number],
  user: UserProfile,
  seenFields: string[],
): boolean {
  if (step.showOnce && seenFields.includes(step.field)) return true;
  if (step.skipIfVerified && isPhoneVerified(user)) return true;
  if (step.skipIfPresent) {
    switch (step.field) {
      case "birthdate":
        return !!user.birthDate && user.birthDate.trim().length > 0;
      case "gender":
        return !!user.gender;
      case "bio":
        return !!user.bio && user.bio.trim().length > 0;
      case "location":
        return (
          !!user.location && (!!user.location.city || !!user.location.latitude)
        );
      case "media":
        return Array.isArray(user.mediaUrls) && user.mediaUrls.length > 0;
      default:
        return false;
    }
  }
  return false;
}

function buildStepKeyboard(
  step: (typeof ONBOARDING_STEPS)[number],
  lang: Language,
): StepKeyboardOptions {
  const base = { resize_keyboard: true, one_time_keyboard: true };
  switch (step.keyboardType) {
    case "name":
      return {
        ...base,
        keyboard: [
          [{ text: t("nameUseTelegramButton", lang) }],
          [{ text: t("genericCancel", lang) }],
        ],
      };
    case "gender":
      return {
        ...base,
        keyboard: [
          [
            { text: t("genderMaleButton", lang) },
            { text: t("genderFemaleButton", lang) },
          ],
          [
            { text: t("genderOtherButton", lang) },
            { text: t("genderPreferNotButton", lang) },
          ],
          [{ text: t("genericCancel", lang) }],
        ],
      };
    case "location":
      return {
        ...base,
        keyboard: [
          [{ text: t("locationShareButton", lang), request_location: true }],
          [{ text: t("locationTypeButton", lang) }],
          [{ text: t("genericCancel", lang) }],
        ],
      };
    case "interests":
      return {
        ...base,
        keyboard: [
          [{ text: t("interestsSkipButton", lang) }],
          [{ text: t("genericCancel", lang) }],
        ],
      };
    default:
      return {
        ...base,
        keyboard: [[{ text: t("genericCancel", lang) }]],
      };
  }
}

/**
 * After a profile field is updated, advance to the next onboarding step.
 * Uses an explicit step sequence so the flow is predictable:
 *   name → birthdate → gender → bio → location → media → interests → phone
 * Returns true if a next step was started, false if onboarding is complete.
 */
export async function continueOnboarding(
  ctx: MyContext,
  env: Env,
  userId: string,
  lang: Language,
): Promise<boolean> {
  const user = await getUser(env, userId);
  if (!user) {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  const seenFields = await getOnboardingSeen(env.KV, userId);

  for (const step of ONBOARDING_STEPS) {
    if (shouldSkipStep(step, user, seenFields)) continue;

    await startConversation(env.KV, userId, step.field);
    track(env, "onboarding_step", userId, {
      ...userDims(user),
      extra: `${step.field}:shown`,
    });

    if (step.showOnce) {
      await markOnboardingSeen(env.KV, userId, step.field);
    }

    const keyboard = buildStepKeyboard(step, lang);
    console.log(
      `[continueOnboarding] userId=${userId} step=${step.field} lang=${lang} keyboard=${JSON.stringify(keyboard)}`,
    );

    if (step.field === "phone") {
      // Phone step uses a special contact-sharing keyboard
      const phoneKeyboard = {
        keyboard: [
          [{ text: t("phoneVerifyButton", lang), request_contact: true }],
          [{ text: t("phoneSkipButton", lang) }],
        ],
        resize_keyboard: true,
        one_time_keyboard: true,
      };
      await ctx.reply(t(step.promptKey, lang), { reply_markup: phoneKeyboard });
      return true;
    }

    await ctx.reply(t(step.promptKey, lang), {
      parse_mode: "Markdown",
      reply_markup: keyboard,
    });
    return true;
  }

  // All steps complete — clean up onboarding tracking
  await clearOnboardingProgress(env.KV, userId);
  return false;
}

const CONVERSATION_TTL_SECONDS = 1800; // 30 minutes

export async function getConversationState(
  kv: KVNamespace,
  userId: string,
): Promise<ConversationState | null> {
  const value = await kv.get(`conversation:${userId}`);
  if (!value) return null;
  try {
    return JSON.parse(value) as ConversationState;
  } catch {
    return null;
  }
}

export async function setConversationState(
  kv: KVNamespace,
  state: ConversationState,
): Promise<void> {
  await kv.put(`conversation:${state.userId}`, JSON.stringify(state), {
    expirationTtl: CONVERSATION_TTL_SECONDS,
  });
}

export async function clearConversationState(
  kv: KVNamespace,
  userId: string,
): Promise<void> {
  await kv.delete(`conversation:${userId}`);
}

export async function startConversation(
  kv: KVNamespace,
  userId: string,
  field: string,
  data?: Record<string, string | number>,
): Promise<void> {
  await setConversationState(kv, { userId, field, step: 0, data });
}

// --- Mandatory update check ---

export async function checkMandatoryUpdates(
  ctx: MyContext,
  env: Env,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  try {
    const response = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}`, {
        method: "GET",
        headers: env.API_SECRET
          ? { "x-api-secret": env.API_SECRET }
          : undefined,
      }),
    );
    if (!response.ok) return false;
    const data = (await response.json()) as { user?: UserProfile };
    const user = data.user;
    if (!user) return false;

    // Check if birthDate is missing for migrated age-only profiles
    const lang: Language = (user.language as Language) ?? "en";
    if (ctx.message?.text === t("phoneSkipButton", lang)) {
      await markPhoneSkipped(env.KV, userId);
      await clearConversationState(env.KV, userId);
      await ctx.reply(t("phoneSkipped", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      return true;
    }
    if (!user.birthDate && user.age) {
      await startConversation(env.KV, userId, "birthdate");
      await ctx.reply(t("conversationBirthDateUpdateRequired", lang), {
        parse_mode: "Markdown",
      });
      return true;
    }

    // Check profile completeness and phone verification for all users
    const { complete } = getProfileCompleteness(user);
    if (!complete) {
      await continueOnboarding(ctx, env, userId, lang);
      return true;
    }
    if (!isPhoneVerified(user) && !(await hasSkippedPhone(env.KV, userId))) {
      await promptPhoneVerification(ctx, env, lang);
      return true;
    }

    return false;
  } catch (error) {
    if (isBotBlockedError(error)) {
      return false;
    }
    log.error(
      "checkMandatoryUpdates",
      "Failed to check mandatory updates",
      { userId },
      error,
    );
    return false;
  }
}

async function updateUser(
  env: Env,
  userId: string,
  updates: ProfileUpdate,
): Promise<boolean> {
  try {
    const response = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}`, {
        method: "PUT",
        body: JSON.stringify({ user: updates }),
        headers: apiJsonHeaders(env),
      }),
    );
    return response.ok;
  } catch (error) {
    log.error("updateUser", "Failed to update user", { userId }, error);
    return false;
  }
}

async function getUser(env: Env, userId: string): Promise<UserProfile | null> {
  try {
    const response = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}`, {
        method: "GET",
        headers: env.API_SECRET
          ? { "x-api-secret": env.API_SECRET }
          : undefined,
      }),
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { user?: UserProfile };
    return data.user ?? null;
  } catch (error) {
    log.error("getUser", "Failed to get user", { userId }, error);
    return null;
  }
}

export async function checkAndUpdateProfileComplete(
  env: Env,
  userId: string,
): Promise<boolean> {
  try {
    const user = await getUser(env, userId);
    if (!user) return false;
    const { complete, missing } = getProfileCompleteness(user);
    if (complete && missing.length === 0 && !user.isProfileComplete) {
      await updateUserProfileComplete(env, userId, true);
      track(env, "profile_complete", userId, userDims(user));
      return true;
    }
    return false;
  } catch (error) {
    log.error(
      "checkAndUpdateProfileComplete",
      "Failed to check profile completeness",
      { userId },
      error,
    );
    return false;
  }
}

// --- Geocoding for location verification ---

interface GeocodeResult {
  lat: string;
  lon: string;
  display_name: string;
  address?: {
    city?: string;
    town?: string;
    village?: string;
    country?: string;
    state?: string;
  };
}

async function verifyLocation(
  city: string,
  country: string,
): Promise<GeocodeResult | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const query = encodeURIComponent(`${city}, ${country}`);
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&q=${query}&limit=1`,
      {
        headers: { "User-Agent": "MeetMatchBot/1.0" },
        signal: controller.signal,
      },
    );
    clearTimeout(timeout);
    if (!res.ok) return null;
    const data = (await res.json()) as GeocodeResult[];
    if (data.length === 0) return null;
    return data[0];
  } catch (error) {
    log.error("verifyLocation", "Geocoding failed", { city, country }, error);
    return null;
  }
}

// --- Phone verification helpers ---

const PHONE_SKIPPED_TTL_SECONDS = 60 * 60 * 24 * 7;

export async function hasSkippedPhone(
  kv: KVNamespace,
  userId: string,
): Promise<boolean> {
  try {
    return !!(await kv.get(`phone_skipped:${userId}`));
  } catch {
    return false;
  }
}

export async function markPhoneSkipped(
  kv: KVNamespace,
  userId: string,
): Promise<void> {
  try {
    await kv.put(`phone_skipped:${userId}`, "1", {
      expirationTtl: PHONE_SKIPPED_TTL_SECONDS,
    });
  } catch {
    // Best-effort: worst case the prompt reappears next session.
  }
}

export async function promptPhoneVerification(
  ctx: MyContext,
  env: Env,
  lang: Language = "en",
): Promise<void> {
  const keyboard = {
    keyboard: [
      [{ text: t("phoneVerifyButton", lang), request_contact: true }],
      [{ text: t("phoneSkipButton", lang) }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
  await ctx.reply(t("phoneVerifyPrompt", lang), { reply_markup: keyboard });
}

// --- Main conversation router ---

export async function handleConversationMessage(
  ctx: MyContext,
  env: Env,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const state = await getConversationState(env.KV, userId);
  if (!state) return false;

  const text = ctx.message?.text;
  if (!text) return false;

  // Fetch user's language preference
  const user = await getUser(env, userId);
  const lang: Language = (user?.language as Language) ?? "en";

  if (text === t("genericCancel", lang)) {
    await clearConversationState(env.KV, userId);
    await ctx.reply(t("genericCancelled", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  // Handle optional interests Skip during onboarding
  if (state.field === "interests" && text === t("interestsSkipButton", lang)) {
    await clearConversationState(env.KV, userId);
    await env.KV.put(`onboarding:interests-skipped:${userId}`, "1", {
      expirationTtl: 2592000, // 30 days
    });
    await continueOnboarding(ctx, env, userId, lang);
    return true;
  }

  // Handle media conversation "Done" button
  if (state.field === "media" && text === t("mediaDoneButton", lang)) {
    await clearConversationState(env.KV, userId);
    const becameComplete = await checkAndUpdateProfileComplete(env, userId);
    const continued = await continueOnboarding(ctx, env, userId, lang);
    if (!continued) {
      await ctx.reply(t("genericCancelled", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
    return true;
  }

  switch (state.field) {
    case "bio":
      return handleBioConversation(ctx, env, state, text, lang);
    case "birthdate":
      return handleBirthDateConversation(ctx, env, state, text, lang);
    case "name":
      return handleNameConversation(ctx, env, state, text, lang);
    case "gender":
      return handleGenderConversation(ctx, env, state, text, lang);
    case "interests":
      return handleInterestsConversation(ctx, env, state, text, lang);
    case "location":
      return handleLocationTextConversation(ctx, env, state, text, lang);
    case "age-range":
      return handleAgeRangeConversation(ctx, env, state, text, lang);
    case "distance":
      return handleDistanceConversation(ctx, env, state, text, lang);
    case "gender-pref":
      return handleGenderPrefConversation(ctx, env, state, text, lang);
    case "report":
      return handleReportConversation(ctx, env, text, lang);
    case "feedback":
      return handleFeedbackConversation(ctx, env, text, lang);
    case "like-message":
      return handleLikeMessageConversation(ctx, env, text, lang);
    default:
      await clearConversationState(env.KV, userId);
      return false;
  }
}

// --- Contact message handler (phone verification) ---

export async function handleContactMessage(
  ctx: MyContext,
  env: Env,
): Promise<boolean> {
  if (!ctx.from || !ctx.message?.contact) return false;
  const userId = String(ctx.from.id);
  const contact = ctx.message.contact;

  // Resolve user's language
  const user = await getUser(env, userId);
  const lang: Language = (user?.language as Language) ?? "en";

  // Only accept if the contact is the user's own
  if (String(contact.user_id) !== userId) {
    await ctx.reply(t("phoneShareOwn", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  const phoneNumber = contact.phone_number;
  if (!phoneNumber) {
    await ctx.reply(t("phoneFailed", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  // Update user with phone number
  const success = await updateUser(env, userId, { phoneNumber });
  if (success) track(env, "phone_verified", userId, { extra: lang });
  if (success) {
    // Only clear conversation state if this was a phone verification flow
    const state = await getConversationState(env.KV, userId);
    if (!state || state.field === "phone") {
      await clearConversationState(env.KV, userId);
    }
  }
  await ctx.reply(
    success ? t("phoneVerified", lang) : t("genericError", lang),
    { reply_markup: getMainMenuKeyboard() },
  );
  return true;
}

// --- Location message handler (GPS share) ---

async function reverseGeocodeLocation(
  env: Env,
  latitude: number,
  longitude: number,
): Promise<{ city?: string; country?: string } | null> {
  try {
    const res = await env.API_SERVICE.fetch(
      new Request(`http://api/geocode?lat=${latitude}&lon=${longitude}`, {
        method: "GET",
        headers: env.API_SECRET
          ? { "x-api-secret": env.API_SECRET }
          : undefined,
      }),
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: { city?: string; country?: string };
    };
    return data.result ?? null;
  } catch {
    return null;
  }
}

export async function handleLocationMessage(
  ctx: MyContext,
  env: Env,
): Promise<boolean> {
  if (!ctx.from || !ctx.message?.location) return false;
  const userId = String(ctx.from.id);
  const state = await getConversationState(env.KV, userId);
  const { latitude, longitude } = ctx.message.location;

  // Resolve user's language
  const user = await getUser(env, userId);
  const lang: Language = (user?.language as Language) ?? "en";

  // Reverse geocode to get city/country
  const geo = await reverseGeocodeLocation(env, latitude, longitude);
  const location = geo?.city
    ? {
        latitude,
        longitude,
        city: geo.city,
        country: geo.country,
        source: "gps",
      }
    : { latitude, longitude, source: "gps" };

  // Only handle if we're in a location conversation or a general location share
  if (!state || state.field !== "location") {
    // Check if user is sharing location spontaneously
    const success = await updateUser(env, userId, { location });
    await ctx.reply(
      success ? t("locationUpdated", lang) : t("genericError", lang),
    );
    return true;
  }

  // In location conversation
  const success = await updateUser(env, userId, { location });
  await clearConversationState(env.KV, state.userId);

  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      await ctx.reply(t("locationUpdated", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      if (becameComplete) {
        await promptPhoneVerification(ctx, env, lang);
      }
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

// --- Media message handler ---

export async function handleMediaMessage(
  ctx: MyContext,
  env: Env,
  fileType: "image" | "video",
): Promise<boolean> {
  if (!ctx.from || !ctx.message) return false;
  const userId = String(ctx.from.id);

  // Check if in media conversation
  const state = await getConversationState(env.KV, userId);
  if (!state || state.field !== "media") return false;

  // Get file_id
  let fileId: string;
  let fileName: string;
  if (fileType === "image" && ctx.message.photo) {
    const photos = ctx.message.photo;
    fileId = photos[photos.length - 1].file_id;
    fileName = `photo_${Date.now()}.jpg`;
  } else if (fileType === "video" && ctx.message.video) {
    fileId = ctx.message.video.file_id;
    fileName = ctx.message.video.file_name || `video_${Date.now()}.mp4`;
  } else {
    return false;
  }

  // Get current media count
  const user = await getUser(env, userId);
  const lang: Language = (user?.language as Language) ?? "en";
  const currentCount = (user?.mediaUrls as Array<unknown>)?.length ?? 0;

  if (currentCount >= 3) {
    await ctx.reply(
      t("mediaMaxReached", lang, { count: String(currentCount) }),
    );
    return true;
  }

  try {
    // Get file info from Telegram
    const file = await ctx.api.getFile(fileId);
    if (!file.file_path) {
      console.error(
        "[media] Failed to get file path from Telegram for file_id:",
        fileId,
      );
      await ctx.reply(t("mediaUploadError", lang));
      return true;
    }

    // Download file from Telegram
    const fileUrl = `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${file.file_path}`;
    const response = await fetch(fileUrl);
    if (!response.ok) {
      console.error(
        "[media] Failed to download from Telegram:",
        response.status,
        response.statusText,
      );
      await ctx.reply(t("mediaUploadError", lang));
      return true;
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    console.log(
      `[media] Downloaded ${fileType} from Telegram: ${bytes.length} bytes`,
    );

    if (!env.MEDIA_BUCKET) {
      console.error("[media] MEDIA_BUCKET binding not available");
      await ctx.reply(t("mediaUploadError", lang));
      return true;
    }

    // Upload directly to R2 from the bot worker
    const ext =
      fileType === "image"
        ? fileName.endsWith(".png")
          ? "png"
          : "jpg"
        : "mp4";
    const key = buildMediaKey(userId, ext);
    const contentType = fileType === "image" ? `image/${ext}` : "video/mp4";

    try {
      await env.MEDIA_BUCKET.put(key, bytes, {
        httpMetadata: { contentType },
      });
      console.log(`[media] Uploaded to R2: ${key}`);
    } catch (r2Error) {
      console.error("[media] R2 upload failed:", r2Error);
      await ctx.reply(t("mediaUploadError", lang));
      return true;
    }

    const publicUrl = buildMediaPublicUrl(key);

    // Register URL in DB via API
    const apiResponse = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}/media`, {
        method: "POST",
        body: JSON.stringify({ url: publicUrl, type: fileType }),
        headers: apiJsonHeaders(env),
      }),
    );

    if (!apiResponse.ok) {
      const errorBody = await apiResponse.text().catch(() => "unknown");
      console.error(
        `[media] API register failed: ${apiResponse.status} ${errorBody}`,
      );
      // Clean up orphaned R2 object
      await env.MEDIA_BUCKET.delete(key).catch(() => {});

      // Check for rate limit (daily upload limit)
      if (apiResponse.status === 429) {
        const keyboard = new InlineKeyboard()
          .text("🎁 Share for Bonus", "referral:show")
          .row()
          .text("👑 Get Premium", "premium:show");
        await ctx.reply(t("mediaLimitReached", lang), {
          parse_mode: "Markdown",
          reply_markup: keyboard,
        });
        return true;
      }

      // General failure — offer retry
      const retryKeyboard = new InlineKeyboard()
        .text("🔄 Retry", "media:retry")
        .row()
        .text("❌ Cancel", "media:cancel");
      await ctx.reply(t("mediaRetryPrompt", lang), {
        reply_markup: retryKeyboard,
      });
      return true;
    }

    const result = (await apiResponse.json()) as { mediaUrls?: Array<unknown> };
    const newCount = result.mediaUrls?.length ?? currentCount + 1;
    // BR: the upload-side file_id lets every later send of this media
    // skip Telegram re-downloading it from R2 by URL.
    await cacheTelegramFileId(env.KV, publicUrl, fileId);
    console.log(`[media] Registered in DB. User now has ${newCount}/3 media.`);

    const becameComplete = await checkAndUpdateProfileComplete(env, userId);

    if (newCount >= 3) {
      await clearConversationState(env.KV, userId);
      const continued = await continueOnboarding(ctx, env, userId, lang);
      if (!continued) {
        await ctx.reply(
          t("mediaUploadSuccess", lang, { count: String(newCount) }),
          { reply_markup: getMainMenuKeyboard() },
        );
        if (becameComplete) await promptPhoneVerification(ctx, env, lang);
      }
    } else {
      const keyboard = {
        keyboard: [[{ text: t("mediaDoneButton", lang) }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      };
      await ctx.reply(
        t("mediaUploadSuccess", lang, { count: String(newCount) }) +
          "\n\n" +
          t("mediaDonePrompt", lang),
        { reply_markup: keyboard },
      );
      // Don't prompt phone verification yet — let user upload more or tap Done
    }

    return true;
  } catch (error) {
    console.error("Media upload error:", error);
    await ctx.reply(t("mediaUploadError", lang));
    return true;
  }
}

// --- Conversation handlers ---

async function handleBioConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  if (text.length > 300) {
    await ctx.reply(t("bioTooLong", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, { bio: text });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      await ctx.reply(t("bioUpdated", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleBirthDateConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  const parsed = parseBirthDate(text);
  if (!parsed) {
    await ctx.reply(t("birthDateInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, {
    birthDate: parsed.iso,
  });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      await ctx.reply(t("birthDateUpdated", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleNameConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  // Handle "Use my Telegram name" button
  if (text === t("nameUseTelegramButton", lang)) {
    const telegramName = ctx.from?.first_name ?? "User";
    const success = await updateUser(env, state.userId, {
      displayName: telegramName,
    });
    await clearConversationState(env.KV, state.userId);
    if (success) {
      const becameComplete = await checkAndUpdateProfileComplete(
        env,
        state.userId,
      );
      const continued = await continueOnboarding(ctx, env, state.userId, lang);
      if (!continued) {
        await ctx.reply(t("nameUpdated", lang, { name: telegramName }), {
          reply_markup: getMainMenuKeyboard(),
        });
        if (becameComplete) await promptPhoneVerification(ctx, env, lang);
      }
    } else {
      await ctx.reply(t("genericError", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
    }
    return true;
  }

  const name = text.trim();
  if (name.length < 1 || name.length > 50) {
    await ctx.reply(t("nameInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, { displayName: name });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      await ctx.reply(t("nameUpdated", lang, { name }), {
        reply_markup: getMainMenuKeyboard(),
      });
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleGenderConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  const genderMap: Record<string, string> = {};
  genderMap[t("genderMaleButton", lang)] = "male";
  genderMap[t("genderFemaleButton", lang)] = "female";
  genderMap[t("genderOtherButton", lang)] = "other";
  genderMap[t("genderPreferNotButton", lang)] = "prefer_not_to_say";
  const gender = genderMap[text];
  if (!gender) {
    await ctx.reply(t("genderInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, { gender });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      await ctx.reply(t("genderUpdated", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleInterestsConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  const interests = text
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (interests.length === 0) {
    await ctx.reply(t("interestsInvalid", lang));
    return true;
  }
  if (interests.length > 10) {
    await ctx.reply(t("interestsInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, { interests });
  await clearConversationState(env.KV, state.userId);
  // Clear any skip flag since user provided interests
  await env.KV.delete(`onboarding:interests-skipped:${state.userId}`).catch(
    () => {},
  );
  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      await ctx.reply(
        t("interestsUpdated", lang, { interests: interests.join(", ") }),
        { reply_markup: getMainMenuKeyboard() },
      );
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

// Location: text-based (manual city/country)
async function handleLocationTextConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  const parts = text.split(",").map((s) => s.trim());
  if (parts.length < 2) {
    await ctx.reply(t("locationTypePrompt", lang));
    return true;
  }
  const [city, country] = parts;

  // Verify location via geocoding (with retry)
  let geo = await verifyLocation(city, country);
  if (!geo) {
    await new Promise((r) => setTimeout(r, 1500));
    geo = await verifyLocation(city, country);
  }

  if (!geo) {
    // Geocoding failed twice — accept what user typed, store without lat/lon
    // Distance matching will skip distance filter for this user until geocoded
    const success = await updateUser(env, state.userId, {
      location: { city, country, source: "geocoded" as const },
    });
    await clearConversationState(env.KV, state.userId);
    if (success) {
      const becameComplete = await checkAndUpdateProfileComplete(
        env,
        state.userId,
      );
      const continued = await continueOnboarding(ctx, env, state.userId, lang);
      if (!continued) {
        // city/country are escaped exactly once by t() (escapeMd) for
        // parse_mode "Markdown" — do not pre-escape them here.
        await ctx.reply(
          t("conversationLocationSaved", lang, {
            city,
            country,
          }),
          { parse_mode: "Markdown", reply_markup: getMainMenuKeyboard() },
        );
        if (becameComplete) await promptPhoneVerification(ctx, env, lang);
      }
    } else {
      await ctx.reply(t("genericError", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
    }
    return true;
  }

  // Use normalized location from geocoding
  const normalizedCity =
    geo.address?.city ?? geo.address?.town ?? geo.address?.village ?? city;
  const normalizedCountry = geo.address?.country ?? country;

  const success = await updateUser(env, state.userId, {
    location: {
      city: normalizedCity,
      country: normalizedCountry,
      source: "geocoded" as const,
    },
  });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    const becameComplete = await checkAndUpdateProfileComplete(
      env,
      state.userId,
    );
    const continued = await continueOnboarding(ctx, env, state.userId, lang);
    if (!continued) {
      // Same single-escaping rule as above: t() escapes the location values.
      await ctx.reply(
        t("conversationLocationVerified", lang, {
          city: normalizedCity,
          country: normalizedCountry,
        }),
        { parse_mode: "Markdown", reply_markup: getMainMenuKeyboard() },
      );
      if (becameComplete) await promptPhoneVerification(ctx, env, lang);
    }
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleAgeRangeConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  const step = state.step ?? 0;

  // Try parsing as a full range first (e.g. "18-25")
  const rangeMatch = text.trim().match(/^(\d+)\s*[-–]\s*(\d+)$/);
  if (rangeMatch) {
    const min = parseInt(rangeMatch[1], 10);
    const max = parseInt(rangeMatch[2], 10);
    if (min < 12 || max > 80 || min > max) {
      await ctx.reply(t("ageRangeInvalid", lang));
      return true;
    }
    const success = await updateUser(env, state.userId, {
      preferences: { minAge: min, maxAge: max },
    });
    await clearConversationState(env.KV, state.userId);
    if (success) {
      await ctx.reply(
        t("ageRangeUpdated", lang, { min: String(min), max: String(max) }),
        { reply_markup: getMainMenuKeyboard() },
      );
    } else {
      await ctx.reply(t("genericError", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
    }
    return true;
  }

  // Single number input
  const singleMatch = text.trim().match(/^(\d+)$/);
  if (!singleMatch) {
    await ctx.reply(t("ageRangeInvalid", lang));
    return true;
  }
  const val = parseInt(singleMatch[1], 10);
  if (val < 12 || val > 80) {
    await ctx.reply(t("ageRangeInvalid", lang));
    return true;
  }

  if (step === 0) {
    // Min selected via text → move to max selection
    await setConversationState(env.KV, {
      userId: state.userId,
      field: "age-range",
      step: 1,
      data: { min: val },
    });
    await ctx.reply(t("ageRangeSelectMax", lang, { min: String(val) }), {
      reply_markup: getMainMenuKeyboard(),
    });
    return true;
  }

  // Step 1: max selected
  const min = (state.data?.min as number) ?? 12;
  if (val < min) {
    await ctx.reply(t("ageRangeInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, {
    preferences: { minAge: min, maxAge: val },
  });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    await ctx.reply(
      t("ageRangeUpdated", lang, { min: String(min), max: String(val) }),
      { reply_markup: getMainMenuKeyboard() },
    );
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleDistanceConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  if (!/^\d+$/.test(text.trim())) {
    await ctx.reply(t("distanceInvalid", lang));
    return true;
  }
  const distance = parseInt(text, 10);
  if (Number.isNaN(distance) || distance < 1 || distance > 500) {
    await ctx.reply(t("distanceInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, {
    preferences: { maxDistance: distance },
  });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    await ctx.reply(
      t("distanceUpdated", lang, { distance: String(distance) }),
      { reply_markup: getMainMenuKeyboard() },
    );
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

async function handleGenderPrefConversation(
  ctx: MyContext,
  env: Env,
  state: ConversationState,
  text: string,
  lang: Language,
): Promise<boolean> {
  const normalized = text
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const valid = normalized.every((g) =>
    ["male", "female", "other", "prefer_not_to_say"].includes(g),
  );
  if (!valid || normalized.length === 0) {
    await ctx.reply(t("genderPrefInvalid", lang));
    return true;
  }
  const success = await updateUser(env, state.userId, {
    preferences: { genderPreference: normalized },
  });
  await clearConversationState(env.KV, state.userId);
  if (success) {
    await ctx.reply(
      t("genderPrefUpdated", lang, { preferences: normalized.join(", ") }),
      { reply_markup: getMainMenuKeyboard() },
    );
  } else {
    await ctx.reply(t("genericError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }
  return true;
}

// --- Feedback conversation ---

export async function startFeedbackConversation(
  ctx: MyContext,
  env: Env,
): Promise<void> {
  if (!ctx.from) return;
  const userId = String(ctx.from.id);

  try {
    const user = await getUser(env, userId);
    const lang: Language = (user?.language as Language) ?? "en";

    await setConversationState(env.KV, {
      userId,
      field: "feedback",
      step: 0,
    });

    const cancelKeyboard = new Keyboard()
      .text(t("genericCancel", lang))
      .resized();
    await ctx.reply(t("feedbackPrompt", lang), {
      parse_mode: "Markdown",
      reply_markup: cancelKeyboard,
    });
  } catch (error) {
    log.error("startFeedbackConversation", "Unhandled error", undefined, error);
    await ctx.reply(t("genericError"), { reply_markup: getMainMenuKeyboard() });
  }
}

export async function handleFeedbackConversation(
  ctx: MyContext,
  env: Env,
  text: string,
  lang: Language,
): Promise<boolean> {
  if (!ctx.from) return false;
  const userId = String(ctx.from.id);
  const state = await getConversationState(env.KV, userId);
  if (!state || state.field !== "feedback") return false;

  try {
    const response = await env.API_SERVICE.fetch(
      new Request("http://api/feedback", {
        method: "POST",
        headers: apiJsonHeaders(env),
        body: JSON.stringify({ userId, message: text }),
      }),
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "unknown");
      log.error("handleFeedbackConversation", "Feedback API returned non-ok", {
        userId,
        status: response.status,
        body,
      });
      await ctx.reply(t("feedbackError", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
    } else {
      await ctx.reply(t("feedbackSubmitted", lang), {
        reply_markup: getMainMenuKeyboard(),
      });
    }
  } catch (error) {
    log.error(
      "handleFeedbackConversation",
      "Failed to submit feedback",
      { userId },
      error,
    );
    await ctx.reply(t("feedbackError", lang), {
      reply_markup: getMainMenuKeyboard(),
    });
  }

  await clearConversationState(env.KV, userId);
  return true;
}
