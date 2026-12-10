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
import { NotificationRepository } from "../notification.js";
import { createMockD1, runEffect } from "@meetsmatch/cf-shared/testing";

describe("NotificationRepository", () => {
  function createRepo(rows: Array<TestRow> = []) {
    const db = createMockD1((sql, values) => {
      if (sql.includes("SELECT * FROM notifications WHERE id")) {
        return { results: rows };
      }
      if (sql.includes("SUM(status =")) {
        const count = (st: string) =>
          rows.filter(
            (r) => String(r.status).toLowerCase() === st.toLowerCase(),
          ).length;
        return {
          results: [
            {
              pending: count("pending"),
              processing: count("processing"),
              delivered: count("delivered"),
              failed: count("failed"),
              dlq: count("dlq"),
            },
          ],
        };
      }
      if (sql.includes("COUNT(*)")) {
        const statusMatch = sql.match(/status = '(\w+)'/);
        const status = statusMatch ? statusMatch[1] : null;
        const count = status
          ? rows.filter(
              (r) => String(r.status).toLowerCase() === status.toLowerCase(),
            ).length
          : rows.length;
        return { results: [{ c: count }] };
      }
      if (sql.includes("SELECT id FROM notifications WHERE status = 'dlq'")) {
        const dlqRows = rows.filter((r) => r.status === "dlq");
        const limit = values[0] ? Number(values[0]) : dlqRows.length;
        return { results: dlqRows.slice(0, limit) };
      }
      return { results: rows };
    });
    return { repo: new NotificationRepository(db), db };
  }

  function makeRow(overrides: TestRow = {}) {
    return {
      id: "n1",
      user_id: "u1",
      type: "NEW_LIKE",
      channel: "TELEGRAM",
      payload: '{"msg":"hello"}',
      status: "pending",
      attempt_count: 0,
      max_attempts: 5,
      created_at: "2026-01-01T00:00:00Z",
      ...overrides,
    };
  }

  describe("getQueueStats", () => {
    it("returns counts by status", async () => {
      const { repo } = createRepo([
        makeRow({ status: "pending" }),
        makeRow({ status: "pending" }),
        makeRow({ status: "delivered" }),
        makeRow({ status: "failed" }),
        makeRow({ status: "dlq" }),
      ]);
      const result = await runEffect(repo.getQueueStats());
      expect(result.pendingCount).toBe(2);
      expect(result.processingCount).toBe(0);
      expect(result.deliveredCount).toBe(1);
      expect(result.failedCount).toBe(1);
      expect(result.dlqCount).toBe(1);
    });
  });

  describe("replayDLQ", () => {
    it("replays DLQ messages up to limit", async () => {
      const { repo } = createRepo([
        makeRow({ status: "dlq", id: "d1" }),
        makeRow({ status: "dlq", id: "d2" }),
        makeRow({ status: "dlq", id: "d3" }),
      ]);
      const result = await runEffect(repo.replayDLQ({ limit: 2 }));
      expect(result).toBe(2);
    });
  });
});
