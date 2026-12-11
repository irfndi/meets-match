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

// Bug class caught: repo SQL drifting from the real schema (column
// renames, NOT NULL omissions, dropped constraints) — invisible to
// every mock-D1 suite because no test ever executed SQL before.
describe("SQLite-backed repository E2E (real migrations)", () => {
  let sqlite: SqliteD1;
  afterEach(() => sqlite?.close());

  async function setup() {
    sqlite = await createSqliteD1(migrationsDir);
    const userRepo = new UserRepository(sqlite.db);
    const blockRepo = new BlockRepository(sqlite.db);
    const matchRepo = new MatchRepository(sqlite.db, userRepo, blockRepo);
    return { userRepo, blockRepo, matchRepo };
  }

  it("applies all migrations and creates the core tables", async () => {
    await setup();
    const rows = sqlite.raw
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    const names = rows.map((r) => r.name);
    expect(names).toContain("users");
    expect(names).toContain("matches");
    expect(names).toContain("notifications");
    expect(names).toContain("blocks");
    expect(names).toContain("payment_charges");
  });

  it("round-trips a user through create/getById/update on real SQL", async () => {
    const { userRepo } = await setup();
    const created = await runEffect(
      userRepo.create({
        user: {
          id: "u1",
          displayName: "Alice",
          username: "alice",
          gender: "female",
          age: 25,
          bio: "hi",
          interests: ["music"],
          location: { city: "Jakarta", country: "Indonesia" },
          mediaUrls: [
            {
              url: "https://x/1.jpg",
              type: "image",
              uploadedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        },
      }),
    );
    expect(created.id).toBe("u1");

    const fetched = await runEffect(userRepo.getById({ userId: "u1" }));
    expect(fetched.displayName).toBe("Alice");
    expect(fetched.interests).toEqual(["music"]);
    expect(fetched.mediaUrls).toHaveLength(1);

    // Duplicate create must not crash on the PK or overwrite the row.
    await runEffect(
      userRepo.create({ user: { id: "u1", displayName: "Alice2" } }),
    );
    const afterDup = await runEffect(userRepo.getById({ userId: "u1" }));
    expect(afterDup.displayName).toBe("Alice");

    const updated = await runEffect(
      userRepo.update({
        userId: "u1",
        user: { id: "u1", bio: "updated bio" },
      }),
    );
    expect(updated.bio).toBe("updated bio");
    expect(updated.displayName).toBe("Alice");
  });

  it("detects sequential mutual likes into exactly one matched row", async () => {
    const { userRepo, matchRepo } = await setup();
    for (const [id, name] of [
      ["u1", "Alice"],
      ["u2", "Bob"],
    ] as const) {
      await runEffect(
        userRepo.create({
          user: {
            id,
            displayName: name,
            gender: id === "u1" ? "female" : "male",
            age: 25,
            bio: "bio",
            interests: [],
            location: { city: "Jakarta", country: "Indonesia" },
            mediaUrls: [
              {
                url: `https://x/${id}.jpg`,
                type: "image",
                uploadedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
        }),
      );
      // Make profiles complete in the DB-flag sense like onboarding does.
      await runEffect(
        userRepo.update({
          userId: id,
          user: { id, isProfileComplete: true, birthDate: "2000-01-01" },
        }),
      );
    }

    const match = await runEffect(
      matchRepo.create({ user1Id: "u1", user2Id: "u2" }),
    );
    const first = await runEffect(
      matchRepo.like({ matchId: match.id, userId: "u1" }),
    );
    expect(first.isMutual).toBe(false);
    const second = await runEffect(
      matchRepo.like({ matchId: match.id, userId: "u2" }),
    );
    expect(second.isMutual).toBe(true);
    expect(second.match.status).toBe("MATCHED");

    const rows = sqlite.raw
      .prepare("SELECT COUNT(*) AS c FROM matches")
      .all() as Array<{ c: number }>;
    expect(Number(rows[0].c)).toBe(1);
  });

  it("enforces block self-guard and uniqueness on real SQL", async () => {
    const { userRepo, blockRepo } = await setup();
    await expect(
      runEffect(blockRepo.block({ blockerId: "u1", blockedId: "u1" })),
    ).rejects.toThrow();

    await runEffect(userRepo.create({ user: { id: "u1", displayName: "A" } }));
    await runEffect(userRepo.create({ user: { id: "u2", displayName: "B" } }));
    await runEffect(blockRepo.block({ blockerId: "u1", blockedId: "u2" }));
    await runEffect(blockRepo.block({ blockerId: "u1", blockedId: "u2" }));
    const rows = sqlite.raw
      .prepare("SELECT COUNT(*) AS c FROM blocks")
      .all() as Array<{ c: number }>;
    expect(Number(rows[0].c)).toBe(1);
    expect(
      await runEffect(blockRepo.isBlocked({ userId: "u2", otherUserId: "u1" })),
    ).toBe(true);
  });
});
