type TestRowValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | TestRowValue[]
  | { [key: string]: TestRowValue };

interface TestRow {
  [key: string]: TestRowValue;
}

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { UserRepository } from "../user.js";
import { createMockD1, runEffect } from "@meetsmatch/cf-shared/testing";
import { ValidationError, NotFoundError } from "@meetsmatch/cf-shared";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// update()
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// getOrCreateReferralCode
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// applyReferral
// ---------------------------------------------------------------------------

describe("UserRepository applyReferral", () => {
  function createReferralDb(
    selfRow: TestRow | null,
    referrerRow: TestRow | null = null,
  ) {
    return createMockD1((sql, _values) => {
      if (
        sql.includes("SELECT referral_code, referred_by FROM users WHERE id =")
      ) {
        return { results: selfRow ? [selfRow] : [] };
      }
      if (
        sql.includes(
          "SELECT id, referral_count, referral_bonus_swipes FROM users WHERE referral_code =",
        )
      ) {
        return { results: referrerRow ? [referrerRow] : [] };
      }
      return { results: [], success: true };
    });
  }

  it("rejects self-referral", async () => {
    const repo = new UserRepository(
      createReferralDb({ referral_code: "ABC123" }),
    );
    const result = await runEffect(repo.applyReferral("u1", "ABC123"));
    expect(result.success).toBe(false);
    expect(result.message).toContain("own referral code");
  });

  it("rejects when already referred", async () => {
    const repo = new UserRepository(
      createReferralDb({ referral_code: "ABC123", referred_by: "someone" }),
    );
    const result = await runEffect(repo.applyReferral("u1", "XYZ456"));
    expect(result.success).toBe(false);
    expect(result.message).toContain("already used");
  });

  it("applies referral successfully (deferred payout: records referrer only)", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes("SELECT referral_code, referred_by FROM users WHERE id =")
      ) {
        return { results: [{ referral_code: "MYCODE", referred_by: null }] };
      }
      if (sql.includes("SELECT id FROM users WHERE referral_code =")) {
        return {
          results: [{ id: "ref1" }],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.applyReferral("u1", "XYZ456"));
    expect(result.success).toBe(true);
    expect(result.message).toContain("Complete your profile");
  });
});

// ---------------------------------------------------------------------------
// getSwipeStatus
// ---------------------------------------------------------------------------

describe("UserRepository getSwipeStatus", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns unlimited for premium user", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_swipes_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "premium",
              daily_swipes_used: 50,
              daily_swipes_reset_at: today,
              referral_bonus_swipes: 0,
            },
          ],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getSwipeStatus("u1"));
    expect(result.total).toBe(9999);
  });
});

// ---------------------------------------------------------------------------
// recordSwipe at-limit
// ---------------------------------------------------------------------------

describe("UserRepository recordSwipe edge cases", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns zero remaining when at limit", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_swipes_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_swipes_used: 10,
              daily_swipes_reset_at: today,
              referral_bonus_swipes: 0,
            },
          ],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.recordSwipe("u1"));
    expect(result.remaining).toBe(0);
    expect(result.total).toBe(10);
  });

  it("resets counter when resetAt is stale", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_swipes_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_swipes_used: 10,
              daily_swipes_reset_at: "2025-05-30T00:00:00.000Z",
              referral_bonus_swipes: 0,
            },
          ],
        };
      }
      if (sql.includes("UPDATE users SET daily_swipes_used")) {
        return { results: [], success: true };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.recordSwipe("u1"));
    expect(result.remaining).toBe(9); // 10 - 1 after reset
  });
});

// ---------------------------------------------------------------------------
// getInteractionStatus edge cases
// ---------------------------------------------------------------------------

describe("UserRepository getInteractionStatus edge cases", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets both likes and dislikes when both are stale", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_likes_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_likes_used: 15,
              daily_likes_reset_at: "2025-05-30T00:00:00.000Z",
              daily_dislikes_used: 35,
              daily_dislikes_reset_at: "2025-05-30T00:00:00.000Z",
              referral_bonus_swipes: 0,
            },
          ],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getInteractionStatus("u1"));
    expect(result.likesRemaining).toBe(15);
    expect(result.dislikesRemaining).toBe(35);
  });
});

// ---------------------------------------------------------------------------
// recordDislike at-limit
// ---------------------------------------------------------------------------

