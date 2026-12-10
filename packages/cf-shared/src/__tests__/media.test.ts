import { describe, it, expect, vi } from "vitest";
import {
  buildMediaKey,
  buildMediaPublicUrl,
  extractMediaKeyFromUrl,
} from "../media.js";

describe("media utilities", () => {
  beforeAll(() => {
    vi.stubGlobal("crypto", {
      randomUUID: vi.fn(() => "test-uuid-1234"),
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-15T10:30:00Z"));
  });

  afterAll(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe("buildMediaPublicUrl", () => {
    it("concatenates CDN base with key", () => {
      const url = buildMediaPublicUrl("user/123.jpg");
      expect(url).toBe(
        "https://pub-15c733bf3c734c6ea7fc120d0becd3ed.r2.dev/user/123.jpg",
      );
    });
  });

  describe("extractMediaKeyFromUrl", () => {
    it("returns null for non-CDN URLs", () => {
      expect(
        extractMediaKeyFromUrl("https://example.com/image.jpg"),
      ).toBeNull();
      expect(extractMediaKeyFromUrl("random-string")).toBeNull();
    });

    it("returns null for URL that is exactly the CDN base with trailing slash", () => {
      expect(
        extractMediaKeyFromUrl(
          "https://pub-15c733bf3c734c6ea7fc120d0becd3ed.r2.dev/",
        ),
      ).toBeNull();
    });

    it("returns null for URL that is exactly the CDN base without trailing slash", () => {
      expect(
        extractMediaKeyFromUrl(
          "https://pub-15c733bf3c734c6ea7fc120d0becd3ed.r2.dev",
        ),
      ).toBeNull();
    });
  });

  describe("buildMediaKey — error handling", () => {
    it("throws for userId with special characters", () => {
      expect(() => buildMediaKey("user/../etc", "jpg")).toThrow(
        "Invalid userId for media key",
      );
      expect(() => buildMediaKey("user with spaces", "jpg")).toThrow(
        "Invalid userId for media key",
      );
      expect(() => buildMediaKey("user@domain", "jpg")).toThrow(
        "Invalid userId for media key",
      );
    });

    it("throws for empty userId", () => {
      expect(() => buildMediaKey("", "jpg")).toThrow(
        "Invalid userId for media key",
      );
    });

    it("throws for empty extension", () => {
      expect(() => buildMediaKey("user1", "")).toThrow(
        "Invalid extension for media key",
      );
    });
  });
});
