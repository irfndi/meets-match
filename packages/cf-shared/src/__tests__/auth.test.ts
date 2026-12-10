import { describe, it, expect } from "vitest";
import { secretsEqual } from "../auth.js";

// Bug caught: plain !== secret compares leak matching prefixes through
// response timing and short-circuit on length mismatch.
describe("secretsEqual", () => {
  it("matches identical secrets", async () => {
    await expect(secretsEqual("s3cret-value", "s3cret-value")).resolves.toBe(
      true,
    );
  });

  it("rejects different secrets of the same length", async () => {
    await expect(secretsEqual("s3cret-value", "s3cret-valuf")).resolves.toBe(
      false,
    );
  });

  it("rejects different-length secrets", async () => {
    await expect(secretsEqual("short", "short-but-longer")).resolves.toBe(
      false,
    );
  });

  it("never matches empty or missing secrets", async () => {
    await expect(secretsEqual("", "")).resolves.toBe(false);
    await expect(secretsEqual(null, "s3cret")).resolves.toBe(false);
    await expect(secretsEqual("s3cret", undefined)).resolves.toBe(false);
    await expect(secretsEqual(undefined, undefined)).resolves.toBe(false);
  });
});
