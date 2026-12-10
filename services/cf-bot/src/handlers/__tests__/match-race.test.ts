import { describe, it, expect } from "vitest";
import {
  createRaceBarrier,
  createRacingMockKV,
} from "@meetsmatch/cf-shared/testing/race-mocks";
import { acquireActionLock, releaseActionLock } from "../match.js";

describe("acquireActionLock race conditions", () => {
  it.skip("prevents double-locking when two calls race (intended behavior)", async () => {
    // TODO: unskip when check-then-set race is fixed.
    // The intended behavior: only one concurrent acquire should succeed.
    const barrier = createRaceBarrier();

    let putCount = 0;
    const kv = createRacingMockKV({
      pauseBeforePut: (key) => {
        if (key === "action_lock:u1" && putCount === 0) {
          putCount++;
          return barrier.promise;
        }
        return undefined;
      },
    });

    const p1 = acquireActionLock(kv, "u1");
    // Wait until first call is paused at put()
    for (let i = 0; i < 100 && putCount === 0; i++) {
      await Promise.resolve();
    }
    expect(putCount).toBe(1);

    const r2 = await acquireActionLock(kv, "u1");

    barrier.resolve();
    const r1 = await p1;

    // Intended invariant: exactly one acquire succeeds
    const successes = [r1, r2].filter(Boolean).length;
    expect(successes).toBe(1);
  });

  it("prevents double-locking when calls are sequential", async () => {
    const kv = createRacingMockKV({});

    const r1 = await acquireActionLock(kv, "u1");
    expect(r1).toBe(true);

    const r2 = await acquireActionLock(kv, "u1");
    expect(r2).toBe(false);
  });

  it("allows re-acquisition after release", async () => {
    const kv = createRacingMockKV({});

    expect(await acquireActionLock(kv, "u1")).toBe(true);
    await releaseActionLock(kv, "u1");
    expect(await acquireActionLock(kv, "u1")).toBe(true);
  });
});
