import * as Effect from "effect/Effect";
import type { D1Database } from "@cloudflare/workers-types";
import type {
  User,
  CreateUserRequest,
  GetUserRequest,
  UpdateUserRequest,
  UpdateLastActiveRequest,
  UpdateLastRemindedAtRequest,
} from "@meetsmatch/cf-shared";
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
} from "@meetsmatch/cf-shared/errors";
import { DM_BYPASS_DAILY_LIMIT } from "@meetsmatch/cf-shared/preferences";
import {
  isMediaUrlsValue,
  isStringArrayValue,
} from "@meetsmatch/cf-shared/guards";

interface UserDbRow {
  id?: string | number;
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  bio?: string | null;
  age?: number | string | null;
  birth_date?: string | null;
  gender?: string | null;
  interests?: string | null;
  media_urls?: string | null;
  location?: string | null;
  preferences?: string | null;
  is_active?: number | null;
  is_sleeping?: number | null;
  is_profile_complete?: number | null;
  phone_number?: string | null;
  language?: string | null;
  subscription_tier?: string | null;
  subscription_expires_at?: string | null;
  daily_swipes_used?: number | null;
  daily_swipes_reset_at?: string | null;
  daily_likes_used?: number | null;
  daily_likes_reset_at?: string | null;
  daily_dislikes_used?: number | null;
  daily_dislikes_reset_at?: string | null;
  daily_media_used?: number | null;
  daily_media_reset_at?: string | null;
  referral_code?: string | null;
  referred_by?: string | null;
  referral_count?: number | null;
  referral_bonus_swipes?: number | null;
  referral_bonus_granted?: number | null;
  daily_dm_bypass_used?: number | null;
  daily_dm_bypass_reset_at?: string | null;
  dm_credits?: number | null;
  hidden_from_matches?: number | null;
  media_deleted_at?: string | null;
  last_interaction_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  last_active?: string | null;
}

interface PaymentResultRow {
  dm_credits?: number | string | null;
}
interface PaymentBatchResult {
  results?: PaymentResultRow[];
}

// Decode boundaries for untrusted update payloads live in
// @meetsmatch/cf-shared/guards (isMediaUrlsValue/isStringArrayValue):
// a media item is either a plain string (backward compatibility) or an
// object with string `url` and `type` fields.

function startOfTodayIso(): string {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).toISOString();
}

function effectiveBypassUsed(row: UserDbRow): number {
  const resetAt = String(row.daily_dm_bypass_reset_at ?? "");
  if (!resetAt || resetAt < startOfTodayIso()) return 0;
  return Number(row.daily_dm_bypass_used ?? 0);
}

// Wire field (camelCase) → users column, for pushing ?fields= projections
// into SQL instead of SELECT * + JS filtering. phoneVerified is derived
// from phone_number in toUser(), so it maps to that column.
const FIELD_TO_COLUMN = {
  id: "id",
  username: "username",
  displayName: "first_name",
  lastName: "last_name",
  bio: "bio",
  age: "age",
  birthDate: "birth_date",
  gender: "gender",
  interests: "interests",
  mediaUrls: "media_urls",
  location: "location",
  preferences: "preferences",
  isActive: "is_active",
  isSleeping: "is_sleeping",
  isProfileComplete: "is_profile_complete",
  phoneNumber: "phone_number",
  phoneVerified: "phone_number",
  language: "language",
  subscriptionTier: "subscription_tier",
  subscriptionExpiresAt: "subscription_expires_at",
  dailySwipesUsed: "daily_swipes_used",
  dailySwipesResetAt: "daily_swipes_reset_at",
  dailyLikesUsed: "daily_likes_used",
  dailyLikesResetAt: "daily_likes_reset_at",
  dailyDislikesUsed: "daily_dislikes_used",
  dailyDislikesResetAt: "daily_dislikes_reset_at",
  dailyMediaUsed: "daily_media_used",
  dailyMediaResetAt: "daily_media_reset_at",
  referralCode: "referral_code",
  referredBy: "referred_by",
  referralCount: "referral_count",
  referralBonusSwipes: "referral_bonus_swipes",
  dmCredits: "dm_credits",
  hiddenFromMatches: "hidden_from_matches",
  mediaDeletedAt: "media_deleted_at",
  lastInteractionAt: "last_interaction_at",
  createdAt: "created_at",
  updatedAt: "updated_at",
  lastActive: "last_active",
} satisfies Record<string, string>;

const FIELD_COLUMN_MAP = new Map(Object.entries(FIELD_TO_COLUMN));

export class UserRepository {
  constructor(private readonly db: D1Database) {}

