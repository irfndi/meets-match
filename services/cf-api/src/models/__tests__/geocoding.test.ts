import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GeocodingService } from "../geocoding.js";
import { createMockKV } from "@meetsmatch/cf-shared/testing";
import { runEffect } from "@meetsmatch/cf-shared/testing";

describe("GeocodingService", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeService(kvData: Record<string, string> = {}) {
    const kv = createMockKV(kvData);
    return { service: new GeocodingService(kv as any), kv };
  }

  describe("searchCities", () => {
    it("returns cached results when available", async () => {
      const cached = [
        { latitude: 40.7, longitude: -74, city: "New York", country: "USA" },
      ];
      const { service } = makeService({
        "geo:search:New York:en:1": JSON.stringify(cached),
      });
      const result = await runEffect(
        service.searchCities("New York", { limit: 1 }),
      );
      expect(result).toEqual(cached);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("skips results without city or country", async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { lat: "0", lon: "0", address: {} },
          {
            lat: "40",
            lon: "-74",
            address: { city: "Boston", country: "USA" },
          },
        ],
      });

      const { service } = makeService();
      const result = await runEffect(
        service.searchCities("test", { limit: 5 }),
      );
      expect(result).toHaveLength(1);
      expect(result[0].city).toBe("Boston");
    });

    it("deduplicates by city+country", async () => {
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: async () => [
          { lat: "40", lon: "-74", address: { city: "NYC", country: "USA" } },
          {
            lat: "40.1",
            lon: "-74.1",
            address: { city: "NYC", country: "USA" },
          },
        ],
      });

      const { service } = makeService();
      const result = await runEffect(service.searchCities("nyc", { limit: 5 }));
      expect(result).toHaveLength(1);
    });
  });

  describe("reverseGeocode", () => {
    it("returns cached result when available", async () => {
      const cached = {
        latitude: 40.7,
        longitude: -74,
        city: "NYC",
        country: "USA",
      };
      const { service } = makeService({
        "geo:reverse:40.700000:-74.000000": JSON.stringify(cached),
      });
      const result = await runEffect(service.reverseGeocode(40.7, -74));
      expect(result).toEqual(cached);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
