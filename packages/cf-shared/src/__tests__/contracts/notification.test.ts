import { describe, it, expect } from "vitest";
import { Schema } from "effect";
import {
  Notification,
  NotificationType,
  NotificationStatus,
} from "../../contracts/notification.js";

describe("Notification Contracts", () => {
  describe("Notification schema", () => {
    it("should reject notification with missing type", () => {
      const invalid = { id: "n1", userId: "u1" };
      expect(() => Schema.decodeUnknownSync(Notification)(invalid)).toThrow();
    });

    it("should reject notification with invalid type", () => {
      const invalid = { id: "n1", userId: "u1", type: "SPAM" };
      expect(() => Schema.decodeUnknownSync(Notification)(invalid)).toThrow();
    });
  });

  describe("NotificationType enum", () => {
    it.each([
      "UNSPECIFIED",
      "MUTUAL_MATCH",
      "NEW_LIKE",
      "MATCH_REMINDER",
      "PROFILE_INCOMPLETE",
      "WELCOME",
      "SYSTEM",
      "REENGAGEMENT_GENTLE",
      "REENGAGEMENT_URGENT",
      "REENGAGEMENT_LAST_CHANCE",
    ] as const)("should accept %s", (type) => {
      expect(() =>
        Schema.decodeUnknownSync(NotificationType)(type),
      ).not.toThrow();
    });

    it("should reject unknown notification type", () => {
      expect(() =>
        Schema.decodeUnknownSync(NotificationType)("FAKE"),
      ).toThrow();
    });
  });

  describe("NotificationStatus enum", () => {
    it.each([
      "UNSPECIFIED",
      "PENDING",
      "PROCESSING",
      "DELIVERED",
      "FAILED",
      "DLQ",
    ] as const)("should accept %s", (status) => {
      expect(() =>
        Schema.decodeUnknownSync(NotificationStatus)(status),
      ).not.toThrow();
    });

    it("should reject unknown status", () => {
      expect(() =>
        Schema.decodeUnknownSync(NotificationStatus)("DONE"),
      ).toThrow();
    });
  });
});
