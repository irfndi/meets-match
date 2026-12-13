import * as Effect from "effect/Effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import { runEffect } from "@meetsmatch/cf-shared/run-effect";
import {
  NotificationQueueProducer,
  persistAndEnqueueMany,
  type NotificationMessage,
} from "../notifications/queue.js";

const log = createLogger("cf-worker.reengagement");

// --- Stage configuration ---
// Each stage has a minimum inactivity period (cutoff), a cooldown before the
// same stage can fire again, and a NotificationType to send.

const MS_PER_DAY = 86_400_000;

interface ReengagementStage {
  readonly stage: 1 | 2 | 3;
  readonly type:
    | "REENGAGEMENT_GENTLE"
    | "REENGAGEMENT_URGENT"
    | "REENGAGEMENT_LAST_CHANCE";
  readonly inactiveDaysMin: number;
  readonly inactiveDaysMax: number;
  readonly cooldownDays: number;
  readonly tone: string;
}

const STAGES: ReadonlyArray<ReengagementStage> = [
  {
    stage: 1,
    type: "REENGAGEMENT_GENTLE",
    inactiveDaysMin: 7,
    inactiveDaysMax: 13,
    cooldownDays: 5,
    tone: "warm",
  },
  {
    stage: 2,
    type: "REENGAGEMENT_URGENT",
    inactiveDaysMin: 14,
    inactiveDaysMax: 29,
    cooldownDays: 7,
    tone: "fomo",
  },
  {
    stage: 3,
    type: "REENGAGEMENT_LAST_CHANCE",
    inactiveDaysMin: 30,
    inactiveDaysMax: 365,
    cooldownDays: 14,
    tone: "pressure",
  },
];

const BATCH_SIZE = 300;

interface LocationData {
  city?: string | null;
  name?: string | null;
}

interface NearbyCountRow {
  gender: string | null;
  c?: number;
}

interface NearbyCounts {
  byGender: Map<string | null, number>;
  total: number;
}

interface ReengagementPlan {
  userId: string;
  stage: ReengagementStage;
  message: NotificationMessage;
}

interface ReengagementUser {
  id: string;
  first_name: string | null;
  gender: string | null;
  location: string | null;
  preferences: string | null;
  last_active: string | null;
  last_reengagement_stage: number | null;
  last_reengagement_at: string | null;
}

interface ReengagementPayload {
  [key: string]: string | number;
  message: string;
  action: "find_match";
  stage: number;
  tone: string;
  marketingCount: number;
}

interface GenderLabel {
  plural: string;
  singular: string;
}

const WOMEN_LABEL: GenderLabel = { plural: "women", singular: "woman" };
const MEN_LABEL: GenderLabel = { plural: "men", singular: "man" };
const PEOPLE_LABEL: GenderLabel = { plural: "people", singular: "person" };
const MEN_AND_WOMEN_LABEL: GenderLabel = {
  plural: "men and women",
  singular: "person",
};

function extractCity(locationJson: string | null): string | null {
  if (!locationJson) return null;
  try {
    const loc = JSON.parse(locationJson) as LocationData;
    const city = loc.city ?? loc.name;
    if (city && city.trim().length > 0) {
      return city.trim();
    }
  } catch {
    /* ignore */
  }
  return null;
}

interface ParsedPreferences {
  genderPreference?: string[];
}

function parsePreferences(preferencesJson: string | null): ParsedPreferences {
  if (!preferencesJson) return {};
  try {
    return JSON.parse(preferencesJson) as ParsedPreferences;
  } catch {
    return {};
  }
}

function getGenderLabel(
  gender: string | null,
  prefs: ParsedPreferences,
): GenderLabel {
  const gp = prefs.genderPreference;
  if (Array.isArray(gp) && gp.length > 0) {
    if (gp.length === 1) {
      if (gp[0] === "female") return WOMEN_LABEL;
      if (gp[0] === "male") return MEN_LABEL;
      return PEOPLE_LABEL;
    }
    if (gp.includes("male") && gp.includes("female") && gp.length === 2) {
      return MEN_AND_WOMEN_LABEL;
    }
    return PEOPLE_LABEL;
  }
  const g = (gender ?? "").toLowerCase();
  if (g === "male") return WOMEN_LABEL;
  if (g === "female") return MEN_LABEL;
  return PEOPLE_LABEL;
}

