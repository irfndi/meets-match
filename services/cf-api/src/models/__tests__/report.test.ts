import { describe, it, expect } from "vitest";
import { ReportRepository } from "../report.js";
import { createMockD1, runEffect } from "@meetsmatch/cf-shared/testing";

describe("ReportRepository", () => {
  it("returns DatabaseError on failure", async () => {
    const db = createMockD1(() => {
      throw new Error("DB down");
    });
    const repo = new ReportRepository(db);
    await expect(
      runEffect(repo.create({ reporterId: "u1", reportedId: "u2" })),
    ).rejects.toThrow();
  });
});
