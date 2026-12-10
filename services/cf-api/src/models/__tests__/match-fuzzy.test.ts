import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { calculateMatchScore } from "../match.js";
import { haversineDistanceKm } from "@meetsmatch/cf-shared";

describe("calculateMatchScore property-based tests", () => {
  const safeString = fc.string({ maxLength: 100 });
  const ageArb = fc.integer({ min: 18, max: 100 });

  it("always returns scores between 0 and 1", () => {
    fc.assert(
      fc.property(
        fc.record({
          id: safeString,
          interests: fc.array(safeString, { maxLength: 10 }),
          location: fc.option(
            fc.record({
              latitude: fc.float({ min: -90, max: 90, noNaN: true }),
              longitude: fc.float({ min: -180, max: 180, noNaN: true }),
            }),
          ),
          preferences: fc.option(
            fc.record({
              maxDistance: fc.float({ min: 1, max: 500, noNaN: true }),
              minAge: ageArb,
              maxAge: ageArb,
              genderPreference: fc.array(
                fc.constantFrom("male", "female", "non-binary"),
              ),
              relationshipType: fc.array(safeString),
            }),
          ),
        }),
        fc.record({
          id: safeString,
          interests: fc.array(safeString, { maxLength: 10 }),
          location: fc.option(
            fc.record({
              latitude: fc.float({ min: -90, max: 90, noNaN: true }),
              longitude: fc.float({ min: -180, max: 180, noNaN: true }),
            }),
          ),
          preferences: fc.option(
            fc.record({
              maxDistance: fc.float({ min: 1, max: 500, noNaN: true }),
              minAge: ageArb,
              maxAge: ageArb,
              genderPreference: fc.array(
                fc.constantFrom("male", "female", "non-binary"),
              ),
              relationshipType: fc.array(safeString),
            }),
          ),
          age: ageArb,
          gender: fc.constantFrom("male", "female", "non-binary"),
        }),
        (user1, user2) => {
          const score = calculateMatchScore(user1 as any, user2 as any);
          expect(score.total).toBeGreaterThanOrEqual(0);
          expect(score.total).toBeLessThanOrEqual(1);
          expect(score.location).toBeGreaterThanOrEqual(0);
          expect(score.location).toBeLessThanOrEqual(1);
          expect(score.interests).toBeGreaterThanOrEqual(0);
          expect(score.interests).toBeLessThanOrEqual(1);
          expect(score.preferences).toBeGreaterThanOrEqual(0);
          expect(score.preferences).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("returns perfect score for identical profiles with matching preferences", () => {
    const profile = {
      id: "u1",
      interests: ["music", "travel"],
      location: { latitude: 0, longitude: 0 },
      preferences: {
        maxDistance: 100,
        minAge: 25,
        maxAge: 25,
        genderPreference: ["female"],
        relationshipType: ["casual"],
      },
      age: 25,
      gender: "female",
    };
    const score = calculateMatchScore(profile as any, profile as any);
    expect(score.total).toBe(1);
  });

  it("returns 0 interests score when no common interests", () => {
    fc.assert(
      fc.property(
        fc.array(safeString, { maxLength: 5 }),
        fc.array(safeString, { maxLength: 5 }),
        (interests1, interests2) => {
          const user1 = {
            id: "u1",
            interests: interests1.filter((i) => !interests2.includes(i)),
          };
          const user2 = {
            id: "u2",
            interests: interests2.filter((i) => !interests1.includes(i)),
          };
          if (user1.interests.length === 0 || user2.interests.length === 0)
            return;
          const score = calculateMatchScore(user1 as any, user2 as any);
          expect(score.interests).toBe(0);
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("calculateMatchScore oracles", () => {
  const interestPool = fc.constantFrom(
    "music",
    "travel",
    "sports",
    "reading",
    "cooking",
    "gaming",
  );

  // Bug caught: interests component drifting from exact Jaccard
  // (dedup/symmetry regressions silently re-rank every match).
  it("interests score equals exact Jaccard similarity", () => {
    fc.assert(
      fc.property(
        fc.array(interestPool, { maxLength: 6 }),
        fc.array(interestPool, { maxLength: 6 }),
        (a, b) => {
          const score = calculateMatchScore(
            { id: "u1", interests: a } as never,
            { id: "u2", interests: b } as never,
          );
          const setA = new Set(a);
          const setB = new Set(b);
          const expected =
            setA.size === 0 || setB.size === 0
              ? 0
              : [...setA].filter((x) => setB.has(x)).length /
                new Set([...setA, ...setB]).size;
          expect(score.interests).toBeCloseTo(expected, 12);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("interests score is symmetric", () => {
    fc.assert(
      fc.property(
        fc.array(interestPool, { maxLength: 6 }),
        fc.array(interestPool, { maxLength: 6 }),
        (a, b) => {
          const ab = calculateMatchScore(
            { id: "u1", interests: a } as never,
            { id: "u2", interests: b } as never,
          );
          const ba = calculateMatchScore(
            { id: "u2", interests: b } as never,
            { id: "u1", interests: a } as never,
          );
          expect(ab.interests).toBe(ba.interests);
        },
      ),
      { numRuns: 200 },
    );
  });

  // Bug caught: location component not following 1 - d/maxDistance
  // (cliff at maxDistance) — users just beyond range scoring > 0 or
  // nearby users scoring 0 after a formula refactor.
  it("location score follows 1 - d/maxDistance and cliffs to 0 beyond it", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 2, noNaN: true }), (lonOffset) => {
        const user1 = {
          id: "u1",
          location: {
            latitude: 0,
            longitude: 0,
            city: "A",
            country: "X",
            source: "gps" as const,
          },
          preferences: { maxDistance: 100 },
        };
        const user2 = {
          id: "u2",
          location: {
            latitude: 0,
            longitude: lonOffset,
            city: "B",
            country: "X",
            source: "gps" as const,
          },
        };
        const score = calculateMatchScore(user1 as never, user2 as never);
        const dist = haversineDistanceKm(0, 0, 0, lonOffset);
        const expected = dist <= 100 ? 1 - dist / 100 : 0;
        expect(score.location).toBeCloseTo(expected, 10);
      }),
      { numRuns: 300 },
    );
  });

  it("location score is non-increasing as the other user moves away", () => {
    const mk = (lon: number) =>
      calculateMatchScore(
        {
          id: "u1",
          location: { latitude: 0, longitude: 0, source: "gps" },
          preferences: { maxDistance: 100 },
        } as never,
        {
          id: "u2",
          location: { latitude: 0, longitude: lon, source: "gps" },
        } as never,
      ).location;
    const scores = [0, 0.1, 0.3, 0.6, 0.9, 1.5].map(mk);
    for (let i = 1; i < scores.length; i++) {
      expect(scores[i]).toBeLessThanOrEqual(scores[i - 1]);
    }
    expect(scores[scores.length - 1]).toBe(0);
  });

  // Bug caught: weights changed silently (0.3/0.4/0.3 contract).
  it("total is the 0.3/0.4/0.3 weighted sum of components", () => {
    const score = calculateMatchScore(
      {
        id: "u1",
        interests: ["music", "travel"],
        location: { latitude: 0, longitude: 0, source: "gps" },
        preferences: {
          maxDistance: 100,
          minAge: 20,
          maxAge: 40,
          genderPreference: ["female"],
        },
      } as never,
      {
        id: "u2",
        interests: ["music", "cooking"],
        location: { latitude: 0, longitude: 0.2, source: "gps" },
        age: 30,
        gender: "female",
      } as never,
    );
    expect(score.total).toBeCloseTo(
      0.3 * score.location + 0.4 * score.interests + 0.3 * score.preferences,
      12,
    );
  });
});
