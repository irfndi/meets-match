import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { haversine } from "../match.js";
import { GeocodingService } from "../geocoding.js";
import { createMockKV } from "@meetsmatch/cf-shared/testing";
import { haversineDistanceKm } from "@meetsmatch/cf-shared";

// Bug class caught: near-antipodal float rounding pushes the haversine
// `a` term above 1, and sqrt(1 - a) produced NaN distances that
// poisoned match scoring/sorting. Also pins the three historical
// copies to agreement (they now share one clamped implementation).
describe("haversine properties", () => {
  const lat = fc.double({ min: -90, max: 90, noNaN: true });
  const lon = fc.double({ min: -180, max: 180, noNaN: true });
  const point = fc.record({ lat, lon });

  it("never returns NaN and stays within [0, pi*R]", () => {
    fc.assert(
      fc.property(point, point, (a, b) => {
        const d = haversine(a.lat, a.lon, b.lat, b.lon);
        expect(Number.isFinite(d)).toBe(true);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThanOrEqual(Math.PI * 6371 + 1e-6);
      }),
      { numRuns: 1000 },
    );
  });

  it("is symmetric and zero for identical points", () => {
    fc.assert(
      fc.property(lat, lon, (la, lo) => {
        expect(haversine(la, lo, la, lo)).toBe(0);
      }),
      { numRuns: 200 },
    );
    fc.assert(
      fc.property(point, point, (a, b) => {
        expect(haversine(a.lat, a.lon, b.lat, b.lon)).toBeCloseTo(
          haversine(b.lat, b.lon, a.lat, a.lon),
          9,
        );
      }),
      { numRuns: 500 },
    );
  });

  it("handles antipodal and pole corner cases without NaN", () => {
    const corners: Array<[number, number, number, number]> = [
      [0, 0, 0, 180],
      [45, 0, -45, 180],
      [90, 0, -90, 0],
      [89.999, 0, -89.999, 180],
      [0, 179.999, 0, -179.999],
      [-90, 180, 90, -180],
    ];
    for (const [la1, lo1, la2, lo2] of corners) {
      const d = haversine(la1, lo1, la2, lo2);
      expect(Number.isFinite(d)).toBe(true);
      expect(d).toBeGreaterThanOrEqual(0);
    }
    expect(haversine(0, 0, 0, 180)).toBeCloseTo(Math.PI * 6371, 6);
  });

  it("matches the shared implementation and GeocodingService.calculateDistance", () => {
    const svc = new GeocodingService(createMockKV() as never);
    fc.assert(
      fc.property(point, point, (a, b) => {
        const expected = haversineDistanceKm(a.lat, a.lon, b.lat, b.lon);
        expect(haversine(a.lat, a.lon, b.lat, b.lon)).toBe(expected);
        expect(
          svc.calculateDistance(
            { latitude: a.lat, longitude: a.lon, city: "A", country: "X" },
            { latitude: b.lat, longitude: b.lon, city: "B", country: "Y" },
          ),
        ).toBe(expected);
      }),
      { numRuns: 500 },
    );
  });
});
