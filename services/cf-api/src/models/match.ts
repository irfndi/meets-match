import { Effect } from "effect";
import type { D1Database } from "@cloudflare/workers-types";
import {
  Match,
  MatchStatus,
  MatchAction,
  User,
  type Preferences,
  type CreateMatchRequest,
  type GetMatchRequest,
  type GetMatchListRequest,
  type LikeMatchRequest,
  type DislikeMatchRequest,
  type SkipMatchRequest,
  type GetPotentialMatchesRequest,
  haversineDistanceKm,
} from "@meetsmatch/cf-shared";
import {
  NotFoundError,
  DatabaseError,
  ValidationError,
  computeDefaultPreferences,
} from "@meetsmatch/cf-shared";
interface MatchDbRow {
  id?: string;
  user1_id?: string;
  user2_id?: string;
  status?: string;
  score?: string | null;
  created_at?: string;
  updated_at?: string;
  matched_at?: string | null;
  user1_action?: string;
  user2_action?: string;
  match_status?: string;
  match_updated_at?: string;
  viewed_at?: string | null;
  like_message?: string | null;
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  bio?: string | null;
  age?: number | string | null;
  birth_date?: string | null;
  gender?: string | null;
  phone_number?: string | null;
  interests?: string | null;
  media_urls?: string | null;
  location?: string | null;
  preferences?: string | null;
  is_active?: number | null;
  is_sleeping?: number | null;
  subscription_tier?: string | null;
  is_profile_complete?: number | null;
}

import { UserRepository } from "./user.js";
import { BlockRepository } from "./block.js";

/** Leaf D1 helpers for Effect.gen composition (see queue.ts pattern). */
function dbFirst(
  db: D1Database,
  op: string,
  sql: string,
  ...params: unknown[]
): Effect.Effect<MatchDbRow | null, DatabaseError, never> {
  return Effect.tryPromise({
    try: async () => {
      const row = await db
        .prepare(sql)
        .bind(...params)
        .first<MatchDbRow>();
      return row ?? null;
    },
    catch: (error) => new DatabaseError(op, error),
  });
}

function dbRun(
  db: D1Database,
  op: string,
  sql: string,
  ...params: unknown[]
): Effect.Effect<void, DatabaseError, never> {
  return Effect.tryPromise({
    try: async () => {
      await db
        .prepare(sql)
        .bind(...params)
        .run();
    },
    catch: (error) => new DatabaseError(op, error),
  });
}

/**
 * Parse a SQLite CURRENT_TIMESTAMP string as UTC.
 * SQLite stores timestamps as 'YYYY-MM-DD HH:MM:SS' (no 'T' or 'Z'),
 * which Date.parse treats as local time. Adding 'T' and 'Z' forces UTC.
 * Also handles ISO 8601 strings that already contain 'T' or 'Z'.
 */
function parseSqliteTimestamp(ts: string): number {
  if (ts.includes("T") || ts.endsWith("Z")) {
    return Date.parse(ts);
  }
  return Date.parse(ts.replace(" ", "T") + "Z");
}

export class MatchRepository {
  constructor(
    private readonly db: D1Database,
    private readonly userRepo?: UserRepository,
    private readonly blockRepo?: BlockRepository,
  ) {}