// --- Per-stage message variants. Each stage has a distinct tone. ---

const GENTLE_VARIANTS: ReadonlyArray<
  (name: string, count: number, label: string, loc?: string | null) => string
> = [
  (name) =>
    `Hey ${name}, we miss you on MeetMatch! Come back and find your next match 💕`,
  (name) =>
    `Your perfect match could be just one swipe away, ${name}! Come back and find out ✨`,
  (name) =>
    `It's been a while, ${name}! Ready to find someone special today? 💑`,
  (name, count, label, loc) =>
    loc
      ? `${count} ${label} in ${loc} are looking for someone like you, ${name}!`
      : `${count} ${label} near you are looking for someone like you, ${name}!`,
  (name) =>
    `👀 Some really cool people have been checking out your profile. Come see who's new, ${name}!`,
];

const URGENT_VARIANTS: ReadonlyArray<
  (name: string, count: number, label: string, loc?: string | null) => string
> = [
  (name, count, label) =>
    `🔥 ${count} new ${label} joined MeetMatch near you. Don't miss out, ${name}!`,
  (name, count, label) =>
    `⏰ Your matches are expiring soon! ${count} ${label} still waiting, ${name}…`,
  (name, count, label, loc) =>
    loc
      ? `💬 Some ${label} from ${loc} want to chat with you right now, ${name}!`
      : `💬 ${count} ${label} want to chat with you right now, ${name}!`,
  (name, count, label) =>
    `💘 ${count} ${label} in your area haven't met you yet, ${name}. Let's fix that!`,
  (name) =>
    `Found your perfect match, ${name} — but they're about to expire. Tap to see who! 🎁`,
];

const LAST_CHANCE_VARIANTS: ReadonlyArray<
  (name: string, count: number, label: string, loc?: string | null) => string
> = [
  (name, count) =>
    `${name}, we're about to archive your profile. Tap in now to keep all ${count} of your matches!`,
  (name, count, label) =>
    `🚨 Last call, ${name}! ${count} ${label} will be removed from your queue tomorrow.`,
  (name) =>
    `We'll remove your photos in 24h, ${name} — reactivate now and we'll boost your visibility for 7 days 🎁`,
  (name) =>
    `${name}, come back today and we'll restore your full match list + 10 free likes 💎`,
  (name, count, label) =>
    `Your top ${count} ${label} are about to disappear forever, ${name}. Don't let them go! 👀`,
];

function pickVariant(
  variants: ReadonlyArray<
    (n: string, c: number, l: string, l2?: string | null) => string
  >,
  index?: number,
) {
  const idx = index ?? Math.floor(Math.random() * variants.length);
  return variants[idx % variants.length];
}

/** Compute days since `lastActiveIso` relative to `now`. */
function daysSince(lastActiveIso: string, now: Date): number {
  // ⚡ Bolt Optimization: Use Date.parse() instead of new Date().getTime()
  // to avoid allocating a full Date object, reducing memory allocation.
  const lastTime = Date.parse(lastActiveIso);
  if (Number.isNaN(lastTime)) return 0;
  const diffMs = now.getTime() - lastTime;
  return Math.max(0, Math.floor(diffMs / MS_PER_DAY));
}

/** Decide which stage (1/2/3) applies for a user based on inactivity. */
function stageFor(inactiveDays: number): ReengagementStage | null {
  for (const s of STAGES) {
    if (
      inactiveDays >= s.inactiveDaysMin &&
      inactiveDays <= s.inactiveDaysMax
    ) {
      return s;
    }
  }
  return null;
}

/**
 * Fetches per-gender counts of active, profile-complete users in ONE
 * query for the whole job run. On failure returns zero counts, matching
 * the old per-user behaviour of logging the error and counting 0.
 */
