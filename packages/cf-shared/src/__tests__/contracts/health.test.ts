import { describe, it, expect } from "vitest";
import { Schema } from "effect";
import { HealthCheckResponse } from "../../contracts/health.js";

describe("Health Contracts", () => {
  describe("HealthCheckResponse", () => {
    it("should reject response with missing status", () => {
      expect(() => Schema.decodeUnknownSync(HealthCheckResponse)({})).toThrow();
    });

    it("should reject response with non-string status", () => {
      expect(() =>
        Schema.decodeUnknownSync(HealthCheckResponse)({ status: 200 }),
      ).toThrow();
    });
  });
});
