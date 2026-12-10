type TestRowValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | TestRowValue[]
  | { [key: string]: TestRowValue };

interface TestRow {
  [key: string]: TestRowValue;
}

import { describe, it, expect } from "vitest";
import { BlockRepository } from "../block.js";
import { createMockD1, runEffect } from "@meetsmatch/cf-shared/testing";
import { ValidationError } from "@meetsmatch/cf-shared";

describe("BlockRepository", () => {
  function createRepo(rows: Array<TestRow> = []) {
    const db = createMockD1((sql) => {
      if (sql.includes("SELECT blocked_id")) return { results: rows };
      if (sql.includes("SELECT 1 FROM blocks"))
        return { results: rows.length > 0 ? [{ c: 1 }] : [] };
      if (sql.includes("COUNT(*)")) return { results: [{ c: rows.length }] };
      return { results: rows };
    });
    return { repo: new BlockRepository(db), db };
  }

  describe("block", () => {
    it("prevents self-blocking", async () => {
      const { repo } = createRepo();
      await expect(
        runEffect(repo.block({ blockerId: "u1", blockedId: "u1" })),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe("unblock", () => {
    it("prevents self-unblocking", async () => {
      const { repo } = createRepo();
      await expect(
        runEffect(repo.unblock({ blockerId: "u1", blockedId: "u1" })),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe("isBlocked", () => {
    it("returns true when users have blocked each other", async () => {
      const { repo } = createRepo([{ c: 1 }]);
      const result = await runEffect(
        repo.isBlocked({ userId: "u1", otherUserId: "u2" }),
      );
      expect(result).toBe(true);
    });
  });
});