  getById(
    req: GetMatchRequest,
    requesterId?: string,
  ): Effect.Effect<typeof Match.Type, NotFoundError | DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        let sql = "SELECT * FROM matches WHERE id = ?";
        const values: unknown[] = [req.matchId];
        // When a requester is known, restrict to matches they participate in
        // to prevent IDOR reads of other users' matches.
        if (requesterId) {
          sql += " AND (user1_id = ? OR user2_id = ?)";
          values.push(requesterId, requesterId);
        }
        const result = await this.db
          .prepare(sql)
          .bind(...values)
          .first();
        if (!result) throw new NotFoundError("Match", req.matchId);
        return this.toMatch(result);
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getById", error),
    });
  }

  getList(
    req: GetMatchListRequest,
  ): Effect.Effect<Array<typeof Match.Type>, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        let sql = "SELECT * FROM matches WHERE user1_id = ? OR user2_id = ?";
        const values = [req.userId, req.userId];
        if (req.status) {
          sql += " AND status = ?";
          values.push(req.status);
        }
        // Blocked pairs never list, even for pre-block MATCHED rows.
        sql += ` AND NOT EXISTS (
          SELECT 1 FROM blocks b
          WHERE (b.blocker_id = ? AND b.blocked_id = CASE WHEN user1_id = ? THEN user2_id ELSE user1_id END)
             OR (b.blocker_id = CASE WHEN user1_id = ? THEN user2_id ELSE user1_id END AND b.blocked_id = ?)
        )`;
        values.push(req.userId, req.userId, req.userId, req.userId);
        sql += " ORDER BY created_at DESC";
        if (req.limit) {
          sql += " LIMIT ?";
          values.push(String(req.limit));
        }
        if (req.offset) {
          sql += " OFFSET ?";
          values.push(String(req.offset));
        }
        const { results } = await this.db
          .prepare(sql)
          .bind(...values)
          .all();
        return (results ?? []).map((r) => this.toMatch(r as MatchDbRow));
      },
      catch: (error) => new DatabaseError("getList", error),
    });
  }

  // BR: joined list for the bot matches page — one IN query for all
  // other users instead of one full getUser round-trip (and ~1.7 kB
  // response) per match on the client.
  getListWithOthers(
    req: GetMatchListRequest,
  ): Effect.Effect<
    Array<{ match: typeof Match.Type; other: typeof User.Type | null }>,
    DatabaseError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const matches = await Effect.runPromise(this.getList(req));
        if (matches.length === 0) return [];
        const otherIds = matches.map((m) =>
          m.user1Id === req.userId ? m.user2Id : m.user1Id,
        );
        const placeholders = otherIds.map(() => "?").join(",");
        const { results } = await this.db
          .prepare(
            `SELECT id, username, first_name, last_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_sleeping, subscription_tier, is_profile_complete
             FROM users WHERE id IN (${placeholders})`,
          )
          .bind(...otherIds)
          .all();
        const byId = new Map<string, typeof User.Type>();
        for (const row of results ?? []) {
          const user = this.rowToUser(row as MatchDbRow);
          byId.set(user.id, user);
        }
        return matches.map((match) => ({
          match,
          other:
            byId.get(
              match.user1Id === req.userId ? match.user2Id : match.user1Id,
            ) ?? null,
        }));
      },
      catch: (error) =>
        error instanceof DatabaseError
          ? error
          : new DatabaseError("getListWithOthers", error),
    });
  }

  create(
    req: CreateMatchRequest,
  ): Effect.Effect<typeof Match.Type, DatabaseError | ValidationError, never> {
    const db = this.db;
    const blockRepo = this.blockRepo;
    const toMatch = (row: MatchDbRow) => this.toMatch(row);
    return Effect.gen(function* () {
      // Normalize pair ordering to prevent duplicates
      const [u1, u2] = [req.user1Id, req.user2Id].sort();

      // TOCTOU: this pre-check is not atomic with the INSERT below — a
      // block created between the check and the write could slip through.
      // Folding the no-block condition into the SQL would require schema
      // changes, so the pre-check is kept as the established pattern.
      if (blockRepo) {
        const blocked = yield* blockRepo
          .isBlocked({ userId: u1, otherUserId: u2 })
          .pipe(Effect.mapError((e) => new DatabaseError("create", e)));
        if (blocked) {
          return yield* Effect.fail(
            new ValidationError(
              "blocked",
              "Cannot interact with a blocked user",
            ),
          );
        }
      }

      // Check if match already exists
      const existing = yield* dbFirst(
        db,
        "create",
        "SELECT * FROM matches WHERE user1_id = ? AND user2_id = ?",
        u1,
        u2,
      );
      if (existing) {
        return toMatch(existing);
      }

      const id = crypto.randomUUID();
      yield* dbRun(
        db,
        "create",
        `INSERT INTO matches (id, user1_id, user2_id, status, score, created_at, updated_at, matched_at, user1_action, user2_action)
         VALUES (?, ?, ?, 'pending', '{}', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, NULL, 'none', 'none')`,
        id,
        u1,
        u2,
      );
      return {
        id,
        user1Id: u1,
        user2Id: u2,
        status: "PENDING" as const,
      } as typeof Match.Type;
    });
  }

  like(
    req: LikeMatchRequest & { message?: { text?: string; mediaUrl?: string } },
  ): Effect.Effect<
    { isMutual: boolean; match: typeof Match.Type },
    NotFoundError | DatabaseError | ValidationError,
    never
  > {
    const db = this.db;
    const blockRepo = this.blockRepo;
    const userRepo = this.userRepo;
    const toMatch = (row: MatchDbRow) => this.toMatch(row);
    return Effect.gen(function* () {
      const match = yield* dbFirst(
        db,
        "like",
        "SELECT * FROM matches WHERE id = ?",
        req.matchId,
      );
      if (!match) {
        return yield* Effect.fail(new NotFoundError("Match", req.matchId));
      }

      const row = toMatch(match);
      if (req.userId !== row.user1Id && req.userId !== row.user2Id) {
        return yield* Effect.fail(
          new ValidationError("userId", "User is not part of this match"),
        );
      }
      const isUser1 = row.user1Id === req.userId;
      const actionCol = isUser1 ? "user1_action" : "user2_action";
      const otherAction = isUser1 ? row.user2Action : row.user1Action;

      // TOCTOU: pre-check is not atomic with the UPDATE below; a block
      // created in between could slip through. Atomic SQL would require
      // schema changes, so the pre-check is kept as the established pattern.
      if (blockRepo) {
        const otherId = isUser1 ? row.user2Id : row.user1Id;
        const blocked = yield* blockRepo
          .isBlocked({ userId: req.userId, otherUserId: otherId })
          .pipe(Effect.mapError((e) => new DatabaseError("like", e)));
        if (blocked) {
          return yield* Effect.fail(
            new ValidationError(
              "blocked",
              "Cannot interact with a blocked user",
            ),
          );
        }
      }

      // Daily-limit enforcement server-side (bot pre-check is bypassable
      // via stale cards/direct API calls). Mirrors the blockRepo
      // optional-dependency pattern when userRepo is present.
      if (userRepo) {
        const status = yield* userRepo
          .getInteractionStatus(req.userId)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (status?.tier === "free" && status.likesRemaining <= 0) {
          return yield* Effect.fail(
            new ValidationError("likesRemaining", "Daily like limit reached"),
          );
        }
      }

      // Build update fields
      const updates: string[] = [`${actionCol} = 'like'`];
      const values: unknown[] = [];

      if (req.message && (req.message.text || req.message.mediaUrl)) {
        updates.push("like_message = ?");
        values.push(
          JSON.stringify({
            fromUserId: req.userId,
            text: req.message.text ?? null,
            mediaUrl: req.message.mediaUrl ?? null,
            createdAt: new Date().toISOString(),
          }),
        );
      }

      updates.push("updated_at = CURRENT_TIMESTAMP");
      values.push(req.matchId);

      yield* dbRun(
        db,
        "like",
        `UPDATE matches SET ${updates.join(", ")} WHERE id = ?`,
        ...values,
      );

      const isMutual = otherAction === "LIKE";
      if (isMutual) {
        yield* dbRun(
          db,
          "like",
          "UPDATE matches SET status = 'matched', matched_at = CURRENT_TIMESTAMP WHERE id = ?",
          req.matchId,
        );
      }

      const updated = yield* dbFirst(
        db,
        "like",
        "SELECT * FROM matches WHERE id = ?",
        req.matchId,
      );
      if (!updated) {
        return yield* Effect.fail(
          new DatabaseError("like", new Error("match vanished after update")),
        );
      }
      return { isMutual, match: toMatch(updated) };
    });
  }

  dislike(
    req: DislikeMatchRequest,
  ): Effect.Effect<
    typeof Match.Type,
    NotFoundError | DatabaseError | ValidationError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const match = await this.db
          .prepare("SELECT * FROM matches WHERE id = ?")
          .bind(req.matchId)
          .first();
        if (!match) throw new NotFoundError("Match", req.matchId);
        const row = this.toMatch(match);
        if (req.userId !== row.user1Id && req.userId !== row.user2Id) {
          throw new ValidationError("userId", "User is not part of this match");
        }
        const isUser1 = row.user1Id === req.userId;
        const actionCol = isUser1 ? "user1_action" : "user2_action";
        // TOCTOU: pre-check is not atomic with the UPDATE below; a block
        // created in between could slip through. Atomic SQL would require
        // schema changes, so the pre-check is kept as the established pattern.
        if (this.blockRepo) {
          const otherId = isUser1 ? row.user2Id : row.user1Id;
          const blocked = await Effect.runPromise(
            this.blockRepo.isBlocked({
              userId: req.userId,
              otherUserId: otherId,
            }),
          );
          if (blocked) {
            throw new ValidationError(
              "blocked",
              "Cannot interact with a blocked user",
            );
          }
        }
        if (this.userRepo) {
          const status = await Effect.runPromise(
            this.userRepo.getInteractionStatus(req.userId),
          ).catch(() => null);
          if (status?.tier === "free" && status.dislikesRemaining <= 0) {
            throw new ValidationError(
              "dislikesRemaining",
              "Daily dislike limit reached",
            );
          }
        }
        await this.db
          .prepare(
            `UPDATE matches SET ${actionCol} = 'dislike', status = 'rejected', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          )
          .bind(req.matchId)
          .run();
        const updated = await this.db
          .prepare("SELECT * FROM matches WHERE id = ?")
          .bind(req.matchId)
          .first();
        return this.toMatch(updated!);
      },
      catch: (error) =>
        error instanceof NotFoundError || error instanceof ValidationError
          ? error
          : new DatabaseError("dislike", error),
    });
  }

  skip(
    req: SkipMatchRequest,
  ): Effect.Effect<
    typeof Match.Type,
    NotFoundError | DatabaseError | ValidationError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const match = await this.db
          .prepare("SELECT * FROM matches WHERE id = ?")
          .bind(req.matchId)
          .first();
        if (!match) throw new NotFoundError("Match", req.matchId);
        const row = this.toMatch(match);
        if (req.userId !== row.user1Id && req.userId !== row.user2Id) {
          throw new ValidationError("userId", "User is not part of this match");
        }
        const isUser1 = row.user1Id === req.userId;
        const actionCol = isUser1 ? "user1_action" : "user2_action";
        // TOCTOU: pre-check is not atomic with the UPDATE below; a block
        // created in between could slip through. Atomic SQL would require
        // schema changes, so the pre-check is kept as the established pattern.
        if (this.blockRepo) {
          const otherId = isUser1 ? row.user2Id : row.user1Id;
          const blocked = await Effect.runPromise(
            this.blockRepo.isBlocked({
              userId: req.userId,
              otherUserId: otherId,
            }),
          );
          if (blocked) {
            throw new ValidationError(
              "blocked",
              "Cannot interact with a blocked user",
            );
          }
        }
        // Skip is a premium perk (bot keyboard hides it for free users,
        // but the API must not trust that display-only gate).
        if (this.userRepo) {
          const status = await Effect.runPromise(
            this.userRepo.getInteractionStatus(req.userId),
          ).catch(() => null);
          if (status?.tier === "free") {
            throw new ValidationError("tier", "Skip requires Premium");
          }
        }
        await this.db
          .prepare(
            `UPDATE matches SET ${actionCol} = 'skip', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          )
          .bind(req.matchId)
          .run();
        const updated = await this.db
          .prepare("SELECT * FROM matches WHERE id = ?")
          .bind(req.matchId)
          .first();
        return this.toMatch(updated!);
      },
      catch: (error) =>
        error instanceof NotFoundError || error instanceof ValidationError
          ? error
          : new DatabaseError("skip", error),
    });
  }

  undo(req: {
    matchId: string;
    userId: string;
  }): Effect.Effect<
    { restored: boolean; match: typeof Match.Type },
    NotFoundError | DatabaseError | ValidationError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const match = await this.db
          .prepare("SELECT * FROM matches WHERE id = ?")
          .bind(req.matchId)
          .first();
        if (!match) throw new NotFoundError("Match", req.matchId);
        const row = this.toMatch(match);
        if (req.userId !== row.user1Id && req.userId !== row.user2Id) {
          throw new ValidationError("userId", "User is not part of this match");
        }
        const isUser1 = row.user1Id === req.userId;
        const actionCol = isUser1 ? "user1_action" : "user2_action";
        const myAction = isUser1 ? row.user1Action : row.user2Action;

        // TOCTOU: pre-check is not atomic with the UPDATE below; a block
        // created in between could slip through. Atomic SQL would require
        // schema changes, so the pre-check is kept as the established pattern.
        if (this.blockRepo) {
          const otherId = isUser1 ? row.user2Id : row.user1Id;
          const blocked = await Effect.runPromise(
            this.blockRepo.isBlocked({
              userId: req.userId,
              otherUserId: otherId,
            }),
          );
          if (blocked) {
            throw new ValidationError(
              "blocked",
              "Cannot interact with a blocked user",
            );
          }
        }

        // Only allow undo if there was a recent action (like, dislike, skip)
        if (!myAction || myAction === "NONE") {
          return { restored: false, match: row };
        }

        // Undo is premium-only and window-bound server-side (the bot
        // has enforced both, but direct API calls bypassed them).
        // Enforced when the interaction status can be loaded (always
        // true in prod, where the actor is a match participant).
        if (this.userRepo) {
          const status = await Effect.runPromise(
            this.userRepo.getInteractionStatus(req.userId),
          ).catch(() => null);
          if (status) {
            if (status.tier === "free") {
              throw new ValidationError("tier", "Undo requires Premium");
            }
            const updatedAtMs = row.updatedAt
              ? parseSqliteTimestamp(row.updatedAt)
              : Number.NaN;
            if (
              !Number.isNaN(updatedAtMs) &&
              Date.now() - updatedAtMs > 60 * 60 * 1000
            ) {
              throw new ValidationError("undo", "Undo window expired");
            }
          }
        }

        // Revert the user's action back to 'none'
        // If it was a mutual match, we also need to revert the match status
        const otherAction = isUser1 ? row.user2Action : row.user1Action;
        const wasMutual = myAction === "LIKE" && otherAction === "LIKE";

        if (wasMutual) {
          // Revert from matched back to pending
          await this.db
            .prepare(
              `UPDATE matches SET ${actionCol} = 'none', status = 'pending', matched_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            )
            .bind(req.matchId)
            .run();
        } else {
          // If my action caused a rejection, revert status back to pending too
          const wasRejection = myAction === "DISLIKE";
          if (wasRejection) {
            await this.db
              .prepare(
                `UPDATE matches SET ${actionCol} = 'none', status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
              )
              .bind(req.matchId)
              .run();
          } else {
            await this.db
              .prepare(
                `UPDATE matches SET ${actionCol} = 'none', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
              )
              .bind(req.matchId)
              .run();
          }
        }

        // Refund the daily quota the undone action consumed.
        if (myAction === "LIKE") {
          await this.db
            .prepare(
              "UPDATE users SET daily_likes_used = MAX(0, daily_likes_used - 1) WHERE id = ?",
            )
            .bind(req.userId)
            .run();
        } else if (myAction === "DISLIKE") {
          await this.db
            .prepare(
              "UPDATE users SET daily_dislikes_used = MAX(0, daily_dislikes_used - 1) WHERE id = ?",
            )
            .bind(req.userId)
            .run();
        }

        const updated = await this.db
          .prepare("SELECT * FROM matches WHERE id = ?")
          .bind(req.matchId)
          .first();
        return { restored: true, match: this.toMatch(updated!) };
      },
      catch: (error) =>
        error instanceof NotFoundError || error instanceof ValidationError
          ? error
          : new DatabaseError("undo", error),
    });
  }

  getPotentialMatches(
    req: GetPotentialMatchesRequest & { relaxFilters?: boolean },
  ): Effect.Effect<
    Array<typeof User.Type>,
    DatabaseError | NotFoundError,
    never
  > {
    return Effect.tryPromise({
      try: async () => {
        const limit = req.limit ?? 10;
        const relaxFilters = req.relaxFilters ?? false;
        if (!this.userRepo)
          throw new Error("UserRepository required for getPotentialMatches");

        // 1. Get current user
        const currentUser = await Effect.runPromise(
          this.userRepo.getById({ userId: req.userId }),
        );

        // Check eligibility
        if (!currentUser.isActive || !currentUser.isProfileComplete) {
          return [];
        }

        let prefs: Preferences = currentUser.preferences ?? {};

        // Compute default preferences for new users who haven't set any.
        // This ensures gender filtering is always applied even if the bot-side
        // default-preference save failed or hasn't run yet.
        const hasGenderPref =
          Array.isArray(prefs.genderPreference) &&
          prefs.genderPreference.length > 0;
        if (!hasGenderPref && currentUser.gender) {
          const defaults = computeDefaultPreferences({
            age: currentUser.age ?? undefined,
            birthDate: currentUser.birthDate ?? undefined,
            gender: currentUser.gender,
          });
          // Apply defaults field-by-field to preserve type safety and avoid
          // overwriting existing non-empty preference values.
          if (defaults.genderPreference != null) {
            prefs = { ...prefs, genderPreference: defaults.genderPreference };
          }
          if (prefs.minAge == null && defaults.minAge != null) {
            prefs = { ...prefs, minAge: defaults.minAge };
          }
          if (prefs.maxAge == null && defaults.maxAge != null) {
            prefs = { ...prefs, maxAge: defaults.maxAge };
          }
          if (prefs.maxDistance == null && defaults.maxDistance != null) {
            prefs = { ...prefs, maxDistance: defaults.maxDistance };
          }
        }

        // 2. Build query for candidates including interacted profiles for cooldown/re-engagement
        // We fetch more candidates to allow filtering and variety
        const fetchLimit = limit * 10;
        let sql = `
          SELECT
            u.id, u.username, u.first_name, u.last_name, u.bio, u.age, u.gender, u.phone_number,
            u.interests, u.media_urls, u.location, u.preferences, u.subscription_tier,
            u.is_active, u.is_profile_complete,
            m.user1_id, m.user2_id,
            m.status as match_status,
            m.user1_action, m.user2_action,
            m.updated_at as match_updated_at,
            m.matched_at,
            pv.viewed_at
          FROM users u
          LEFT JOIN matches m ON (
            (m.user1_id = u.id AND m.user2_id = ?) OR
            (m.user2_id = u.id AND m.user1_id = ?)
          )
          LEFT JOIN profile_views pv ON (pv.viewer_id = ? AND pv.viewed_id = u.id)
          WHERE u.id != ? AND u.is_active = 1 AND u.is_profile_complete = 1 AND u.hidden_from_matches = 0
        `;
        const values: unknown[] = [
          currentUser.id,
          currentUser.id,
          currentUser.id,
          currentUser.id,
        ];

        // Exclude blocked users (both directions)
        sql += ` AND NOT EXISTS (
          SELECT 1 FROM blocks b
          WHERE (b.blocker_id = ? AND b.blocked_id = u.id)
             OR (b.blocker_id = u.id AND b.blocked_id = ?)
        )`;
        values.push(currentUser.id, currentUser.id);

        // Exclude profiles where current user already liked (pending) UNLESS the like is stale (>30 days)
        // Include mutual matches for recycling (handled in JS scoring)
        // Include rejected for cooldown (handled in JS)
        sql += ` AND (
          m.id IS NULL
          OR (
            m.status = 'pending' AND NOT (
              (
                (m.user1_id = ? AND m.user1_action = 'like' AND m.user2_action = 'none')
                OR
                (m.user2_id = ? AND m.user2_action = 'like' AND m.user1_action = 'none')
              )
              AND (m.updated_at > datetime('now', '-30 days'))
            )
          )
          OR (
            m.status = 'matched' AND (
              (m.user1_id = ? AND m.user1_action = 'like' AND m.user2_action = 'like')
              OR
              (m.user2_id = ? AND m.user2_action = 'like' AND m.user1_action = 'like')
            )
          )
          OR m.status = 'rejected'
        )`;
        values.push(
          currentUser.id,
          currentUser.id,
          currentUser.id,
          currentUser.id,
        );

        // Apply preference filters.
        // Gender preference is always enforced (never relaxed).
        // Age/distance: strict uses exact prefs; soft relax widens by ±3 years / ×2 distance.
        const minAge =
          prefs?.minAge && prefs.minAge > 0 ? prefs.minAge : undefined;
        const maxAge =
          prefs?.maxAge && prefs.maxAge > 0 ? prefs.maxAge : undefined;
        if (minAge !== undefined) {
          const effectiveMin = relaxFilters ? Math.max(12, minAge - 3) : minAge;
          sql += " AND u.age >= ?";
          values.push(effectiveMin);
        }
        if (maxAge !== undefined) {
          const effectiveMax = relaxFilters ? Math.min(80, maxAge + 3) : maxAge;
          sql += " AND u.age <= ?";
          values.push(effectiveMax);
        }
        if (prefs?.genderPreference && prefs.genderPreference.length > 0) {
          const placeholders = prefs.genderPreference.map(() => "?").join(",");
          sql += ` AND u.gender IN (${placeholders})`;
          values.push(...prefs.genderPreference);
        }

        sql += ` LIMIT ${fetchLimit}`;

        const { results } = await this.db
          .prepare(sql)
          .bind(...values)
          .all();
        const rows = (results ?? []) as Array<MatchDbRow>;

        // 3. Filter and score candidates
        const nowTime = Date.now();

        const currentUserInterestsSet =
          currentUser.interests && currentUser.interests.length > 0
            ? new Set(currentUser.interests)
            : undefined;

        const scored = rows
          .map((row) => {
            // Wait to parse full candidate user until after strict filters pass.
            // In a large candidate pool, parsing interests, media_urls, etc.
            // for every candidate is a huge performance hit.

            const matchStatus = row.match_status
              ? String(row.match_status)
              : null;
            const user1Action = row.user1_action
              ? String(row.user1_action).toUpperCase()
              : null;
            const user2Action = row.user2_action
              ? String(row.user2_action).toUpperCase()
              : null;
            const matchUpdatedAt = row.match_updated_at
              ? String(row.match_updated_at)
              : null;
            const matchedAt = row.matched_at ? String(row.matched_at) : null;
            const viewedAt = row.viewed_at ? String(row.viewed_at) : null;

            // Defer timestamp parsing until actually needed in cooldown checks.
            // matchUpdatedTime is used in 4 cooldown/expiry branches and is
            // memoized via lazy `let` init on first use (avoids closure
            // allocation overhead in the hot per-row `.map`). matchedTime and
            // viewedTime are only used in a single branch each, so they are
            // parsed inline at the use site.
            let matchUpdatedTime: number | null | undefined;

            // Determine current user's action in this match
            // Use String() to avoid type mismatch (D1 may return numbers for numeric IDs)
            const isUser1InMatch =
              String(row.user1_id ?? "") === currentUser.id;
            const myAction = isUser1InMatch ? user1Action : user2Action;
            const otherAction = isUser1InMatch ? user2Action : user1Action;

            // --- Quick Parse Minimal Candidate Data (deferred) ---
            // Defer JSON.parse of candidateLocation to when the current user's
            // location is valid for distance checks. candidatePrefs is deferred
            // to inside the `if (!relaxFilters)` bidirectional preference block
            // (only used in strict mode for filtering). Both values are also
            // reused below in `rowToUser` to avoid double-parsing.
            let candidateLocation: typeof User.Type.location;

            // --- Precompute Distance ---
            let precomputedDistance: number | undefined;
            const loc1 = currentUser.location;
            if (
              loc1 &&
              loc1.latitude != null &&
              loc1.longitude != null &&
              loc1.source !== "geocoded" &&
              row.location
            ) {
              const loc2 = JSON.parse(String(row.location));
              candidateLocation = loc2;
              if (
                loc2 &&
                loc2.latitude != null &&
                loc2.longitude != null &&
                loc2.source !== "geocoded"
              ) {
                precomputedDistance = haversine(
                  loc1.latitude,
                  loc1.longitude,
                  loc2.latitude,
                  loc2.longitude,
                );
              }
            }

            // --- Bidirectional preference check ---
            // In strict mode: hard-filter candidates whose preferences don't
            // include the current user. In relaxed mode: skip these checks so
            // small user bases still surface matches.
            let candidatePrefs: typeof User.Type.preferences | undefined;
            if (!relaxFilters) {
              candidatePrefs =
                (row.preferences
                  ? JSON.parse(String(row.preferences))
                  : null) || {};
              if (
                candidatePrefs?.genderPreference &&
                candidatePrefs.genderPreference.length > 0 &&
                currentUser.gender
              ) {
                if (
                  !candidatePrefs.genderPreference.includes(currentUser.gender)
                ) {
                  return null;
                }
              }
              if (
                candidatePrefs?.minAge != null &&
                candidatePrefs?.maxAge != null &&
                currentUser.age != null
              ) {
                if (
                  currentUser.age < candidatePrefs.minAge ||
                  currentUser.age > candidatePrefs.maxAge
                ) {
                  return null;
                }
              }
              // Distance from candidate's perspective
              // Skip when either user has geocoded (imprecise) coordinates.
              if (
                precomputedDistance !== undefined &&
                candidatePrefs?.maxDistance
              ) {
                if (precomputedDistance > candidatePrefs.maxDistance)
                  return null;
              }
            }

            // --- Current user's distance hard constraint ---
            // Skip when either user has geocoded (imprecise) coordinates.
            if (precomputedDistance !== undefined && prefs?.maxDistance) {
              const effectiveMaxDist = relaxFilters
                ? Math.min(500, prefs.maxDistance * 2)
                : prefs.maxDistance;
              if (precomputedDistance > effectiveMaxDist) return null;
            }

            // --- Cooldown filtering ---

            // Dislike cooldown: 3 days hard exclusion
            if (
              matchStatus === "rejected" &&
              myAction === "DISLIKE" &&
              matchUpdatedAt
            ) {
              const cooldownMs = 3 * 24 * 60 * 60 * 1000; // 3 days
              if (matchUpdatedTime === undefined) {
                matchUpdatedTime = matchUpdatedAt
                  ? parseSqliteTimestamp(matchUpdatedAt)
                  : null;
              }
              if (
                matchUpdatedTime !== null &&
                nowTime - matchUpdatedTime < cooldownMs
              ) {
                return null;
              }
            }

            // Skip cooldown: 6 hours, BUT bypass if the other user liked us
            if (myAction === "SKIP" && matchUpdatedAt) {
              if (otherAction !== "LIKE") {
                const cooldownMs = 6 * 60 * 60 * 1000; // 6 hours
                if (matchUpdatedTime === undefined) {
                  matchUpdatedTime = matchUpdatedAt
                    ? parseSqliteTimestamp(matchUpdatedAt)
                    : null;
                }
                if (
                  matchUpdatedTime !== null &&
                  nowTime - matchUpdatedTime < cooldownMs
                ) {
                  return null;
                }
              }
            }

            // Pending like expiration: exclude fresh pending likes (<30 days)
            // This is also handled in SQL, but added here as defensive fallback
            if (
              matchStatus === "pending" &&
              myAction === "LIKE" &&
              otherAction === "NONE" &&
              matchUpdatedAt
            ) {
              const expireMs = 30 * 24 * 60 * 60 * 1000; // 30 days
              if (matchUpdatedTime === undefined) {
                matchUpdatedTime = matchUpdatedAt
                  ? parseSqliteTimestamp(matchUpdatedAt)
                  : null;
              }
              if (
                matchUpdatedTime !== null &&
                nowTime - matchUpdatedTime < expireMs
              ) {
                return null;
              }
            }

            // All hard constraints passed. Now we can fully parse the candidate row
            // for scoring purposes (which needs interests, tier, etc.)
            // Pass the pre-parsed `candidateLocation` and `candidatePrefs` to
            // avoid re-parsing inside `rowToUser` (Sourcery review concern).
            const candidate = this.rowToUser(row, {
              location: candidateLocation,
              preferences:
                candidatePrefs ??
                ((row.preferences
                  ? JSON.parse(String(row.preferences))
                  : null) ||
                  {}),
              mediaUrls: [], // Deferred for performance
            });

            // --- Calculate base score ---
            let baseScore = calculateMatchScore(currentUser, candidate, {
              precomputedDistance,
              user1InterestsSet: currentUserInterestsSet,
            }).total;

            // Variety: penalize recently shown profiles
            if (viewedAt) {
              const viewedTime = parseSqliteTimestamp(viewedAt);
              if (viewedTime !== null) {
                const hoursSinceViewed =
                  (nowTime - viewedTime) / (1000 * 60 * 60);
                if (hoursSinceViewed < 24) {
                  baseScore *= 0.1; // Heavily penalize profiles shown in last 24h
                } else if (hoursSinceViewed < 72) {
                  baseScore *= 0.5;
                }
              }
            }

            // Matched recycling: recent matches deprioritized, old matches normalize
            if (matchStatus === "matched" && matchedAt) {
              const matchedTime = parseSqliteTimestamp(matchedAt);
              if (matchedTime !== null) {
                const daysSinceMatched =
                  (nowTime - matchedTime) / (1000 * 60 * 60 * 24);
                if (daysSinceMatched < 14) {
                  baseScore *= 0.05; // Very low priority for fresh matches
                } else if (daysSinceMatched < 30) {
                  baseScore *= 0.3; // Medium priority for 14-30 day matches
                } // >30 days: normal priority (allow rematch)
              }
            }

            // Disliked after cooldown: lower priority, normalizes after 14 days
            if (matchStatus === "rejected" && myAction === "DISLIKE") {
              if (matchUpdatedTime === undefined) {
                matchUpdatedTime = matchUpdatedAt
                  ? parseSqliteTimestamp(matchUpdatedAt)
                  : null;
              }
              const daysSinceDislike =
                matchUpdatedTime !== null
                  ? (nowTime - matchUpdatedTime) / (1000 * 60 * 60 * 24)
                  : 999;
              if (daysSinceDislike < 14) {
                baseScore *= 0.3;
              } // 14-30 days stays at 0.3, >30 normalizes
            }

            // Skip with incoming like: slight penalty but still visible
            if (myAction === "SKIP" && otherAction === "LIKE") {
              baseScore *= 0.8;
            }

            // Premium boost: higher base random range for paid tiers
            const candidateTier = candidate.subscriptionTier ?? "free";
            let randomFactor: number;
            if (candidateTier === "premium_plus") {
              randomFactor = 1.0 + Math.random() * 0.3; // 1.0 - 1.3 (up to +30%)
            } else if (candidateTier === "premium") {
              randomFactor = 0.85 + Math.random() * 0.3; // 0.85 - 1.15 (up to +15%)
            } else {
              randomFactor = 0.7 + Math.random() * 0.3; // 0.7 - 1.0 (base)
            }
            baseScore *= randomFactor;

            return { user: candidate, score: baseScore, row };
          })
          .filter(
            (
              s,
            ): s is {
              user: typeof User.Type;
              score: number;
              row: MatchDbRow;
            } => s !== null,
          );

        // 4. Sort by score descending
        scored.sort((a, b) => b.score - a.score);

        // 5. Return top limit
        const selected = scored.slice(0, limit);

        // 6. Record profile views (batched for efficiency)
        if (selected.length > 0) {
          const statements = selected.map((s) =>
            this.db
              .prepare(
                `INSERT INTO profile_views (viewer_id, viewed_id, viewed_at)
               VALUES (?, ?, CURRENT_TIMESTAMP)
               ON CONFLICT(viewer_id, viewed_id) DO UPDATE SET viewed_at = CURRENT_TIMESTAMP`,
              )
              .bind(currentUser.id, s.user.id),
          );
          await this.db.batch(statements);
        }

        return selected.map((s) => {
          if (s.row.media_urls) {
            return {
              ...s.user,
              mediaUrls: JSON.parse(String(s.row.media_urls)) || [],
            };
          }
          return s.user;
        });
      },
      catch: (error) =>
        error instanceof NotFoundError
          ? error
          : new DatabaseError("getPotentialMatches", error),
    });
  }

  getPendingLikes(req: {
    userId: string;
  }): Effect.Effect<Array<typeof User.Type>, DatabaseError, never> {
    return Effect.tryPromise({
      try: async () => {
        // Find users who liked the current user but current user hasn't responded
        // Exclude blocked users (both directions)
        const { results } = await this.db
          .prepare(
            `
          SELECT u.id, u.username, u.first_name, u.last_name, u.bio, u.age, u.gender, u.phone_number,
                 u.interests, u.media_urls, u.location, u.preferences,
                 u.is_active, u.is_profile_complete
          FROM matches m
          JOIN users u ON (
            (m.user1_id = u.id AND m.user2_id = ?) OR
            (m.user2_id = u.id AND m.user1_id = ?)
          )
          WHERE m.status = 'pending'
            AND (
              (m.user1_id = ? AND m.user2_action = 'like' AND m.user1_action = 'none') OR
              (m.user2_id = ? AND m.user1_action = 'like' AND m.user2_action = 'none')
            )
            AND NOT EXISTS (
              SELECT 1 FROM blocks b
              WHERE (b.blocker_id = ? AND b.blocked_id = u.id)
                 OR (b.blocker_id = u.id AND b.blocked_id = ?)
            )
          ORDER BY m.updated_at DESC
        `,
          )
          .bind(
            req.userId,
            req.userId,
            req.userId,
            req.userId,
            req.userId,
            req.userId,
          )
          .all();

        return (results ?? []).map((r) => this.rowToUser(r as MatchDbRow));
      },
      catch: (error) => new DatabaseError("getPendingLikes", error),
    });
  }

  private toMatch(row: MatchDbRow): typeof Match.Type {
    return {
      id: String(row.id),
      user1Id: String(row.user1_id),
      user2Id: String(row.user2_id),
      status: String(row.status).toUpperCase() as typeof MatchStatus.Type,
      score: row.score ? JSON.parse(String(row.score)) : undefined,
      createdAt: row.created_at ? String(row.created_at) : undefined,
      updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      matchedAt: row.matched_at ? String(row.matched_at) : undefined,
      user1Action: row.user1_action
        ? (String(row.user1_action).toUpperCase() as typeof MatchAction.Type)
        : undefined,
      user2Action: row.user2_action
        ? (String(row.user2_action).toUpperCase() as typeof MatchAction.Type)
        : undefined,
      likeMessage: row.like_message
        ? JSON.parse(String(row.like_message))
        : undefined,
    };
  }

  private rowToUser(
    row: MatchDbRow,
    preParsed?: {
      location?: typeof User.Type.location;
      preferences?: typeof User.Type.preferences;
      mediaUrls?: typeof User.Type.mediaUrls;
    },
  ): typeof User.Type {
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
      interests:
        (row.interests ? JSON.parse(String(row.interests)) : null) || [],
      mediaUrls:
        preParsed?.mediaUrls ??
        ((row.media_urls ? JSON.parse(String(row.media_urls)) : null) || []),
      location:
        preParsed?.location ??
        ((row.location ? JSON.parse(String(row.location)) : null) || undefined),
      preferences:
        preParsed?.preferences ??
        ((row.preferences ? JSON.parse(String(row.preferences)) : null) || {}),
      isActive: row.is_active ? Number(row.is_active) === 1 : true,
      isSleeping: row.is_sleeping ? Number(row.is_sleeping) === 1 : false,
      subscriptionTier: row.subscription_tier
        ? String(row.subscription_tier)
        : undefined,
      isProfileComplete: row.is_profile_complete
        ? Number(row.is_profile_complete) === 1
        : false,
      phoneVerified: row.phone_number ? true : undefined,
    };
  }
}

export function haversine(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  return haversineDistanceKm(lat1, lon1, lat2, lon2);
}

interface MatchScore {
  location: number;
  interests: number;
  preferences: number;
  total: number;
}

export function calculateMatchScore(
  user1: typeof User.Type,
  user2: typeof User.Type,
  options?: {
    precomputedDistance?: number;
    user1InterestsSet?: Set<string>;
  },
): MatchScore {
  const score: MatchScore = {
    location: 0,
    interests: 0,
    preferences: 0,
    total: 0,
  };

  // 1. Location Score
  // Skip scoring when either user has geocoded city-center coordinates,
  // which are imprecise and would give misleading scores.
  // Old data without a source field is treated as potentially GPS for
  // backward compatibility.
  if (options?.precomputedDistance !== undefined) {
    const maxDist = user1.preferences?.maxDistance ?? 20.0;
    if (options.precomputedDistance <= maxDist) {
      score.location = 1.0 - options.precomputedDistance / maxDist;
    }
  } else if (
    user1.location?.latitude != null &&
    user1.location?.longitude != null &&
    user2.location?.latitude != null &&
    user2.location?.longitude != null &&
    user1.location.source !== "geocoded" &&
    user2.location.source !== "geocoded"
  ) {
    const dist = haversine(
      user1.location.latitude,
      user1.location.longitude,
      user2.location.latitude,
      user2.location.longitude,
    );
    const maxDist = user1.preferences?.maxDistance ?? 20.0;
    if (dist <= maxDist) {
      score.location = 1.0 - dist / maxDist;
    }
  }

  // 2. Interests Score (Jaccard)
  if (
    user1.interests &&
    user1.interests.length > 0 &&
    user2.interests &&
    user2.interests.length > 0
  ) {
    let intersectionSize = 0;
    let unionSize = 0;

    const set1 = options?.user1InterestsSet ?? new Set(user1.interests);
    const set2 = new Set(user2.interests);

    const [smaller, larger] =
      set1.size < set2.size ? [set1, set2] : [set2, set1];
    for (const item of smaller) {
      if (larger.has(item)) {
        intersectionSize++;
      }
    }
    unionSize = set1.size + set2.size - intersectionSize;

    if (unionSize > 0) {
      score.interests = intersectionSize / unionSize;
    }
  }

  // 3. Preferences Score
  let prefMatches = 0;
  let prefChecks = 0;
  const prefs = user1.preferences;

  // Age
  if (prefs?.minAge && prefs?.maxAge && user2.age) {
    prefChecks++;
    if (user2.age >= prefs.minAge && user2.age <= prefs.maxAge) {
      prefMatches++;
    }
  }

  // Gender
  if (
    prefs?.genderPreference &&
    prefs.genderPreference.length > 0 &&
    user2.gender
  ) {
    prefChecks++;
    const allowed = prefs.genderPreference.includes(user2.gender);
    if (allowed) prefMatches++;
  }

  // Relationship type overlap
  if (
    prefs?.relationshipType &&
    prefs.relationshipType.length > 0 &&
    user2.preferences?.relationshipType &&
    user2.preferences.relationshipType.length > 0
  ) {
    prefChecks++;
    // Use direct iteration for small arrays to avoid Set allocation overhead;
    // fall back to a Set for larger inputs to keep complexity O(n + m).
    const rt1 = prefs.relationshipType;
    const rt2 = user2.preferences.relationshipType;
    let overlap: boolean;
    if (rt1.length <= 5 && rt2.length <= 5) {
      overlap = rt2.some((rt) => rt1.includes(rt));
    } else {
      const rtSet = new Set(rt1);
      overlap = rt2.some((rt) => rtSet.has(rt));
    }
    if (overlap) prefMatches++;
  }

  if (prefChecks > 0) {
    score.preferences = prefMatches / prefChecks;
  }

  // Total Weighted Score
  score.total =
    score.location * 0.3 + score.interests * 0.4 + score.preferences * 0.3;

  // Normalize
  if (score.total > 1.0) {
    score.total = 1.0;
  }

  return score;
}