async function fetchNearbyCounts(db: D1Database): Promise<NearbyCounts> {
  try {
    const { results } = await db
      .prepare(
        `SELECT gender, COUNT(*) as c FROM users
         WHERE is_active = 1
           AND is_profile_complete = 1
         GROUP BY gender`,
      )
      .all<NearbyCountRow>();
    const byGender = new Map<string | null, number>();
    let total = 0;
    for (const row of results ?? []) {
      const count = Number(row?.c ?? 0);
      const gender = row?.gender ?? null;
      byGender.set(gender, (byGender.get(gender) ?? 0) + count);
      total += count;
    }
    return { byGender, total };
  } catch (error) {
    log.error(
      "countNearbyUsers",
      "Failed to count potential matches",
      undefined,
      error,
    );
    return { byGender: new Map<string | null, number>(), total: 0 };
  }
}

/**
 * Derives one candidate's nearby count from the per-gender totals.
 * Candidates come from the job's candidate query (active and
 * profile-complete), so a candidate is part of the counted population:
 * subtract 1 when they fall inside the counted category.
 */
function nearbyCountFor(
  counts: NearbyCounts,
  gender: string | null,
  prefs: ParsedPreferences,
): number {
  const gp = prefs.genderPreference;
  if (Array.isArray(gp) && gp.length > 0 && gp.length < 4) {
    let total = 0;
    for (const entry of new Set(gp)) {
      total += counts.byGender.get(entry) ?? 0;
    }
    if (gender !== null && gp.includes(gender)) {
      total -= 1;
    }
    return Math.max(0, total);
  }
  const g = (gender ?? "").toLowerCase();
  if (g === "male" || g === "female") {
    const oppositeGender = g === "male" ? "female" : "male";
    let total = counts.byGender.get(oppositeGender) ?? 0;
    if (gender === oppositeGender) {
      total -= 1;
    }
    return Math.max(0, total);
  }
  return Math.max(0, counts.total - 1);
}

