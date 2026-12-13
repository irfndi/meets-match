#!/usr/bin/env node
/**
 * Deterministic perf bench over the real repositories on a seeded
 * in-memory SQLite DB (20k users). Reports, per operation:
 *   - wall time (median of repeats; CPU-bound signal only — D1 RTTs in
 *     production dominate and are proxied by statement counts)
 *   - D1 statements executed (prepare/run/first/all/batch members)
 *   - bytes read from D1 (JSON length of returned rows)
 *   - KV operations and queue sends (where applicable)
 *
 * Usage: pnpm exec tsx scripts/bench-perf.ts [--users=20000] [--reps=7]
 * Regression budgets live in
 * services/cf-api/src/models/__tests__/perf-budgets.test.ts.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSqliteD1 } from "../packages/cf-shared/src/testing/sqlite-d1.js";
import { ApiRouter } from "../services/cf-api/src/http/router.js";
import { runReengagementJob } from "../services/cf-worker/src/jobs/reengagement.js";

interface TestCastInput {}
function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

const args = new Map(
  process.argv
    .slice(2)
    .filter((a) => a.startsWith("--"))
    .map((a) => {
      const [k, v] = a.slice(2).split("=");
      return [k, v ?? "true"];
    }),
);
const USER_COUNT = Number(args.get("users") ?? 20000);
const REPS = Number(args.get("reps") ?? 7);
const DEBUG = args.has("debug");

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "../services/cf-api/migrations",
);

interface Counters {
  statements: number;
  reads: number;
  writes: number;
  batches: number;
  bytesRead: number;
  kvOps: number;
  queueSends: number;
  queueBatches: number;
}

function freshCounters(): Counters {
  return {
    statements: 0,
    reads: 0,
    writes: 0,
    batches: 0,
    bytesRead: 0,
    kvOps: 0,
    queueSends: 0,
    queueBatches: 0,
  };
}

let counters = freshCounters();

function byteLen(stringified: string): number {
  return stringified.length;
}

interface StmtLike {
  bind: (...values: unknown[]) => StmtLike;
  run: () => Promise<{ meta?: { changes?: number } }>;
  first: <T = unknown>() => Promise<T | null>;
  all: <T = unknown>() => Promise<{ results: T[] }>;
}

function wrapDb(db: D1Database): D1Database {
  // Statements count = D1 round trips: each run/first/all is 1 RTT and
  // each batch() is 1 RTT regardless of member count (member run()s
  // during a batch still count as writes, not as extra RTTs).
  let batchDepth = 0;
  const wrapStmt = (stmt: StmtLike, sql: string): StmtLike => ({
    bind: (...values: unknown[]) =>
      wrapStmt(castForTest<StmtLike>(stmt.bind(...values)), sql),
    run: async () => {
      if (batchDepth === 0) counters.statements++;
      counters.writes++;
      if (DEBUG)
        console.log("  RUN   ", sql.replace(/\s+/g, " ").slice(0, 160));
      return stmt.run();
    },
    first: async () => {
      if (batchDepth === 0) counters.statements++;
      counters.reads++;
      const row = await stmt.first();
      counters.bytesRead += byteLen(JSON.stringify(row) ?? "");
      if (DEBUG)
        console.log("  FIRST ", sql.replace(/\s+/g, " ").slice(0, 160));
      return row;
    },
    all: async () => {
      if (batchDepth === 0) counters.statements++;
      counters.reads++;
      const out = await stmt.all();
      counters.bytesRead += byteLen(JSON.stringify(out.results) ?? "");
      if (DEBUG)
        console.log("  ALL   ", sql.replace(/\s+/g, " ").slice(0, 160));
      return out;
    },
  });
  const wrapped = {
    prepare: (sql: string) =>
      wrapStmt(castForTest<StmtLike>(db.prepare(sql)), sql),
    batch: async (stmts: unknown[]) => {
      counters.batches++;
      counters.statements++;
      if (DEBUG) console.log(`  BATCH x${stmts.length}`);
      batchDepth++;
      try {
        return await db.batch(castForTest<D1PreparedStatement[]>(stmts));
      } finally {
        batchDepth--;
      }
    },
  };
  return castForTest<D1Database>(wrapped);
}

function memKV(): KVNamespace {
  const map = new Map<string, string>();
  const wrap = (op: () => unknown) => {
    counters.kvOps++;
    return op();
  };
  return castForTest<KVNamespace>({
    get: async (key: string) => wrap(() => map.get(key) ?? null),
    put: async (key: string, value: string) => wrap(() => map.set(key, value)),
    delete: async (key: string) => wrap(() => map.delete(key)),
    list: async () => wrap(() => ({ keys: [], list_complete: true })),
  });
}

function mockQueue() {
  return castForTest<Queue>({
    send: async () => {
      counters.queueSends++;
    },
    sendBatch: async () => {
      counters.queueBatches++;
    },
  });
}

const INTEREST_POOL = [
  "music",
  "travel",
  "food",
  "sports",
  "reading",
  "movies",
  "gaming",
  "hiking",
  "photography",
  "cooking",
  "art",
  "technology",
  "fitness",
  "nature",
  "coffee",
];

function seedUserSql(id: string, i: number): string {
  const female = i % 2 === 0;
  const gender = female ? "female" : "male";
  const opposite = female ? "male" : "female";
  const age = 20 + (i % 25);
  const lat = -6.2 + ((i * 37) % 200) / 100 - 1;
  const lon = 106.8 + ((i * 53) % 200) / 100 - 1;
  const interests = JSON.stringify([
    INTEREST_POOL[i % 15],
    INTEREST_POOL[(i + 3) % 15],
    INTEREST_POOL[(i + 7) % 15],
    INTEREST_POOL[(i + 11) % 15],
  ]);
  const media = JSON.stringify([
    {
      url: `https://media.example/${id}/a.jpg`,
      type: "image",
      uploadedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      url: `https://media.example/${id}/b.jpg`,
      type: "image",
      uploadedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  const location = JSON.stringify({
    latitude: lat,
    longitude: lon,
    city: "Jakarta",
    country: "Indonesia",
  });
  const prefs = JSON.stringify({
    minAge: 20,
    maxAge: 35,
    genderPreference: [opposite],
    maxDistance: 50,
  });
  const bio = `${"A realistic bio sentence about me and what I enjoy. ".repeat(3)}#${i}`;
  const inactive = i >= USER_COUNT - 300;
  const lastActive = inactive ? "2026-11-20 00:00:00" : "2026-12-12 00:00:00";
  return `INSERT INTO users (id, username, first_name, last_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_sleeping, is_profile_complete, language, last_active, subscription_tier) VALUES ('${id}', 'user${i}', 'User${i}', 'Test', '${bio.replace(/'/g, "''")}', ${age}, '1998-01-01', '${gender}', '${interests}', '${media}', '${location}', '${prefs}', 1, 0, 1, 'en', '${lastActive}', 'free');`;
}

async function main(): Promise<void> {
  const sqlite = await createSqliteD1(migrationsDir);
  const raw = sqlite.raw;

  // --- seed -----------------------------------------------------------
  raw.exec("BEGIN");
  for (let i = 0; i < USER_COUNT; i++) {
    raw.exec(seedUserSql(`u${i}`, i));
  }
  // target user: female 28 seeking males 22-35 within 50km
  raw.exec(
    `INSERT INTO users (id, username, first_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_sleeping, is_profile_complete, language, last_active, subscription_tier)
     VALUES ('target', 'targetuser', 'Target', '${"Bio text. ".repeat(10)}', 28, '1998-01-01', 'female',
     '${JSON.stringify(["music", "travel", "food"])}',
     '${JSON.stringify([{ url: "https://media.example/target/a.jpg", type: "image", uploadedAt: "2026-01-01T00:00:00.000Z" }])}',
     '${JSON.stringify({ latitude: -6.2, longitude: 106.8, city: "Jakarta", country: "Indonesia" })}',
     '${JSON.stringify({ minAge: 22, maxAge: 35, genderPreference: ["male"], maxDistance: 50 })}',
     1, 0, 1, 'id', '2026-12-12 00:00:00', 'free');`,
  );
  raw.exec("COMMIT");

  // matches for target: 120 pending(none/none), 40 matched, 40 rejected-by-target
  raw.exec("BEGIN");
  for (let i = 0; i < 200; i++) {
    const other = i % 2 === 0 ? `u${i * 2 + 1}` : `u${i * 2 + 1}`;
    const [a, b] = ["target", other].sort();
    const status = i < 120 ? "pending" : i < 160 ? "matched" : "rejected";
    const a1 = status === "rejected" && a === "target" ? "dislike" : "none";
    // first 30 pending matches are incoming likes (other likes target)
    const a2 =
      status === "rejected" && b === "target"
        ? "dislike"
        : status === "pending" && i < 30
          ? "like"
          : "none";
    const matchedAt = status === "matched" ? ", matched_at" : "";
    const matchedVal = status === "matched" ? ", '2026-01-01 00:00:00'" : "";
    raw.exec(
      `INSERT INTO matches (id, user1_id, user2_id, status, user1_action, user2_action, score, updated_at${matchedAt}) VALUES ('m${i}', '${a}', '${b}', '${status}', '${a1}', '${a2}', '{}', '2026-06-01 00:00:00'${matchedVal});`,
    );
  }
  raw.exec("COMMIT");

  const db = wrapDb(sqlite.db);
  const router = new ApiRouter({
    DB: db,
    KV: memKV(),
    NOTIFICATION_QUEUE: mockQueue(),
    MEDIA_BUCKET: castForTest<R2Bucket>({ delete: async () => {} }),
    ENVIRONMENT: "test",
  });

  const likeMatchIds: string[] = [];
  for (let i = 0; i < REPS; i++) {
    const other = `u${1000 + i * 2}`;
    const [a, b] = ["target", other].sort();
    raw.exec(
      `INSERT INTO matches (id, user1_id, user2_id, status, user1_action, user2_action, score) VALUES ('like${i}', '${a}', '${b}', 'pending', 'none', 'none', '{}');`,
    );
    likeMatchIds.push(`like${i}`);
  }

  interface OpResult {
    name: string;
    medianMs: number;
    statements: number;
    reads: number;
    writes: number;
    bytesRead: number;
    kvOps: number;
    queueOps: number;
    status: number;
  }
  const results: OpResult[] = [];

  async function benchOp(
    name: string,
    setup: () => void,
    run: () => Promise<Response>,
  ): Promise<void> {
    const times: number[] = [];
    let last: Counters = freshCounters();
    let status = 0;
    for (let rep = 0; rep < REPS; rep++) {
      setup();
      counters = freshCounters();
      const start = performance.now();
      const res = await run();
      times.push(performance.now() - start);
      status = res.status;
      last = counters;
      await res.text().catch(() => "");
    }
    times.sort((a, b) => a - b);
    results.push({
      name,
      medianMs: times[Math.floor(times.length / 2)],
      statements: last.statements,
      reads: last.reads,
      writes: last.writes,
      bytesRead: last.bytesRead,
      kvOps: last.kvOps,
      queueOps: last.queueSends + last.queueBatches,
      status,
    });
  }

  const noop = () => {};
  await benchOp("getUser full", noop, () =>
    router.route(new Request("http://api/users/target")),
  );
  await benchOp("getUser ?fields=language", noop, () =>
    router.route(new Request("http://api/users/target?fields=language")),
  );
  await benchOp("getUser ?fields=language,displayName", noop, () =>
    router.route(
      new Request("http://api/users/target?fields=language,displayName"),
    ),
  );
  await benchOp("potentialMatches limit=10", noop, () =>
    router.route(
      new Request("http://api/users/target/potential-matches?limit=10"),
    ),
  );
  await benchOp("pendingLikes ?summary=1", noop, () =>
    router.route(
      new Request("http://api/users/target/pending-likes?summary=1"),
    ),
  );
  await benchOp("matchList ?join=other limit=20", noop, () =>
    router.route(
      new Request("http://api/matches?userId=target&join=other&limit=20"),
    ),
  );
  await benchOp("interactionStatus", noop, () =>
    router.route(new Request("http://api/users/target/interaction-status")),
  );
  await benchOp("updateLastActive", noop, () =>
    router.route(
      new Request("http://api/users/target/last-active", { method: "POST" }),
    ),
  );
  let likeIdx = 0;
  await benchOp("likeMatch (fresh pair)", noop, () =>
    router.route(
      new Request(`http://api/matches/${likeMatchIds[likeIdx++]}/like`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: "target" }),
      }),
    ),
  );

  // --- reengagement job (300 eligible inactive users) ------------------
  const jobTimes: number[] = [];
  let jobLast = freshCounters();
  for (let rep = 0; rep < 3; rep++) {
    raw.exec(
      "UPDATE users SET last_reengagement_stage = 0, last_reengagement_at = NULL, last_reminded_at = NULL WHERE last_active = '2026-11-20 00:00:00';",
    );
    counters = freshCounters();
    const start = performance.now();
    await runReengagementJob(
      castForTest<Parameters<typeof runReengagementJob>[0]>({
        DB: db,
        KV: memKV(),
        NOTIFICATION_QUEUE: mockQueue(),
        API_SERVICE: castForTest<Fetcher>({
          fetch: async () => new Response("{}"),
        }),
        BOT_SERVICE: castForTest<Fetcher>({
          fetch: async () => new Response("{}"),
        }),
      }),
    );
    jobTimes.push(performance.now() - start);
    jobLast = counters;
  }
  jobTimes.sort((a, b) => a - b);
  results.push({
    name: "reengagement job (300 users)",
    medianMs: jobTimes[1],
    statements: jobLast.statements,
    reads: jobLast.reads,
    writes: jobLast.writes,
    bytesRead: jobLast.bytesRead,
    kvOps: 0,
    queueOps: jobLast.queueSends + jobLast.queueBatches,
    status: 200,
  });

  // --- report -----------------------------------------------------------
  const pad = (s: string, n: number) => s.padEnd(n);
  console.log(`\nSeeded ${USER_COUNT + 1} users. REPS=${REPS} (medians).\n`);
  console.log(
    `${pad("operation", 36)} ${pad("ms", 9)} ${pad("stmts", 7)} ${pad("reads", 7)} ${pad("writes", 7)} ${pad("bytesRead", 11)} ${pad("kv", 5)} ${pad("queue", 6)} status`,
  );
  for (const r of results) {
    console.log(
      `${pad(r.name, 36)} ${pad(r.medianMs.toFixed(2), 9)} ${pad(String(r.statements), 7)} ${pad(String(r.reads), 7)} ${pad(String(r.writes), 7)} ${pad(String(r.bytesRead), 11)} ${pad(String(r.kvOps), 5)} ${pad(String(r.queueOps), 6)} ${r.status}`,
    );
  }
  console.log("\nJSON:", JSON.stringify(results));
  sqlite.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
