import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createLogger } from "../structured-log.js";

describe("structured logging", () => {
  const logs: Array<{ level: string; json: string }> = [];

  beforeEach(() => {
    logs.length = 0;
    vi.spyOn(console, "error").mockImplementation((...args) => {
      logs.push({ level: "error", json: String(args[0]) });
    });
    vi.spyOn(console, "warn").mockImplementation((...args) => {
      logs.push({ level: "warn", json: String(args[0]) });
    });
    vi.spyOn(console, "log").mockImplementation((...args) => {
      logs.push({ level: "info", json: String(args[0]) });
    });
    vi.spyOn(console, "debug").mockImplementation((...args) => {
      logs.push({ level: "debug", json: String(args[0]) });
    });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-17T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("serializes non-Error exceptions", () => {
    const logger = createLogger("cf-api");
    logger.error("dbQuery", "Failed", undefined, "connection timeout");
    const entry = JSON.parse(logs[0].json);
    expect(entry.error).toEqual({
      name: "Unknown",
      message: "connection timeout",
    });
  });

  it("serializes numeric exceptions", () => {
    const logger = createLogger("cf-api");
    logger.error("dbQuery", "Failed", undefined, 500);
    const entry = JSON.parse(logs[0].json);
    expect(entry.error).toEqual({
      name: "Unknown",
      message: "500",
    });
  });

  it("serializes Error with stack trace", () => {
    const logger = createLogger("cf-api");
    const err = new Error("critical failure");
    logger.error("init", "Startup error", undefined, err);
    const entry = JSON.parse(logs[0].json);
    expect(entry.error).toBeDefined();
    expect(entry.error.name).toBe("Error");
    expect(entry.error.message).toBe("critical failure");
    expect(entry.error.stack).toBeDefined();
    expect(entry.error.stack).toBeTypeOf("string");
  });

  it("truncates long stacks to 400 chars in log output", () => {
    const logger = createLogger("cf-api");
    const err = new Error("deep failure");
    err.stack = `Error: deep failure\n${"    at frame (file.ts:1:1)\n".repeat(100)}`;
    logger.error("deep", "Deep error", undefined, err);
    const entry = JSON.parse(logs[0].json);
    expect(entry.error.stack).toHaveLength(400);
    expect(entry.error.message).toBe("deep failure");
  });
});
