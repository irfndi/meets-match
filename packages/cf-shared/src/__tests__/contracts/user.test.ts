import { describe, it, expect } from "vitest";
import { Schema } from "effect";
import {
  User,
  Gender,
  Location,
  SubscriptionTier,
  CreateUserRequest,
  UpdateLastActiveRequest,
} from "../../contracts/user.js";

const validUser = {
  id: "user-1",
  username: "johndoe",
  displayName: "John",
  lastName: "Doe",
  bio: "Hello world",
  age: 30,
  gender: "male" as const,
  interests: ["coding", "music"],
  mediaUrls: [
    {
      url: "https://example.com/photo.jpg",
      type: "image",
      uploadedAt: "2025-01-01T00:00:00Z",
    },
  ],
  location: {
    latitude: 40.7128,
    longitude: -74.006,
    city: "New York",
    country: "US",
    lastUpdated: "2025-01-01T00:00:00Z",
  },
  preferences: {
    minAge: 18,
    maxAge: 50,
    genderPreference: ["female"],
    relationshipType: ["serious"],
    maxDistance: 50,
    notificationsEnabled: true,
  },
  isActive: true,
  isSleeping: false,
  isProfileComplete: true,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
  lastActive: "2025-01-01T00:00:00Z",
};

describe("User Contracts", () => {
  describe("User schema", () => {
    it("should reject user with wrong type for required field", () => {
      const invalid = { id: 123 }; // id must be string
      expect(() => Schema.decodeUnknownSync(User)(invalid)).toThrow();
    });

    it("should reject user with missing required field", () => {
      const invalid = {}; // missing id
      expect(() => Schema.decodeUnknownSync(User)(invalid)).toThrow();
    });

    it("should reject invalid gender enum value", () => {
      const invalid = { id: "user-x", gender: "unicorn" };
      expect(() => Schema.decodeUnknownSync(User)(invalid)).toThrow();
    });

    it("should reject age as string instead of number", () => {
      const invalid = { id: "user-x", age: "30" };
      expect(() => Schema.decodeUnknownSync(User)(invalid)).toThrow();
    });

    it("should reject non-array interests", () => {
      const invalid = { id: "user-x", interests: "coding" };
      expect(() => Schema.decodeUnknownSync(User)(invalid)).toThrow();
    });
  });

  describe("Gender schema", () => {
    it.each(["male", "female", "other", "prefer_not_to_say"] as const)(
      "should accept %s",
      (value) => {
        expect(() => Schema.decodeUnknownSync(Gender)(value)).not.toThrow();
      },
    );

    it("should reject invalid gender", () => {
      expect(() => Schema.decodeUnknownSync(Gender)("unknown")).toThrow();
    });
  });

  describe("Location schema", () => {
    it("should reject partial coordinates (only latitude or only longitude)", () => {
      expect(() =>
        Schema.decodeUnknownSync(Location)({
          latitude: 0,
          city: "Jakarta",
        }),
      ).toThrow();
      expect(() =>
        Schema.decodeUnknownSync(Location)({
          longitude: 0,
          city: "Jakarta",
        }),
      ).toThrow();
    });
  });

  describe("CreateUserRequest / CreateUserResponse", () => {
    it("should reject CreateUserRequest with missing user", () => {
      expect(() => Schema.decodeUnknownSync(CreateUserRequest)({})).toThrow();
    });
  });

  describe("SubscriptionTier schema", () => {
    it.each(["free", "premium", "premium_plus"] as const)(
      "should accept %s",
      (tier) => {
        expect(() =>
          Schema.decodeUnknownSync(SubscriptionTier)(tier),
        ).not.toThrow();
      },
    );

    it("should reject invalid tier", () => {
      expect(() =>
        Schema.decodeUnknownSync(SubscriptionTier)("gold"),
      ).toThrow();
    });
  });

  describe("UpdateLastActiveRequest / UpdateLastActiveResponse", () => {
    it("should reject UpdateLastActiveRequest with missing userId", () => {
      expect(() =>
        Schema.decodeUnknownSync(UpdateLastActiveRequest)({}),
      ).toThrow();
    });
  });

  describe("User mediaUrls validation", () => {
    it("should reject media item with invalid type", () => {
      const invalid = {
        ...validUser,
        mediaUrls: [
          {
            url: "https://example.com/file.pdf",
            type: "document",
            uploadedAt: "2025-01-01T00:00:00Z",
          },
        ],
      };
      expect(() => Schema.decodeUnknownSync(User)(invalid)).toThrow();
    });
  });

  describe("Location schema — source field", () => {
    it("should reject invalid source value", () => {
      const loc = { latitude: 1, longitude: 2, source: "manual" };
      expect(() => Schema.decodeUnknownSync(Location)(loc)).toThrow();
    });
  });
});
