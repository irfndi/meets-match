import { describe, it, expect } from "vitest";
import { NotFoundError, ValidationError, DatabaseError } from "../errors.js";

describe("Errors", () => {
  describe("NotFoundError", () => {
    it("should have distinct _tag for discriminated union matching", () => {
      const err = new NotFoundError("Notification", "789");
      expect(err._tag).toBe("NotFoundError");
    });
  });

  describe("ValidationError", () => {
    it("should have distinct _tag from other errors", () => {
      const notFound = new NotFoundError("User", "1");
      const validation = new ValidationError("email", "bad");
      expect(validation._tag).not.toBe(notFound._tag);
    });
  });

  describe("Error discrimination (Effect catchTag pattern)", () => {
    it("should allow discriminating between error types", () => {
      const errors = [
        new NotFoundError("User", "1"),
        new ValidationError("name", "required"),
        new DatabaseError("QUERY", new Error("timeout")),
      ];

      const notFoundErrors = errors.filter((e) => e._tag === "NotFoundError");
      const validationErrors = errors.filter(
        (e) => e._tag === "ValidationError",
      );
      const databaseErrors = errors.filter((e) => e._tag === "DatabaseError");

      expect(notFoundErrors).toHaveLength(1);
      expect(validationErrors).toHaveLength(1);
      expect(databaseErrors).toHaveLength(1);
    });
  });
});
