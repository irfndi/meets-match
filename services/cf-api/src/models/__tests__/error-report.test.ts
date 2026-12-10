import { describe, it, expect } from "vitest";
import { ErrorReportRepository } from "../error-report.js";
import { createMockD1, runEffect } from "@meetsmatch/cf-shared/testing";
import { NotFoundError } from "@meetsmatch/cf-shared";

describe("ErrorReportRepository", () => {
  function createRepo(handler?: Parameters<typeof createMockD1>[0]) {
    const db = createMockD1(handler);
    return { repo: new ErrorReportRepository(db), db };
  }

  it("skips markAlertsSent when ids empty", async () => {
    const { repo, db } = createRepo();
    await runEffect(repo.markAlertsSent([]));
    expect(db._captured.length).toBe(0);
  });

  it("returns DatabaseError on create failure", async () => {
    const { repo } = createRepo(() => {
      throw new Error("DB down");
    });
    await expect(
      runEffect(repo.create({ reporterId: "u1" })),
    ).rejects.toThrow();
  });

  it("throws NotFoundError when updating nonexistent report", async () => {
    const { repo } = createRepo(() => ({ results: [], meta: { changes: 0 } }));
    await expect(
      runEffect(repo.updateStatus("nonexistent", "reviewed")),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
