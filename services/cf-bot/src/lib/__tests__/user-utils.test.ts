import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fc from "fast-check";
import { computeAgeFromBirthDate } from "@meetsmatch/cf-shared";
import {
  getProfileCompleteness,
  ensureUserExists,
  parseBirthDate,
} from "../user-utils.js";
import type { MyContext } from "../../types.js";

function asMyContext<T>(ctx: T): MyContext {
  return ctx as MyContext;
}

function mockCtx(overrides: Partial<MyContext> = {}): MyContext {
  return asMyContext({
    from: { id: 123, first_name: "Test", username: "testuser" },
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  });
}

function createMockApiService(responseMap: Record<string, () => Response>) {
  const sortedPatterns = Object.entries(responseMap).sort(
    (a, b) => b[0].length - a[0].length,
  );
  return {
    fetch: vi.fn().mockImplementation((req: Request | string) => {
      const url = req instanceof Request ? req.url : req;
      for (const [pattern, factory] of sortedPatterns) {
        if (url.includes(pattern)) {
          return Promise.resolve(factory());
        }
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    }),
  };
}

describe("getProfileCompleteness", () => {
  it("detects missing location when only country is provided", () => {
    const user = {
      id: "1",
      displayName: "Test",
      birthDate: "1999-03-15",
      gender: "male",
      bio: "Hello",
      location: { country: "Indonesia" },
      interests: ["Hiking"],
      mediaUrls: [{ url: "test", type: "image", uploadedAt: "2024-01-01" }],
    };
    const result = getProfileCompleteness(user as any);
    expect(result.complete).toBe(false);
    expect(result.missing).toContain("location");
  });

  it("accepts GPS coordinates as valid location", () => {
    const user = {
      id: "1",
      displayName: "Test",
      birthDate: "1999-03-15",
      gender: "male",
      bio: "Hello",
      location: { latitude: -6.2, longitude: 106.8 },
      interests: ["Hiking"],
      mediaUrls: [{ url: "test", type: "image", uploadedAt: "2024-01-01" }],
    };
    const result = getProfileCompleteness(user as any);
    expect(result.complete).toBe(true);
    expect(result.missing).toEqual([]);
  });
});

describe("ensureUserExists", () => {
  const consoleErrorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => {});
  const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

  beforeEach(() => {
    consoleErrorSpy.mockClear();
    consoleLogSpy.mockClear();
  });

  afterEach(() => {
    consoleErrorSpy.mockClear();
    consoleLogSpy.mockClear();
  });

  it("creates user and logs info when 404 (new user)", async () => {
    const ctx = mockCtx();
    const env = {
      API_SERVICE: createMockApiService({
        "/users/123": () =>
          new Response(JSON.stringify({ error: "Not found" }), { status: 404 }),
        "/users": () =>
          new Response(
            JSON.stringify({ user: { id: "123", displayName: "Test" } }),
            {
              status: 200,
            },
          ),
      }),
    } as any;

    const result = await ensureUserExists(ctx, env);

    expect(result).not.toBeNull();
    expect(result!.user.id).toBe("123");
    expect(result!.created).toBe(true);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining("User not found, will create"),
    );
  });
});

// ================================================================
// parseBirthDate
// ================================================================

describe("parseBirthDate", () => {
  it("accepts 29.02 on leap year", () => {
    const result = parseBirthDate("29.02.2012");
    expect(result).not.toBeNull();
    expect(result!.day).toBe(29);
    expect(result!.month).toBe(2);
    expect(result!.year).toBe(2012);
  });

  it("rejects age 11 exactly", () => {
    const now = new Date();
    // 11 years ago + 1 day to ensure age is 11
    const under12Year = now.getFullYear() - 11;
    const _date = `01.01.${under12Year}`;
    // If today is Jan 1 and we use Jan 1 => age could be 11 or 12 depending on time
    // Use a date one day after today to guarantee age < 12
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    const month = String(tomorrow.getMonth() + 1).padStart(2, "0");
    const day = String(tomorrow.getDate()).padStart(2, "0");
    const tomorrowDate = `${day}.${month}.${under12Year}`;
    // This should be less than 12 years from now (tomorrow but same year)
    expect(parseBirthDate(tomorrowDate)).toBeNull();
  });

  it("accepts age exactly 80", () => {
    const now = new Date();
    const exact80Year = now.getFullYear() - 80;
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    const exactDate = `${day}.${month}.${exact80Year}`;
    const result = parseBirthDate(exactDate);
    expect(result).not.toBeNull();
  });
});

// ================================================================
// isBirthdayToday
// ================================================================

// ================================================================
// isPhoneVerified
// ================================================================

describe("parseBirthDate validity fuzz", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Bug caught: impossible calendar dates (31.04, 29.02 non-leap)
  // accepted, or valid dates rejected — corrupted ages flow into
  // match age filters. Property: accepted output is always a real
  // calendar date whose computed age passes the 12-80 gate.
  it("never throws and only accepts real calendar dates in age range", () => {
    fc.assert(
      fc.property(
        fc.tuple(
          fc.integer({ min: 0, max: 35 }),
          fc.integer({ min: 0, max: 15 }),
          fc.integer({ min: 1950, max: 2020 }),
        ),
        ([day, month, year]) => {
          const input = `${String(day).padStart(2, "0")}.${String(month).padStart(2, "0")}.${year}`;
          const result = parseBirthDate(input);
          if (result === null) return;
          expect(result.day).toBe(day);
          expect(result.month).toBe(month);
          expect(result.year).toBe(year);
          const date = new Date(result.year, result.month - 1, result.day);
          expect(date.getFullYear()).toBe(result.year);
          expect(date.getMonth()).toBe(result.month - 1);
          expect(date.getDate()).toBe(result.day);
          const age = computeAgeFromBirthDate(result.iso);
          expect(age).toBeDefined();
          expect(age!).toBeGreaterThanOrEqual(12);
          expect(age!).toBeLessThanOrEqual(80);
        },
      ),
      { numRuns: 1000 },
    );
  });
});
