import { describe, it, expect, afterEach } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  createSqliteD1,
  type SqliteD1,
} from "@meetsmatch/cf-shared/testing/sqlite-d1";
import { runEffect } from "@meetsmatch/cf-shared/testing";
import { UserRepository } from "../models/user.js";
import { MatchRepository } from "../models/match.js";
import { BlockRepository } from "../models/block.js";

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../migrations",
);

// Reset timestamps must equal the app's local-midnight ISO string:
// getInteractionStatus string-compares reset_at < todayISO, and a
// UTC date('now') seed ('YYYY-MM-DD') is a string prefix of today's
// ISO in UTC runners, spuriously firing the lazy reset UPDATE.
const todayStartIso = (() => {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).toISOString();
})();

interface TestCastInput {}
function castForTest<T>(value: TestCastInput): T {
  return value as T;
}

// Regression budgets for the hot paths (see scripts/bench-perf.ts for the
// scaled version). Counts are deterministic (statements = D1 round trips,
// bytesRead = JSON size of rows returned by D1) so CI catches perf
// regressions without timing flakiness. Budgets sit above the measured
// optimized values with headroom; tightening them as gains land is the
// point — loosening requires justification in the PR.
interface Counters {
  statements: number;
  bytesRead: number;
  batches: number;
}

function wrapCountingDb(db: D1Database, counters: Counters): D1Database {
  let batchDepth = 0;
  interface StmtLike {
    bind: (...values: unknown[]) => StmtLike;
    run: () => Promise<unknown>;
    first: () => Promise<unknown>;
    all: () => Promise<{ results: unknown[] }>;
  }
  const wrapStmt = (stmt: StmtLike): StmtLike => ({
    bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values) as StmtLike),
    run: async () => {
      if (batchDepth === 0) counters.statements++;
      return stmt.run();
    },
    first: async () => {
      if (batchDepth === 0) counters.statements++;
      const row = await stmt.first();
      counters.bytesRead += JSON.stringify(row)?.length ?? 0;
      return row;
    },
    all: async () => {
      if (batchDepth === 0) counters.statements++;
      const out = await stmt.all();
      counters.bytesRead += JSON.stringify(out.results)?.length ?? 0;
      return out;
    },
  });
  return castForTest<D1Database>({
    prepare: (sql: string) => wrapStmt(castForTest<StmtLike>(db.prepare(sql))),
    batch: async (stmts: unknown[]) => {
      counters.batches++;
      counters.statements++;
      batchDepth++;
      try {
        return await db.batch(castForTest<D1PreparedStatement[]>(stmts));
      } finally {
        batchDepth--;
      }
    },
  });
}

function seedUsers(raw: SqliteD1["raw"], count: number): void {
  const interests = JSON.stringify(["music", "travel", "food"]);
  const media = JSON.stringify([
    { url: "https://x/a.jpg", type: "image", uploadedAt: "2026-01-01" },
  ]);
  const prefsFor = (female: boolean) =>
    JSON.stringify({
      minAge: 20,
      maxAge: 35,
      genderPreference: [female ? "male" : "female"],
      maxDistance: 50,
    });
  raw.exec("BEGIN");
  for (let i = 0; i < count; i++) {
    const female = i % 2 === 0;
    raw.exec(
      `INSERT INTO users (id, first_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_profile_complete, language, daily_likes_reset_at, daily_dislikes_reset_at)
       VALUES ('u${i}', 'User${i}', '${"bio text ".repeat(10)}', 25, '2000-01-01', '${female ? "female" : "male"}', '${interests}', '${media}', '{"latitude":-6.2,"longitude":106.8,"city":"Jakarta"}', '${prefsFor(female)}', 1, 1, 'en', '${todayStartIso}', '${todayStartIso}');`,
    );
  }
  raw.exec(
    `INSERT INTO users (id, first_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_profile_complete, language, daily_likes_reset_at, daily_dislikes_reset_at)
     VALUES ('target', 'Target', '${"bio text ".repeat(10)}', 28, '1998-01-01', 'female', '${interests}', '${media}', '{"latitude":-6.2,"longitude":106.8,"city":"Jakarta"}', '${prefsFor(true)}', 1, 1, 'id', '${todayStartIso}', '${todayStartIso}');`,
  );
  raw.exec("COMMIT");
}

