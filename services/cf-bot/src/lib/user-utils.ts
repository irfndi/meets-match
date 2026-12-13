import type { MyContext } from "../types.js";
import type { Env } from "../index.js";
import { ApiServiceClient, ApiError } from "../services/api-client.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import { computeDefaultPreferences } from "@meetsmatch/cf-shared/preferences";
import { track, userDims } from "./analytics.js";
import type {
  DefaultPreferenceInput,
  Preferences,
} from "@meetsmatch/cf-shared";

const log = createLogger("cf-bot");

export interface UserProfile {
  id: string;
  displayName?: string;
  username?: string;
  lastName?: string;
  bio?: string;
  age?: number;
  birthDate?: string;
  gender?: string;
  interests?: string[];
  mediaUrls?: Array<{ url: string; type: string; uploadedAt: string }>;
  location?: {
    city?: string;
    latitude?: number;
    longitude?: number;
    country?: string;
    source?: string;
  };
  preferences?: Preferences;
  isActive?: boolean;
  isSleeping?: boolean;
  isProfileComplete?: boolean;
  phoneNumber?: string;
  language?: string;
  subscriptionTier?: string;
  hiddenFromMatches?: boolean;
  mediaDeletedAt?: string;
  lastInteractionAt?: string;
  referralCode?: string;
}

export const REQUIRED_FIELDS = [
  "displayName",
  "birthDate",
  "gender",
  "bio",
  "location",
  "mediaUrls",
] as const;

export interface ProfileCompleteness {
  complete: boolean;
  missing: string[];
}

export function isPhoneVerified(user: UserProfile): boolean {
  return !!user.phoneNumber && user.phoneNumber.trim().length > 0;
}

export function getDefaultPreferences(
  user: DefaultPreferenceInput,
): Partial<Preferences> {
  return computeDefaultPreferences(user);
}

export function getProfileCompleteness(user: UserProfile): ProfileCompleteness {
  const missing: string[] = [];

  if (!user.displayName || user.displayName.trim().length === 0) {
    missing.push("displayName");
  }
  if (!user.birthDate || user.birthDate.trim().length === 0) {
    missing.push("birthDate");
  }
  if (!user.gender) {
    missing.push("gender");
  }
  if (!user.bio || user.bio.trim().length === 0) {
    missing.push("bio");
  }
  if (!user.location || (!user.location.city && !user.location.latitude)) {
    missing.push("location");
  }
  if (!user.mediaUrls || user.mediaUrls.length === 0) {
    missing.push("mediaUrls");
  }

  return { complete: missing.length === 0, missing };
}

export function getMissingFieldsDisplay(missing: string[]): string {
  const labels: Record<string, string> = {};
  labels.displayName = "👤 Name";
  labels.birthDate = "🎂 Age";
  labels.gender = "⚧ Gender";
  labels.bio = "📝 Bio";
  labels.location = "📍 Location";
  labels.interests = "🌟 Interests";
  labels.mediaUrls = "📸 Media";
  return missing.map((f) => labels[f] || f).join(", ");
}

// Re-export birthdate helpers from shared package for backwards compatibility
export { computeAgeFromBirthDate } from "@meetsmatch/cf-shared/preferences";

// parseBirthDate is kept locally because it returns an iso field not present
// in the shared computeAgeFromBirthDate helper.
const BIRTHDATE_REGEX = /^(0[1-9]|[12]\d|3[01])\.(0[1-9]|1[0-2])\.(\d{4})$/;

export function parseBirthDate(
  input: string,
): { day: number; month: number; year: number; iso: string } | null {
  const match = input.trim().match(BIRTHDATE_REGEX);
  if (!match) return null;
  const day = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const year = parseInt(match[3], 10);

  // Validate actual date
  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }

  // Validate age range (12–80)
  const now = new Date();
  let age = now.getFullYear() - year;
  const m = now.getMonth() - (month - 1);
  if (m < 0 || (m === 0 && now.getDate() < day)) {
    age--;
  }
  if (age < 12 || age > 80) return null;

  return {
    day,
    month,
    year,
    iso: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

export function isBirthdayToday(birthDate: string | undefined): boolean {
  if (!birthDate) return false;
  const d = new Date(birthDate);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

export async function ensureUserExists(
  ctx: MyContext,
  env: Env,
): Promise<{ user: UserProfile; created: boolean } | null> {
  if (!ctx.from) return null;

  const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
  const userId = String(ctx.from.id);

  // Try to fetch existing user
  try {
    const response = await client.getUser({ userId });
    if (response.user) {
      // Refresh a changed Telegram username (previously only written at
      // creation, so chat links stayed wrong forever after a rename).
      const telegramUsername = ctx.from.username ?? undefined;
      if (telegramUsername && response.user.username !== telegramUsername) {
        await client
          .updateUser({
            userId,
            user: { id: userId, username: telegramUsername },
          })
          .catch(() => {});
        return {
          user: {
            ...response.user,
            username: telegramUsername,
          } as UserProfile,
          created: false,
        };
      }
      return { user: response.user as UserProfile, created: false };
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      // Expected for new users — don't log as error
      log.info("ensureUserExists", "User not found, will create", { userId });
    } else {
      log.error(
        "ensureUserExists",
        "Failed to fetch existing user, will try create",
        { userId },
        error,
      );
    }
  }

  // Create user if not found
  try {
    const response = await client.createUser({
      user: {
        id: userId,
        username: ctx.from.username ?? undefined,
        displayName: ctx.from.first_name,
        isActive: true,
      },
    });
    track(env, "user_created", userId, userDims(response.user));
    return { user: response.user as UserProfile, created: true };
  } catch (error) {
    console.error("Failed to create user in ensureUserExists:", error);
    return null;
  }
}

export async function updateUserProfileComplete(
  env: Env,
  userId: string,
  isComplete: boolean,
): Promise<boolean> {
  try {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (env.API_SECRET) headers.set("x-api-secret", env.API_SECRET);
    const response = await env.API_SERVICE.fetch(
      new Request(`http://api/users/${userId}`, {
        method: "PUT",
        body: JSON.stringify({ user: { isProfileComplete: isComplete } }),
        headers,
      }),
    );
    return response.ok;
  } catch (error) {
    log.error(
      "updateUserProfileComplete",
      "Failed to update profile complete",
      { userId },
      error,
    );
    return false;
  }
}
