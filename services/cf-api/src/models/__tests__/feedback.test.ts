import { describe, it, expect } from "vitest";
import { FeedbackRepository } from "../feedback.js";
import { createMockD1, runEffect } from "@meetsmatch/cf-shared/testing";

describe("FeedbackRepository", () => {
  it("returns DatabaseError on failure", async () => {
    const db = createMockD1(() => {
      throw new Error("DB down");
    });
    const repo = new FeedbackRepository(db);
    await expect(runEffect(repo.create({ userId: "u1" }))).rejects.toThrow();
  });
});