describe("perf budgets (hot paths)", () => {
  let sqlite: SqliteD1;
  afterEach(() => sqlite?.close());

  async function setup() {
    sqlite = await createSqliteD1(migrationsDir);
    const counters: Counters = { statements: 0, bytesRead: 0, batches: 0 };
    const db = wrapCountingDb(sqlite.db, counters);
    const userRepo = new UserRepository(db);
    const blockRepo = new BlockRepository(db);
    const matchRepo = new MatchRepository(db, userRepo, blockRepo);
    const reset = () => {
      counters.statements = 0;
      counters.bytesRead = 0;
      counters.batches = 0;
    };
    return { counters, userRepo, blockRepo, matchRepo, reset };
  }

  it("getById fields projection reads a slim row, not the full user", async () => {
    const { userRepo, counters, reset } = await setup();
    seedUsers(sqlite.raw, 10);
    reset();
    const user = await runEffect(
      userRepo.getById({ userId: "target", fields: ["language"] }),
    );
    expect(user.language).toBe("id");
    expect(counters.statements).toBe(1);
    // Full row is ~1.5 kB; projected row (id+language) is ~30 B.
    expect(counters.bytesRead).toBeLessThan(200);
  });

  it("getPotentialMatches reads slim rows + hydrates winners only", async () => {
    const { matchRepo, counters, reset } = await setup();
    seedUsers(sqlite.raw, 120);
    reset();
    const matches = await runEffect(
      matchRepo.getPotentialMatches({ userId: "target", limit: 10 }),
    );
    expect(matches.length).toBeGreaterThan(0);
    // Optimized: currentUser(1) + phase1(1) + views batch(1) + hydrate(1).
    expect(counters.statements).toBeLessThanOrEqual(5);
    // Optimized at 120-user scale is ~15-20 kB; the pre-optimization
    // wide-row fetch (60-100 full rows) was >60 kB at this scale.
    expect(counters.bytesRead).toBeLessThan(35_000);
  });

  it("like runs prechecks concurrently and writes once", async () => {
    const { matchRepo, counters, reset } = await setup();
    seedUsers(sqlite.raw, 10);
    sqlite.raw.exec(
      `INSERT INTO matches (id, user1_id, user2_id, status, user1_action, user2_action, score)
       VALUES ('m1', 'target', 'u1', 'pending', 'none', 'none', '{}');`,
    );
    reset();
    const result = await runEffect(
      matchRepo.like({ matchId: "m1", userId: "target" }),
    );
    expect(result.isMutual).toBe(false);
    // Optimized: match select + (block ∥ quota) + single UPDATE = 4
    // statements / 3 sequential rounds (was 6 sequential).
    expect(counters.statements).toBeLessThanOrEqual(4);
  });

  it("updateLastActive is a single batch round trip", async () => {
    const { userRepo, counters, reset } = await setup();
    seedUsers(sqlite.raw, 5);
    reset();
    await runEffect(userRepo.updateLastActive({ userId: "target" }));
    expect(counters.batches).toBe(1);
    expect(counters.statements).toBe(1);
  });

  // Bug caught: candidates whose stored preferences have no
  // genderPreference made json_array_length(...) in the SQL prefilter
  // return NULL; NOT(NULL AND ...) is NULL, so the WHERE clause dropped
  // them even though the JS bidirectional check keeps them. The seed
  // above gives every user a genderPreference, which hid this.
  it("getPotentialMatches keeps candidates without a genderPreference", async () => {
    const { matchRepo } = await setup();
    seedUsers(sqlite.raw, 4);
    const insertCandidate = (id: string, preferencesSql: string) => {
      sqlite.raw.exec(
        `INSERT INTO users (id, first_name, bio, age, birth_date, gender, interests, media_urls, location, preferences, is_active, is_profile_complete, language, daily_likes_reset_at, daily_dislikes_reset_at)
         VALUES ('${id}', 'Cand', 'bio text bio text', 25, '2000-01-01', 'male', '["music","travel","food"]', '[{"url":"https://x/a.jpg","type":"image","uploadedAt":"2026-01-01"}]', '{"latitude":-6.2,"longitude":106.8,"city":"Jakarta"}', ${preferencesSql}, 1, 1, 'en', '${todayStartIso}', '${todayStartIso}');`,
      );
    };
    insertCandidate("nopref-empty", `'{}'`);
    insertCandidate("nopref-null", `NULL`);
    insertCandidate(
      "nopref-nogp",
      `'{"minAge":20,"maxAge":35,"maxDistance":50}'`,
    );
    // Negative control: preference present but excludes the target's
    // gender must still filter the candidate out.
    insertCandidate(
      "excluded-gp",
      `'{"minAge":20,"maxAge":35,"genderPreference":["male"],"maxDistance":50}'`,
    );

    const matches = await runEffect(
      matchRepo.getPotentialMatches({ userId: "target", limit: 50 }),
    );
    const ids = matches.map((m) => m.id);
    expect(ids).toContain("nopref-empty");
    expect(ids).toContain("nopref-null");
    expect(ids).toContain("nopref-nogp");
    expect(ids).not.toContain("excluded-gp");
  });
});