describe("UserRepository recordDislike edge cases", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets dislike counter when stale", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_dislikes_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_dislikes_used: 35,
              daily_dislikes_reset_at: "2025-05-30T00:00:00.000Z",
              referral_bonus_swipes: 0,
            },
          ],
        };
      }
      if (sql.includes("UPDATE users SET daily_dislikes_used")) {
        return { results: [], success: true };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.recordDislike("u1"));
    expect(result.remaining).toBe(34); // 35 - 1 after reset
  });
});

// ---------------------------------------------------------------------------
// getDMStatus
// ---------------------------------------------------------------------------

describe("UserRepository getDMStatus", () => {
  it("returns DM status for free user with credits", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used",
        )
      ) {
        return {
          results: [{ subscription_tier: "free", dm_credits: 3 }],
        };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getDMStatus("u1"));
    expect(result.canSendDM).toBe(true);
    expect(result.tier).toBe("free");
    expect(result.dmCredits).toBe(3);
  });

  it("returns cannot send DM for free user with no credits", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used",
        )
      ) {
        return {
          results: [{ subscription_tier: "free", dm_credits: 0 }],
        };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getDMStatus("u1"));
    expect(result.canSendDM).toBe(false);
  });

  it("always can send DM for premium user", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used",
        )
      ) {
        return {
          results: [{ subscription_tier: "premium", dm_credits: 0 }],
        };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getDMStatus("u1"));
    expect(result.canSendDM).toBe(true);
  });

  it("throws NotFoundError when user missing", async () => {
    const db = createMockD1(() => ({ results: [] }));
    const repo = new UserRepository(db);
    await expect(runEffect(repo.getDMStatus("nope"))).rejects.toThrow(
      NotFoundError,
    );
  });
});

// ---------------------------------------------------------------------------
// useDMCredit
// ---------------------------------------------------------------------------

describe("UserRepository useDMCredit", () => {
  it("deducts credit for free user", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used",
        )
      ) {
        return {
          results: [{ subscription_tier: "free", dm_credits: 2 }],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.useDMCredit("u1"));
    expect(result.success).toBe(true);
    expect(result.dmCredits).toBe(1);
  });

  it("allows premium users without deduction", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used",
        )
      ) {
        return {
          results: [{ subscription_tier: "premium", dm_credits: 5 }],
        };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.useDMCredit("u1"));
    expect(result.success).toBe(true);
    expect(result.dmCredits).toBe(5);
  });

  it("returns failure when no credits", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, dm_credits, daily_dm_bypass_used",
        )
      ) {
        return {
          results: [{ subscription_tier: "free", dm_credits: 0 }],
        };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.useDMCredit("u1"));
    expect(result.success).toBe(false);
    expect(result.dmCredits).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// grantDMCredits (atomic charge claim + credit grant)
// ---------------------------------------------------------------------------

describe("UserRepository grantDMCredits", () => {
  function grantHandler(updateChanges: number) {
    return createMockD1((sql) => {
      if (sql.includes("SELECT id FROM users WHERE id =")) {
        return { results: [{ id: "u1" }] };
      }
      if (sql.includes("UPDATE users SET dm_credits")) {
        return { success: true, meta: { changes: updateChanges } };
      }
      if (sql.includes("INSERT OR IGNORE INTO payment_charges")) {
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes("SELECT dm_credits FROM users")) {
        return { results: [{ dm_credits: 15 }] };
      }
      return { results: [], success: true, meta: {} };
    });
  }

  it("returns granted false (no double grant) when charge already claimed", async () => {
    const repo = new UserRepository(grantHandler(0));
    const result = await runEffect(repo.grantDMCredits("u1", 10, "charge_1"));
    expect(result.granted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// grantPremium (atomic charge claim + subscription grant)
// ---------------------------------------------------------------------------

describe("UserRepository grantPremium", () => {
  function premiumHandler(updateChanges: number) {
    return createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT id, subscription_tier, subscription_expires_at FROM users WHERE id =",
        )
      ) {
        return {
          results: [
            {
              id: "u1",
              subscription_tier: "free",
              subscription_expires_at: null,
            },
          ],
        };
      }
      if (sql.includes("UPDATE users SET subscription_tier")) {
        return { success: true, meta: { changes: updateChanges } };
      }
      if (sql.includes("INSERT OR IGNORE INTO payment_charges")) {
        return { success: true, meta: { changes: 1 } };
      }
      return { results: [], success: true, meta: {} };
    });
  }

  it("returns granted false (no double grant) when charge already claimed", async () => {
    const repo = new UserRepository(premiumHandler(0));
    const result = await runEffect(
      repo.grantPremium("u1", "premium", "2026-09-01T00:00:00.000Z", "chg_p"),
    );
    expect(result.granted).toBe(false);
  });

  it("never downgrades an active higher tier or shortens its expiry", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT id, subscription_tier, subscription_expires_at FROM users WHERE id =",
        )
      ) {
        return {
          results: [
            {
              id: "u1",
              subscription_tier: "premium_plus",
              subscription_expires_at: "2027-06-01T00:00:00.000Z",
            },
          ],
        };
      }
      if (sql.includes("UPDATE users SET subscription_tier")) {
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes("INSERT OR IGNORE INTO payment_charges")) {
        return { success: true, meta: { changes: 1 } };
      }
      return { results: [], success: true, meta: {} };
    });
    const repo = new UserRepository(db);
    await runEffect(
      repo.grantPremium("u1", "premium", "2026-09-01T00:00:00.000Z", "chg_x"),
    );
    const statements = (db.batch as any).mock.calls[0][0];
    // UPDATE binds (tier, expiresAt, userId, chargeId): tier stays
    // premium_plus and expiry stays the later existing date.
    expect(statements[0]._values[0]).toBe("premium_plus");
    expect(statements[0]._values[1]).toBe("2027-06-01T00:00:00.000Z");
  });
});