  getById(
    req: GetUserRequest,
  ): Effect.Effect<typeof User.Type, NotFoundError | DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        // Push ?fields= projection into SQL: most callers read 1-3 fields
        // (e.g. language on every bot message) and previously paid a full
        // SELECT * (~1.5 kB row) for them.
        let columns = "*";
        if (req.fields && req.fields.length > 0) {
          const cols = new Set<string>(["id"]);
          for (const field of req.fields) {
            const column = FIELD_COLUMN_MAP.get(field);
            if (column) cols.add(column);
          }
          columns = [...cols].join(", ");
        }
        const result = await this.db
          .prepare(`SELECT ${columns} FROM users WHERE id = ?`)
          .bind(req.userId)
          .first();
        if (!result) {
          throw new NotFoundError("User", req.userId);
        }
        return this.toUser(result);
      },
      catch: (error) => {
        if (error instanceof NotFoundError) return error;
        return new DatabaseError("getById", error);
      },
    });
  }

  create(
    req: CreateUserRequest,
  ): Effect.Effect<typeof User.Type, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        const user = req.user;
        let age = user.age ?? null;
        if (age == null && user.birthDate) {
          const birthDate = new Date(user.birthDate);
          if (!Number.isNaN(birthDate.getTime())) {
            const now = new Date();
            age = now.getFullYear() - birthDate.getFullYear();
            const monthDelta = now.getMonth() - birthDate.getMonth();
            if (
              monthDelta < 0 ||
              (monthDelta === 0 && now.getDate() < birthDate.getDate())
            ) {
              age--;
            }
          }
        }
        const existing = await this.db
          .prepare("SELECT id FROM users WHERE id = ?")
          .bind(user.id)
          .first();
        if (existing) {
          return user;
        }
        // Mint a referral code at creation so every user is shareable
        // from minute one (previously codes only existed after opening
        // the referral screen, and the in-queue prompt showed "N/A").
        let referralCode: string | null = null;
        for (let attempt = 0; attempt < 5 && !referralCode; attempt++) {
          const candidate = Math.random()
            .toString(36)
            .substring(2, 8)
            .toUpperCase();
          const clash = await this.db
            .prepare("SELECT id FROM users WHERE referral_code = ?")
            .bind(candidate)
            .first();
          if (!clash) referralCode = candidate;
        }
        await this.db
          .prepare(
            `INSERT INTO users (id, username, first_name, last_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_sleeping, is_profile_complete, phone_number, language, last_active, referral_code)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            user.id,
            user.username ?? null,
            user.displayName ?? "User",
            user.lastName ?? null,
            user.bio ?? null,
            age,
            user.birthDate ?? null,
            user.gender ?? null,
            JSON.stringify(user.interests ?? []),
            JSON.stringify(user.mediaUrls ?? []),
            JSON.stringify(user.location ?? {}),
            JSON.stringify(user.preferences ?? {}),
            (user.isActive ?? true) ? 1 : 0,
            (user.isSleeping ?? false) ? 1 : 0,
            (user.isProfileComplete ?? false) ? 1 : 0,
            user.phoneNumber ?? null,
            user.language ?? "en",
            user.lastActive ?? new Date().toISOString(),
            referralCode,
          )
          .run();
        return user;
      },
      catch: (error) => new DatabaseError("create", error),
    });
  }

  update(
    req: UpdateUserRequest,
  ): Effect.Effect<
    typeof User.Type,
    NotFoundError | DatabaseError | ValidationError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const user = req.user;
        // Validate updateMask before building the Set: a non-array value
        // (e.g. an object) would throw inside `new Set`, and a string would
        // silently produce a per-character mask. Require an array of strings.
        let maskSet: Set<string> | undefined;
        if (req.updateMask !== undefined) {
          if (!isStringArrayValue(req.updateMask)) {
            throw new ValidationError(
              "updateMask",
              "updateMask must be an array of strings",
            );
          }
          maskSet = new Set(req.updateMask);
        }

        // Entitlement fields (subscription tier/expiry, DM credits,
        // referral counters, daily quotas) are deliberately NOT writable
        // through this generic update — they change only via their
        // dedicated payment/referral methods. Previously listing them in
        // a caller-supplied updateMask was enough to mint premium.
        const shouldWrite = (field: string): boolean =>
          maskSet ? maskSet.has(field) : true;

        // Ensure user exists (upsert — create if missing)
        const existing = await this.db
          .prepare("SELECT id FROM users WHERE id = ?")
          .bind(req.userId)
          .first();
        if (!existing) {
          await this.db
            .prepare(`INSERT INTO users (id, first_name) VALUES (?, ?)`)
            .bind(req.userId, user.displayName ?? "User")
            .run();
        }

        const fields: string[] = [];
        const values: unknown[] = [];

        if (user.username !== undefined && shouldWrite("username")) {
          fields.push("username = ?");
          values.push(user.username);
        }
        if (user.displayName !== undefined && shouldWrite("displayName")) {
          fields.push("first_name = ?");
          values.push(user.displayName);
        }
        if (user.lastName !== undefined && shouldWrite("lastName")) {
          fields.push("last_name = ?");
          values.push(user.lastName);
        }
        if (user.bio !== undefined && shouldWrite("bio")) {
          fields.push("bio = ?");
          values.push(user.bio);
        }
        if (user.birthDate !== undefined && shouldWrite("birthDate")) {
          fields.push("birth_date = ?");
          values.push(user.birthDate);
          // Auto-compute age from birth_date
          const birthDate = new Date(user.birthDate);
          if (!Number.isNaN(birthDate.getTime())) {
            const now = new Date();
            let age = now.getFullYear() - birthDate.getFullYear();
            const m = now.getMonth() - birthDate.getMonth();
            if (m < 0 || (m === 0 && now.getDate() < birthDate.getDate())) {
              age--;
            }
            fields.push("age = ?");
            values.push(age);
          }
        }
        if (user.age !== undefined && shouldWrite("age")) {
          fields.push("age = ?");
          values.push(user.age);
        }
        if (user.gender !== undefined && shouldWrite("gender")) {
          fields.push("gender = ?");
          values.push(user.gender);
        }
        if (user.interests !== undefined && shouldWrite("interests")) {
          fields.push("interests = ?");
          values.push(JSON.stringify(user.interests));
        }
        if (user.mediaUrls !== undefined && shouldWrite("mediaUrls")) {
          // Accept the same shape addMedia stores / toUser returns
          // ({ url, type, uploadedAt }) plus plain strings for backward
          // compatibility with older stored data. Decoded at the boundary
          // by isMediaUrlsValue (cf-shared/guards).
          if (!isMediaUrlsValue(user.mediaUrls)) {
            throw new ValidationError(
              "mediaUrls",
              "mediaUrls must be an array of strings or media objects",
            );
          }
          fields.push("media_urls = ?");
          values.push(JSON.stringify(user.mediaUrls));
        }
        if (user.location !== undefined && shouldWrite("location")) {
          fields.push("location = ?");
          values.push(JSON.stringify(user.location));
        }
        if (user.preferences !== undefined && shouldWrite("preferences")) {
          const existingPrefsRow = await this.db
            .prepare("SELECT preferences FROM users WHERE id = ?")
            .bind(req.userId)
            .first<{ preferences: string }>();
          let existingPrefs: NonNullable<typeof user.preferences> = {};
          if (existingPrefsRow?.preferences) {
            try {
              existingPrefs = JSON.parse(existingPrefsRow.preferences);
            } catch {
              existingPrefs = {};
            }
          }
          const merged = { ...existingPrefs, ...user.preferences };
          fields.push("preferences = ?");
          values.push(JSON.stringify(merged));
        }
        if (user.isActive !== undefined && shouldWrite("isActive")) {
          fields.push("is_active = ?");
          values.push(user.isActive ? 1 : 0);
        }
        if (user.isSleeping !== undefined && shouldWrite("isSleeping")) {
          fields.push("is_sleeping = ?");
          values.push(user.isSleeping ? 1 : 0);
        }
        if (
          user.isProfileComplete !== undefined &&
          shouldWrite("isProfileComplete")
        ) {
          fields.push("is_profile_complete = ?");
          values.push(user.isProfileComplete ? 1 : 0);
        }
        if (user.phoneNumber !== undefined && shouldWrite("phoneNumber")) {
          fields.push("phone_number = ?");
          values.push(user.phoneNumber);
        }
        if (user.language !== undefined && shouldWrite("language")) {
          fields.push("language = ?");
          values.push(user.language);
        }

        if (fields.length === 0) {
          return user;
        }

        fields.push("updated_at = CURRENT_TIMESTAMP");
        values.push(req.userId);

        await this.db
          .prepare(`UPDATE users SET ${fields.join(", ")} WHERE id = ?`)
          .bind(...values)
          .run();

        const result = await this.db
          .prepare("SELECT * FROM users WHERE id = ?")
          .bind(req.userId)
          .first();

        if (!result) {
          throw new NotFoundError("User", req.userId);
        }

        // Grant the deferred referral bonus exactly once when the
        // referred user reaches profile-complete (see applyReferral).
        const resultRow = result as UserDbRow;
        if (
          Number(resultRow.is_profile_complete ?? 0) === 1 &&
          resultRow.referred_by &&
          Number(resultRow.referral_bonus_granted ?? 0) === 0
        ) {
          const granted = await this.db
            .prepare(
              "UPDATE users SET referral_bonus_swipes = referral_bonus_swipes + 5, referral_bonus_granted = 1 WHERE id = ? AND referral_bonus_granted = 0",
            )
            .bind(req.userId)
            .run();
          if (
            ((granted as { meta?: { changes?: number } }).meta?.changes ??
              0) === 1
          ) {
            await this.db
              .prepare(
                "UPDATE users SET referral_count = referral_count + 1, referral_bonus_swipes = referral_bonus_swipes + 5 WHERE id = ?",
              )
              .bind(String(resultRow.referred_by))
              .run();
          }
        }

        return this.toUser(result);
      },
      catch: (error) => {
        if (error instanceof NotFoundError) return error;
        if (error instanceof ValidationError) return error;
        return new DatabaseError("update", error);
      },
    });
  }

  updateLastActive(
    req: UpdateLastActiveRequest,
  ): Effect.Effect<boolean, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        // Activity also unhides profiles the cleanup job hid for
        // inactivity — previously nothing ever cleared the flag, so a
        // returning user stayed invisible to everyone else forever.
        // One D1 batch (single transactional RTT) instead of two
        // sequential round trips on this every-interaction hot path.
        await this.db.batch([
          this.db
            .prepare(
              "UPDATE users SET last_active = CURRENT_TIMESTAMP, hidden_from_matches = 0 WHERE id = ?",
            )
            .bind(req.userId),
          this.db
            .prepare(
              "INSERT OR IGNORE INTO user_activity_days (user_id, day) VALUES (?, DATE('now'))",
            )
            .bind(req.userId),
        ]);
        return true;
      },
      catch: (error) => new DatabaseError("updateLastActive", error),
    });
  }

  updateLastRemindedAt(
    req: UpdateLastRemindedAtRequest,
  ): Effect.Effect<boolean, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        await this.db
          .prepare(
            "UPDATE users SET last_reminded_at = CURRENT_TIMESTAMP WHERE id = ?",
          )
          .bind(req.userId)
          .run();
        return true;
      },
      catch: (error) => new DatabaseError("updateLastRemindedAt", error),
    });
  }

  getSwipeStatus(
    userId: string,
  ): Effect.Effect<
    { remaining: number; total: number; tier: string; resetAt: string },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_swipes_used, daily_swipes_reset_at, referral_bonus_swipes FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let used = Number((row as UserDbRow).daily_swipes_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_swipes_reset_at ?? "");
        const bonus = Number((row as UserDbRow).referral_bonus_swipes ?? 0);

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        if (!resetAt || resetAt < today) {
          used = 0;
          resetAt = today;
          await this.db
            .prepare(
              "UPDATE users SET daily_swipes_used = 0, daily_swipes_reset_at = ? WHERE id = ?",
            )
            .bind(today, userId)
            .run();
        }

        const baseLimit =
          tier === "premium" || tier === "premium_plus" ? 9999 : 10;
        const total = baseLimit + bonus;
        const remaining = Math.max(0, total - used);

        return { remaining, total, tier, resetAt };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getSwipeStatus", error),
    });
  }

  recordSwipe(
    userId: string,
  ): Effect.Effect<
    { remaining: number; total: number },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_swipes_used, daily_swipes_reset_at, referral_bonus_swipes FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let used = Number((row as UserDbRow).daily_swipes_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_swipes_reset_at ?? "");
        const bonus = Number((row as UserDbRow).referral_bonus_swipes ?? 0);

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        if (!resetAt || resetAt < today) {
          used = 0;
          resetAt = today;
        }

        const baseLimit =
          tier === "premium" || tier === "premium_plus" ? 9999 : 10;
        const total = baseLimit + bonus;

        if (used >= total) {
          return { remaining: 0, total };
        }

        used++;
        await this.db
          .prepare(
            "UPDATE users SET daily_swipes_used = ?, daily_swipes_reset_at = ? WHERE id = ?",
          )
          .bind(used, resetAt, userId)
          .run();
        return { remaining: total - used, total };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("recordSwipe", error),
    });
  }

  getInteractionStatus(userId: string): Effect.Effect<
    {
      likesRemaining: number;
      likesTotal: number;
      dislikesRemaining: number;
      dislikesTotal: number;
      tier: string;
      resetAt: string;
    },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_likes_used, daily_likes_reset_at, daily_dislikes_used, daily_dislikes_reset_at, referral_bonus_swipes FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let likesUsed = Number((row as UserDbRow).daily_likes_used ?? 0);
        let dislikesUsed = Number((row as UserDbRow).daily_dislikes_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_likes_reset_at ?? "");
        let dislikesResetAt = String(
          (row as UserDbRow).daily_dislikes_reset_at ?? "",
        );
        const bonus = Number((row as UserDbRow).referral_bonus_swipes ?? 0);

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        let needsUpdate = false;
        if (!resetAt || resetAt < today) {
          likesUsed = 0;
          resetAt = today;
          needsUpdate = true;
        }
        if (!dislikesResetAt || dislikesResetAt < today) {
          dislikesUsed = 0;
          dislikesResetAt = today;
          needsUpdate = true;
        }
        if (needsUpdate) {
          await this.db
            .prepare(
              "UPDATE users SET daily_likes_used = ?, daily_dislikes_used = ?, daily_likes_reset_at = ?, daily_dislikes_reset_at = ? WHERE id = ?",
            )
            .bind(likesUsed, dislikesUsed, resetAt, dislikesResetAt, userId)
            .run();
        }

        const isPremium = tier === "premium" || tier === "premium_plus";
        const likesTotal = isPremium ? 9999 : 15 + bonus;
        const dislikesTotal = isPremium ? 9999 : 35 + bonus;
        return {
          likesRemaining: Math.max(0, likesTotal - likesUsed),
          likesTotal,
          dislikesRemaining: Math.max(0, dislikesTotal - dislikesUsed),
          dislikesTotal,
          tier,
          resetAt,
        };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getInteractionStatus", error),
    });
  }

  recordLike(
    userId: string,
  ): Effect.Effect<
    { remaining: number; total: number },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_likes_used, daily_likes_reset_at, referral_bonus_swipes FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let used = Number((row as UserDbRow).daily_likes_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_likes_reset_at ?? "");
        const bonus = Number((row as UserDbRow).referral_bonus_swipes ?? 0);

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        if (!resetAt || resetAt < today) {
          used = 0;
          resetAt = today;
        }

        const total =
          tier === "premium" || tier === "premium_plus" ? 9999 : 15 + bonus;
        if (used >= total) {
          return { remaining: 0, total };
        }

        used++;
        await this.db
          .prepare(
            "UPDATE users SET daily_likes_used = ?, daily_likes_reset_at = ? WHERE id = ?",
          )
          .bind(used, resetAt, userId)
          .run();
        return { remaining: total - used, total };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("recordLike", error),
    });
  }

  recordDislike(
    userId: string,
  ): Effect.Effect<
    { remaining: number; total: number },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_dislikes_used, daily_dislikes_reset_at, referral_bonus_swipes FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let used = Number((row as UserDbRow).daily_dislikes_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_dislikes_reset_at ?? "");
        const bonus = Number((row as UserDbRow).referral_bonus_swipes ?? 0);

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        if (!resetAt || resetAt < today) {
          used = 0;
          resetAt = today;
        }

        const total =
          tier === "premium" || tier === "premium_plus" ? 9999 : 35 + bonus;
        if (used >= total) {
          return { remaining: 0, total };
        }

        used++;
        await this.db
          .prepare(
            "UPDATE users SET daily_dislikes_used = ?, daily_dislikes_reset_at = ? WHERE id = ?",
          )
          .bind(used, resetAt, userId)
          .run();
        return { remaining: total - used, total };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("recordDislike", error),
    });
  }

  getOrCreateReferralCode(
    userId: string,
  ): Effect.Effect<string, DatabaseError | NotFoundError, never> {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare("SELECT referral_code FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        let code = String((row as UserDbRow).referral_code ?? "");
        if (!code) {
          code = Math.random().toString(36).substring(2, 8).toUpperCase();
          await this.db
            .prepare("UPDATE users SET referral_code = ? WHERE id = ?")
            .bind(code, userId)
            .run();
        }
        return code;
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getOrCreateReferralCode", error),
    });
  }

  applyReferral(
    userId: string,
    code: string,
  ): Effect.Effect<
    { success: boolean; message: string },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        if (!code || code.length < 4)
          return { success: false, message: "Invalid referral code." };

        const selfRow = await this.db
          .prepare("SELECT referral_code, referred_by FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!selfRow) throw new NotFoundError("User", userId);
        const selfCode = String((selfRow as UserDbRow).referral_code ?? "");
        const alreadyReferred = (selfRow as UserDbRow).referred_by as
          | string
          | null;

        if (selfCode === code)
          return {
            success: false,
            message: "You cannot use your own referral code.",
          };
        if (alreadyReferred)
          return {
            success: false,
            message: "You have already used a referral code.",
          };

        const referrerRow = await this.db
          .prepare("SELECT id FROM users WHERE referral_code = ?")
          .bind(code)
          .first();
        if (!referrerRow)
          return { success: false, message: "Referral code not found." };

        const referrerId = String((referrerRow as UserDbRow).id);

        // Record the referral only — the +5 bonuses are granted when
        // this user completes their profile (see update()), matching
        // the user-facing copy and preventing bare-account farming.
        await this.db
          .prepare("UPDATE users SET referred_by = ? WHERE id = ?")
          .bind(referrerId, userId)
          .run();

        return {
          success: true,
          message:
            "Referral applied! Complete your profile and you'll both get +5 bonus likes & dislikes.",
        };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("applyReferral", error),
    });
  }

  getDMStatus(userId: string): Effect.Effect<
    {
      canSendDM: boolean;
      tier: string;
      dmCredits: number;
      dmBypassRemaining?: number;
    },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used, daily_dm_bypass_reset_at FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);
        const dbRow = row as UserDbRow;
        const tier = this.effectiveTier(dbRow);
        const dmCredits = Number(dbRow.dm_credits ?? 0);
        const dmBypassRemaining =
          tier === "premium_plus"
            ? Math.max(0, DM_BYPASS_DAILY_LIMIT - effectiveBypassUsed(dbRow))
            : undefined;
        const canSendDM =
          tier === "premium" ||
          (tier === "premium_plus" &&
            ((dmBypassRemaining ?? 0) > 0 || dmCredits > 0)) ||
          dmCredits > 0;
        return { canSendDM, tier, dmCredits, dmBypassRemaining };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getDMStatus", error),
    });
  }

  useDMCredit(
    userId: string,
  ): Effect.Effect<
    { success: boolean; dmCredits: number; dmBypassRemaining?: number },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used, daily_dm_bypass_reset_at FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);
        const dbRow = row as UserDbRow;
        const tier = this.effectiveTier(dbRow);
        let dmCredits = Number(dbRow.dm_credits ?? 0);

        if (tier === "premium") {
          return { success: true, dmCredits };
        }
        if (tier === "premium_plus") {
          const used = effectiveBypassUsed(dbRow);
          const remaining = Math.max(0, DM_BYPASS_DAILY_LIMIT - used);
          if (remaining > 0) {
            await this.db
              .prepare(
                "UPDATE users SET daily_dm_bypass_used = ?, daily_dm_bypass_reset_at = ? WHERE id = ?",
              )
              .bind(used + 1, startOfTodayIso(), userId)
              .run();
            return {
              success: true,
              dmCredits,
              dmBypassRemaining: remaining - 1,
            };
          }
          if (dmCredits <= 0) {
            return { success: false, dmCredits, dmBypassRemaining: 0 };
          }
          dmCredits--;
          await this.db
            .prepare("UPDATE users SET dm_credits = ? WHERE id = ?")
            .bind(dmCredits, userId)
            .run();
          return { success: true, dmCredits, dmBypassRemaining: 0 };
        }
        if (dmCredits <= 0) {
          return { success: false, dmCredits };
        }
        dmCredits--;
        await this.db
          .prepare("UPDATE users SET dm_credits = ? WHERE id = ?")
          .bind(dmCredits, userId)
          .run();
        return { success: true, dmCredits };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("useDMCredit", error),
    });
  }

  /**
   * Atomically claim a Telegram payment charge and add DM credits in a single
   * D1 batch. The entitlement UPDATE is gated on the charge not yet being
   * claimed (`NOT EXISTS`), and the claim is recorded with `INSERT OR IGNORE`
   * on the unique `charge_id`, so a replayed `successful_payment` delivery
   * with the same charge id cannot double-grant. Because both run in one
   * transaction, a failed mutation rolls back the claim and a retry may
   * re-attempt the grant. `granted` reflects whether the entitlement row was
   * actually updated.
   */
  grantDMCredits(
    userId: string,
    amount: number,
    chargeId: string,
  ): Effect.Effect<
    { granted: boolean; dmCredits: number },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare("SELECT id FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const results = await this.db.batch([
          this.db
            .prepare(
              `UPDATE users SET dm_credits = dm_credits + ?
               WHERE id = ? AND NOT EXISTS (
                 SELECT 1 FROM payment_charges WHERE charge_id = ?
               )`,
            )
            .bind(amount, userId, chargeId),
          this.db
            .prepare(
              `INSERT OR IGNORE INTO payment_charges (user_id, charge_id, kind)
               VALUES (?, ?, 'dm_credit')`,
            )
            .bind(userId, chargeId),
          this.db
            .prepare("SELECT dm_credits FROM users WHERE id = ?")
            .bind(userId),
        ]);

        const granted =
          ((results[0] as { meta?: { changes?: number } }).meta?.changes ??
            0) === 1;
        const dmCredits = Number(
          (results[2] as PaymentBatchResult).results?.[0]?.dm_credits ?? 0,
        );
        return { granted, dmCredits };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("grantDMCredits", error),
    });
  }

  /**
   * Atomically claim a Telegram payment charge and apply a premium
   * subscription in a single D1 batch, mirroring `grantDMCredits`. Used by
   * both the self-purchase premium flow and the gift-premium flow (which
   * passes `kind: 'gift_premium'`). A replayed webhook delivery with the same
   * charge id is ignored (`granted: false`) without downgrading or extending
   * the subscription twice. `granted` reflects whether the entitlement row was
   * actually updated.
   */
  grantPremium(
    userId: string,
    tier: string,
    expiresAt: string,
    chargeId: string,
    kind: "premium" | "gift_premium" = "premium",
  ): Effect.Effect<{ granted: boolean }, DatabaseError | NotFoundError, never> {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT id, subscription_tier, subscription_expires_at FROM users WHERE id = ?",
          )
          .bind(userId)
          .first<UserDbRow>();
        if (!row) throw new NotFoundError("User", userId);

        // Never downgrade or shorten an active subscription: a stale
        // premium invoice paid while premium_plus is active must not
        // strip the higher tier, and renewals extend from the later
        // of the current expiry and the requested one.
        const rank = (t: string): number =>
          t === "premium_plus" ? 2 : t === "premium" ? 1 : 0;
        const now = Date.now();
        const existingExpiryMs = row.subscription_expires_at
          ? Date.parse(String(row.subscription_expires_at))
          : Number.NaN;
        const existingActive =
          !Number.isNaN(existingExpiryMs) && existingExpiryMs > now;
        const existingTier = existingActive
          ? String(row.subscription_tier ?? "free")
          : "free";
        const effectiveTier =
          rank(existingTier) > rank(tier) ? existingTier : tier;
        const requestedExpiryMs = Date.parse(expiresAt);
        const effectiveExpiryMs = Math.max(
          existingActive ? existingExpiryMs : 0,
          Number.isNaN(requestedExpiryMs) ? 0 : requestedExpiryMs,
        );
        const effectiveExpiresAt = new Date(effectiveExpiryMs).toISOString();

        const results = await this.db.batch([
          this.db
            .prepare(
              `UPDATE users SET subscription_tier = ?, subscription_expires_at = ?
               WHERE id = ? AND NOT EXISTS (
                 SELECT 1 FROM payment_charges WHERE charge_id = ?
               )`,
            )
            .bind(effectiveTier, effectiveExpiresAt, userId, chargeId),
          this.db
            .prepare(
              `INSERT OR IGNORE INTO payment_charges (user_id, charge_id, kind)
               VALUES (?, ?, ?)`,
            )
            .bind(userId, chargeId, kind),
        ]);

        const granted =
          ((results[0] as { meta?: { changes?: number } }).meta?.changes ??
            0) === 1;
        return { granted };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("grantPremium", error),
    });
  }

  // Lazy expiry: an expired subscription reads as free everywhere,
  // not only after the daily downgrade cron runs.
  private effectiveTier(row: UserDbRow): string {
    const expiresAt = row.subscription_expires_at;
    if (expiresAt && Date.parse(String(expiresAt)) <= Date.now()) {
      return "free";
    }
    return String(row.subscription_tier ?? "free");
  }

  /**
   * Atomically claim a Telegram charge id for an ordinary gift payment.
   * Ordinary gifts previously had no claim, so a replayed
   * successful_payment delivery re-sent the gift notifications.
   * `granted` is false when the charge was already claimed.
   */
  claimGiftCharge(
    userId: string,
    chargeId: string,
  ): Effect.Effect<{ granted: boolean }, DatabaseError | NotFoundError, never> {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare("SELECT id FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);
        const results = await this.db.batch([
          this.db
            .prepare(
              `INSERT OR IGNORE INTO payment_charges (user_id, charge_id, kind)
               VALUES (?, ?, 'gift')`,
            )
            .bind(userId, chargeId),
        ]);
        const granted =
          ((results[0] as { meta?: { changes?: number } }).meta?.changes ??
            0) === 1;
        return { granted };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("claimGiftCharge", error),
    });
  }

  private toUser(row: UserDbRow): typeof User.Type {
    return {
      id: String(row.id),
      username: row.username ? String(row.username) : undefined,
      displayName: row.first_name ? String(row.first_name) : undefined,
      lastName: row.last_name ? String(row.last_name) : undefined,
      bio: row.bio ? String(row.bio) : undefined,
      age: row.age ? Number(row.age) : undefined,
      birthDate: row.birth_date ? String(row.birth_date) : undefined,
      gender: row.gender
        ? (String(
            row.gender,
          ) as typeof import("@meetsmatch/cf-shared").Gender.Type)
        : undefined,
      interests: row.interests ? JSON.parse(String(row.interests)) : [],
      mediaUrls: row.media_urls
        ? JSON.parse(String(row.media_urls))
        : undefined,
      location: row.location ? JSON.parse(String(row.location)) : undefined,
      preferences: row.preferences ? JSON.parse(String(row.preferences)) : {},
      isActive: row.is_active != null ? Number(row.is_active) === 1 : true,
      isSleeping:
        row.is_sleeping != null ? Number(row.is_sleeping) === 1 : false,
      isProfileComplete:
        row.is_profile_complete != null
          ? Number(row.is_profile_complete) === 1
          : false,
      phoneNumber: row.phone_number ? String(row.phone_number) : undefined,
      phoneVerified: row.phone_number ? true : undefined,
      language: row.language ? String(row.language) : undefined,
      subscriptionTier: row.subscription_tier
        ? String(row.subscription_tier)
        : undefined,
      subscriptionExpiresAt: row.subscription_expires_at
        ? String(row.subscription_expires_at)
        : undefined,
      dailySwipesUsed:
        row.daily_swipes_used != null
          ? Number(row.daily_swipes_used)
          : undefined,
      dailySwipesResetAt: row.daily_swipes_reset_at
        ? String(row.daily_swipes_reset_at)
        : undefined,
      dailyLikesUsed:
        row.daily_likes_used != null ? Number(row.daily_likes_used) : undefined,
      dailyLikesResetAt: row.daily_likes_reset_at
        ? String(row.daily_likes_reset_at)
        : undefined,
      dailyDislikesUsed:
        row.daily_dislikes_used != null
          ? Number(row.daily_dislikes_used)
          : undefined,
      dailyDislikesResetAt: row.daily_dislikes_reset_at
        ? String(row.daily_dislikes_reset_at)
        : undefined,
      dailyMediaUsed:
        row.daily_media_used != null ? Number(row.daily_media_used) : undefined,
      dailyMediaResetAt: row.daily_media_reset_at
        ? String(row.daily_media_reset_at)
        : undefined,
      referralCode: row.referral_code ? String(row.referral_code) : undefined,
      referredBy: row.referred_by ? String(row.referred_by) : undefined,
      referralCount:
        row.referral_count != null ? Number(row.referral_count) : undefined,
      referralBonusSwipes:
        row.referral_bonus_swipes != null
          ? Number(row.referral_bonus_swipes)
          : undefined,
      dmCredits: row.dm_credits != null ? Number(row.dm_credits) : undefined,
      hiddenFromMatches:
        row.hidden_from_matches != null
          ? Number(row.hidden_from_matches) === 1
          : undefined,
      mediaDeletedAt: row.media_deleted_at
        ? String(row.media_deleted_at)
        : undefined,
      lastInteractionAt: row.last_interaction_at
        ? String(row.last_interaction_at)
        : undefined,
      createdAt: row.created_at ? String(row.created_at) : undefined,
      updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      lastActive: row.last_active ? String(row.last_active) : undefined,
    };
  }

  getMediaUploadStatus(
    userId: string,
  ): Effect.Effect<
    { remaining: number; total: number; tier: string },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_media_used, daily_media_reset_at FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let used = Number((row as UserDbRow).daily_media_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_media_reset_at ?? "");

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        if (!resetAt || resetAt < today) {
          used = 0;
          resetAt = today;
          await this.db
            .prepare(
              "UPDATE users SET daily_media_used = 0, daily_media_reset_at = ? WHERE id = ?",
            )
            .bind(resetAt, userId)
            .run();
        }

        let total = 10;
        if (tier === "premium") total = 50;
        else if (tier === "premium_plus") total = 9999;
        return { remaining: Math.max(0, total - used), total, tier };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getMediaUploadStatus", error),
    });
  }

  recordMediaUpload(
    userId: string,
  ): Effect.Effect<
    { remaining: number; total: number },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare(
            "SELECT subscription_tier, subscription_expires_at, daily_media_used, daily_media_reset_at FROM users WHERE id = ?",
          )
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);

        const tier = this.effectiveTier(row as UserDbRow);
        let used = Number((row as UserDbRow).daily_media_used ?? 0);
        let resetAt = String((row as UserDbRow).daily_media_reset_at ?? "");

        const now = new Date();
        const today = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
        ).toISOString();

        if (!resetAt || resetAt < today) {
          used = 0;
          resetAt = today;
        }

        let total = 10;
        if (tier === "premium") total = 50;
        else if (tier === "premium_plus") total = 9999;
        if (used >= total) {
          return { remaining: 0, total };
        }

        used++;
        await this.db
          .prepare(
            "UPDATE users SET daily_media_used = ?, daily_media_reset_at = ? WHERE id = ?",
          )
          .bind(used, resetAt, userId)
          .run();
        return { remaining: total - used, total };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("recordMediaUpload", error),
    });
  }

  getMedia(
    userId: string,
  ): Effect.Effect<
    Array<{ url: string; type: string; uploadedAt: string }>,
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare("SELECT media_urls FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);
        const media = (row as UserDbRow).media_urls;
        return media
          ? (JSON.parse(String(media)) as Array<{
              url: string;
              type: string;
              uploadedAt: string;
            }>)
          : [];
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getMedia", error),
    });
  }

  addMedia(
    userId: string,
    mediaItem: { url: string; type: string; uploadedAt: string },
  ): Effect.Effect<
    { mediaUrls: Array<{ url: string; type: string; uploadedAt: string }> },
    DatabaseError | NotFoundError | ValidationError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare("SELECT media_urls FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);
        const current = (row as UserDbRow).media_urls;
        const mediaUrls: Array<{
          url: string;
          type: string;
          uploadedAt: string;
        }> = current ? JSON.parse(String(current)) : [];
        if (mediaUrls.length >= 3)
          throw new ValidationError(
            "mediaUrls",
            "Maximum 3 media items allowed",
          );
        mediaUrls.push(mediaItem);
        await this.db
          .prepare("UPDATE users SET media_urls = ? WHERE id = ?")
          .bind(JSON.stringify(mediaUrls), userId)
          .run();
        return { mediaUrls };
      },
      catch: (error) =>
        error instanceof NotFoundError || error instanceof ValidationError
          ? error
          : new DatabaseError("addMedia", error),
    });
  }

  removeMedia(
    userId: string,
    url: string,
  ): Effect.Effect<
    { mediaUrls: Array<{ url: string; type: string; uploadedAt: string }> },
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const row = await this.db
          .prepare("SELECT media_urls FROM users WHERE id = ?")
          .bind(userId)
          .first();
        if (!row) throw new NotFoundError("User", userId);
        const current = (row as UserDbRow).media_urls;
        const mediaUrls: Array<{
          url: string;
          type: string;
          uploadedAt: string;
        }> = current ? JSON.parse(String(current)) : [];
        const filtered = mediaUrls.filter((m) => m.url !== url);
        // Deleting the last media must clear completeness in the same
        // write, or cf-api eligibility (DB flag only) keeps showing a
        // media-less profile that bot-side completeness rejects.
        if (filtered.length === 0) {
          await this.db
            .prepare(
              "UPDATE users SET media_urls = ?, is_profile_complete = 0 WHERE id = ?",
            )
            .bind(JSON.stringify(filtered), userId)
            .run();
        } else {
          await this.db
            .prepare("UPDATE users SET media_urls = ? WHERE id = ?")
            .bind(JSON.stringify(filtered), userId)
            .run();
        }
        return { mediaUrls: filtered };
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("removeMedia", error),
    });
  }

  updateLastInteraction(
    userId: string,
  ): Effect.Effect<boolean, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        await this.db
          .prepare(
            "UPDATE users SET last_interaction_at = CURRENT_TIMESTAMP WHERE id = ?",
          )
          .bind(userId)
          .run();
        return true;
      },
      catch: (error) => new DatabaseError("updateLastInteraction", error),
    });
  }

  hideFromMatches(
    userId: string,
  ): Effect.Effect<boolean, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        await this.db
          .prepare("UPDATE users SET hidden_from_matches = 1 WHERE id = ?")
          .bind(userId)
          .run();
        return true;
      },
      catch: (error) => new DatabaseError("hideFromMatches", error),
    });
  }

  restoreProfile(userId: string): Effect.Effect<boolean, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        // Recompute completeness from the row instead of blindly setting
        // it: a restored profile with no media must not become matchable.
        const row = await this.db
          .prepare(
            "SELECT first_name, birth_date, gender, bio, location, media_urls FROM users WHERE id = ?",
          )
          .bind(userId)
          .first<UserDbRow>();
        let complete = 0;
        if (row) {
          const media: unknown = row.media_urls
            ? JSON.parse(String(row.media_urls))
            : [];
          complete =
            row.first_name &&
            row.birth_date &&
            row.gender &&
            row.bio &&
            row.location &&
            Array.isArray(media) &&
            media.length > 0
              ? 1
              : 0;
        }
        await this.db
          .prepare(
            "UPDATE users SET hidden_from_matches = 0, media_deleted_at = NULL, is_profile_complete = ? WHERE id = ?",
          )
          .bind(complete, userId)
          .run();
        return true;
      },
      catch: (error) => new DatabaseError("restoreProfile", error),
    });
  }

  clearMediaAndMarkIncomplete(
    userId: string,
  ): Effect.Effect<boolean, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        await this.db
          .prepare(
            "UPDATE users SET media_urls = '[]', media_deleted_at = CURRENT_TIMESTAMP, is_profile_complete = 0 WHERE id = ?",
          )
          .bind(userId)
          .run();
        return true;
      },
      catch: (error) => new DatabaseError("clearMediaAndMarkIncomplete", error),
    });
  }

  downgradeExpiredSubscriptions(): Effect.Effect<number, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        const now = new Date().toISOString();
        const result = await this.db
          .prepare(
            "UPDATE users SET subscription_tier = 'free', subscription_expires_at = NULL WHERE subscription_expires_at IS NOT NULL AND subscription_expires_at < ?",
          )
          .bind(now)
          .run();
        return Number(result.meta?.changes ?? 0);
      },
      catch: (error) =>
        new DatabaseError("downgradeExpiredSubscriptions", error),
    });
  }
}
