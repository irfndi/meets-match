import { describe, it, expect } from "vitest";
import { Schema } from "effect";
import {
  Match,
  MatchStatus,
  MatchAction,
  GetMatchListResponse,
  CreateMatchRequest,
} from "../../contracts/match.js";

const validMatch = {
  id: "match-1",
  user1Id: "user-1",
  user2Id: "user-2",
  status: "PENDING" as const,
  score: 0.85,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
  matchedAt: "2025-01-01T00:00:00Z",
  user1Action: "LIKE" as const,
  user2Action: "NONE" as const,
};

describe("Match Contracts", () => {
  describe("Match schema", () => {
    it("should reject match with missing user1Id", () => {
      const invalid = { id: "m1", user2Id: "u2" };
      expect(() => Schema.decodeUnknownSync(Match)(invalid)).toThrow();
    });
  });

  describe("MatchStatus enum", () => {
    it.each(["PENDING", "MATCHED", "REJECTED"] as const)(
      "should accept %s",
      (status) => {
        expect(() =>
          Schema.decodeUnknownSync(MatchStatus)(status),
        ).not.toThrow();
      },
    );

    it("should reject invalid status", () => {
      expect(() => Schema.decodeUnknownSync(MatchStatus)("BLOCKED")).toThrow();
    });
  });

  describe("MatchAction enum", () => {
    it.each(["LIKE", "DISLIKE", "SKIP", "NONE"] as const)(
      "should accept %s",
      (action) => {
        expect(() =>
          Schema.decodeUnknownSync(MatchAction)(action),
        ).not.toThrow();
      },
    );

    it("should reject invalid action", () => {
      expect(() =>
        Schema.decodeUnknownSync(MatchAction)("SUPER_LIKE"),
      ).toThrow();
    });

    it("should reject invalid action in match user1Action", () => {
      const invalid = {
        ...validMatch,
        user1Action: "INVALID",
      };
      expect(() => Schema.decodeUnknownSync(Match)(invalid)).toThrow();
    });
  });

  describe("CreateMatchRequest / CreateMatchResponse", () => {
    it("should reject CreateMatchRequest with missing user2Id", () => {
      expect(() =>
        Schema.decodeUnknownSync(CreateMatchRequest)({ user1Id: "u1" }),
      ).toThrow();
    });
  });

  describe("Match with likeMessage", () => {
    it("should reject likeMessage with missing fromUserId", () => {
      const invalid = {
        ...validMatch,
        likeMessage: {
          text: "Hello",
          createdAt: "2025-01-01T00:00:00Z",
        },
      };
      expect(() => Schema.decodeUnknownSync(Match)(invalid)).toThrow();
    });
  });

  describe("GetMatchListResponse", () => {
    it("should reject response with non-array matches", () => {
      expect(() =>
        Schema.decodeUnknownSync(GetMatchListResponse)({
          matches: "invalid",
        }),
      ).toThrow();
    });
  });
});