// ---------------------------------------------------------------------------
// getMediaUploadStatus
// ---------------------------------------------------------------------------

describe("UserRepository getMediaUploadStatus", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns premium_plus limit", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_media_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "premium_plus",
              daily_media_used: 100,
              daily_media_reset_at: today,
            },
          ],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getMediaUploadStatus("u1"));
    expect(result.total).toBe(9999);
  });

  it("resets media counter when stale", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_media_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_media_used: 10,
              daily_media_reset_at: "2025-05-30T00:00:00.000Z",
            },
          ],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.getMediaUploadStatus("u1"));
    expect(result.remaining).toBe(10); // reset -> 0 used
  });
});

// ---------------------------------------------------------------------------
// recordMediaUpload
// ---------------------------------------------------------------------------

describe("UserRepository recordMediaUpload", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns zero remaining when at limit", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_media_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_media_used: 10,
              daily_media_reset_at: today,
            },
          ],
        };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.recordMediaUpload("u1"));
    expect(result.remaining).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// getMedia + addMedia + removeMedia edge cases
// ---------------------------------------------------------------------------

describe("UserRepository media edge cases", () => {
  it("addMedia throws when 3 media items already exist", async () => {
    const db = createMockD1((sql) => {
      if (sql.includes("SELECT media_urls FROM users")) {
        return {
          results: [
            {
              media_urls: JSON.stringify([
                { url: "a.jpg", type: "image", uploadedAt: "2025-01-01" },
                { url: "b.jpg", type: "image", uploadedAt: "2025-01-02" },
                { url: "c.jpg", type: "image", uploadedAt: "2025-01-03" },
              ]),
            },
          ],
        };
      }
      return { results: [], success: true };
    });
    const repo = new UserRepository(db);
    await expect(
      runEffect(
        repo.addMedia("u1", {
          url: "d.jpg",
          type: "image",
          uploadedAt: "2025-01-04",
        }),
      ),
    ).rejects.toThrow(ValidationError);
  });
});

// ---------------------------------------------------------------------------
// Simple update/hide/restore methods
// ---------------------------------------------------------------------------

describe("UserRepository lifecycle methods", () => {
  it("downgradeExpiredSubscriptions returns number of changes", async () => {
    const db = createMockD1(() => ({
      results: [],
      success: true,
      meta: { changes: 3 },
    }));
    const repo = new UserRepository(db);
    const result = await runEffect(repo.downgradeExpiredSubscriptions());
    expect(result).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// toUser edge cases (via getById with various row shapes)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Premium tier edge cases in recordLike
// ---------------------------------------------------------------------------

describe("UserRepository recordLike premium edge", () => {
  const today = "2025-06-01T00:00:00.000Z";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("resets on stale reset and records increment", async () => {
    const db = createMockD1((sql) => {
      if (
        sql.includes(
          "SELECT subscription_tier, subscription_expires_at, daily_likes_used",
        )
      ) {
        return {
          results: [
            {
              subscription_tier: "free",
              daily_likes_used: 10,
              daily_likes_reset_at: "2025-05-30T00:00:00.000Z",
              referral_bonus_swipes: 0,
            },
          ],
        };
      }
      if (sql.includes("UPDATE users SET daily_likes_used")) {
        return { results: [], success: true };
      }
      return { results: [] };
    });
    const repo = new UserRepository(db);
    const result = await runEffect(repo.recordLike("u1"));
    expect(result.remaining).toBe(14); // 15 - 0 - 1 = 14 after reset
  });
});