/** Run the 3-stage reengagement job. Picks one stage per user per run. */
export async function runReengagementJob(env: Env): Promise<void> {
  log.info("runReengagementJob", "Starting re-engagement job");

  const now = new Date();

  // Bound the query to [shortestMinDays, longestMaxDays] so stale rows
  // outside the stage window can't fill the batch and starve eligible users.
  const shortestMinDays = Math.min(...STAGES.map((s) => s.inactiveDaysMin));
  const longestMaxDays = Math.max(...STAGES.map((s) => s.inactiveDaysMax));
  const lowerCutoff = new Date(now);
  lowerCutoff.setDate(lowerCutoff.getDate() - shortestMinDays);
  const upperCutoff = new Date(now);
  upperCutoff.setDate(upperCutoff.getDate() - longestMaxDays);

  const effect = Effect.gen(function* () {
    const candidates = yield* Effect.tryPromise({
      try: async () => {
        const { results } = await env.DB.prepare(
          `SELECT id, first_name, gender, location, preferences,
                  last_active, last_reengagement_stage, last_reengagement_at
           FROM users
           WHERE is_active = 1
             AND is_sleeping = 0
             AND is_profile_complete = 1
             AND last_active IS NOT NULL
             AND datetime(last_active) <= datetime(?)
             AND datetime(last_active) >= datetime(?)
           ORDER BY last_active ASC
           LIMIT ?`,
        )
          .bind(
            lowerCutoff.toISOString(),
            upperCutoff.toISOString(),
            BATCH_SIZE,
          )
          .all<ReengagementUser>();
        return results ?? [];
      },
      catch: (error) => new Error(`fetchCandidates: ${String(error)}`),
    });
    log.info("runReengagementJob", `Found ${candidates.length} candidates`);
    if (candidates.length === 0) return;

    const counts = yield* Effect.promise(() => fetchNearbyCounts(env.DB));
    const planned = yield* Effect.forEach(
      candidates,
      (user) => Effect.sync(() => planCandidate(user, now, counts)),
      { concurrency: 5 },
    );
    const plans = planned.filter(
      (plan): plan is ReengagementPlan => plan !== null,
    );
    if (plans.length === 0) return;

    const producer = new NotificationQueueProducer(
      env.NOTIFICATION_QUEUE,
      env.METRICS_ANALYTICS,
    );
    const succeeded = yield* persistAndEnqueueMany(
      env.DB,
      producer,
      plans.map((plan) => plan.message),
    );
    const succeededIds = new Set(
      succeeded.map((message) => message.notificationId),
    );
    const succeededPlans = plans.filter((plan) =>
      succeededIds.has(plan.message.notificationId),
    );
    if (succeededPlans.length === 0) {
      log.error(
        "runReengagementJob",
        `Failed to enqueue any of ${plans.length} reengagement notifications`,
      );
      return;
    }

    const nowIso = now.toISOString();
    yield* Effect.tryPromise({
      try: async () => {
        await env.DB.batch(
          succeededPlans.map((plan) =>
            env.DB.prepare(
              `UPDATE users
               SET last_reengagement_stage = ?,
                   last_reengagement_at = ?,
                   last_reminded_at = ?
               WHERE id = ?`,
            ).bind(plan.stage.stage, nowIso, nowIso, plan.userId),
          ),
        );
      },
      catch: (error) => new Error(`updateLastReminded: ${String(error)}`),
    }).pipe(
      Effect.tapError((err) =>
        Effect.sync(() =>
          log.error(
            "runReengagementJob",
            "Failed to update stage progress",
            { count: succeededPlans.length },
            err,
          ),
        ),
      ),
      Effect.catch(() => Effect.void),
    );

    log.info(
      "runReengagementJob",
      `Enqueued ${succeededPlans.length} of ${plans.length} reengagement notifications`,
    );
  });

  try {
    await runEffect(effect);
  } catch (error) {
    log.error(
      "runReengagementJob",
      "Job failed",
      undefined,
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error instanceof Error ? error : new Error(String(error));
  }
  log.info("runReengagementJob", "Job complete");
}

/** Pure decision step for one candidate: stage/cooldown/count/message, or null to skip. */
function planCandidate(
  user: ReengagementUser,
  now: Date,
  counts: NearbyCounts,
): ReengagementPlan | null {
  const id = String(user.id);
  const firstName = String(user.first_name || "there");
  const gender = user.gender ? String(user.gender) : null;
  const lastActiveRaw = user.last_active ? String(user.last_active) : null;
  const lastStage = user.last_reengagement_stage
    ? Number(user.last_reengagement_stage)
    : 0;
  const lastAt = user.last_reengagement_at
    ? String(user.last_reengagement_at)
    : null;

  if (!lastActiveRaw) {
    log.warn("planCandidate", "skipping user with no last_active", { id });
    return null;
  }

  const inactiveDays = daysSince(lastActiveRaw, now);
  const stage = stageFor(inactiveDays);
  if (!stage) {
    return null; // not yet eligible
  }

  // Cooldown: skip if same stage fired within its cooldown window
  if (lastStage === stage.stage && lastAt) {
    const lastAtTime = Date.parse(lastAt);
    if (Number.isNaN(lastAtTime)) {
      log.warn(
        "planCandidate",
        "skipping user with malformed last_reengagement_at",
        { id },
      );
      return null;
    }
    const sinceLastMs = now.getTime() - lastAtTime;
    const cooldownMs = stage.cooldownDays * MS_PER_DAY;
    if (sinceLastMs < cooldownMs) {
      return null;
    }
  }

  const parsedPrefs = parsePreferences(
    user.preferences ? String(user.preferences) : null,
  );

  const nearbyCount = nearbyCountFor(counts, gender, parsedPrefs);
  // Truthful counts only — inflated numbers destroyed trust when users opened the app.
  const marketingCount = nearbyCount;
  const genderLabel = getGenderLabel(gender, parsedPrefs);
  const name = firstName;
  const city = extractCity(user.location ? String(user.location) : null);

  const variant = pickVariant(
    stage.stage === 1
      ? GENTLE_VARIANTS
      : stage.stage === 2
        ? URGENT_VARIANTS
        : LAST_CHANCE_VARIANTS,
  );
  const message = variant(name, marketingCount, genderLabel.plural, city);

  const payload = {
    message,
    action: "find_match",
    stage: stage.stage,
    tone: stage.tone,
    marketingCount,
  } satisfies ReengagementPayload;

  return {
    userId: id,
    stage,
    message: {
      notificationId: crypto.randomUUID(),
      userId: id,
      type: stage.type,
      payload,
    },
  };
}
