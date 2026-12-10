import { describe, it, expect } from "vitest";
import { expectedStarsForPayload } from "../payments.js";

// Bug caught: a forwarded invoice link paid by the wrong account (or at
// the wrong amount) used to be accepted at pre-checkout and silently
// discarded after the stars had already moved.
describe("expectedStarsForPayload", () => {
  it("accepts dm_credit payloads at 50 stars per credit for the buyer", () => {
    expect(expectedStarsForPayload("dm_credit_u1_1_u2", "u1")).toBe(50);
    expect(expectedStarsForPayload("dm_credit_u1_3_u2", "u1")).toBe(150);
  });

  it("rejects dm_credit payloads paid by someone else", () => {
    expect(expectedStarsForPayload("dm_credit_u1_1_u2", "u9")).toBeNull();
  });

  it("accepts premium payloads at list price for the buyer only", () => {
    expect(expectedStarsForPayload("premium_u1_premium", "u1")).toBe(500);
    expect(expectedStarsForPayload("premium_u1_premium_plus", "u1")).toBe(1000);
    expect(expectedStarsForPayload("premium_u1_premium", "u2")).toBeNull();
    expect(expectedStarsForPayload("premium_u1_gold", "u1")).toBeNull();
  });

  it("accepts gift_premium payloads at tier price for the buyer only", () => {
    expect(expectedStarsForPayload("gift_premium_u1_u2_premium", "u1")).toBe(
      500,
    );
    expect(
      expectedStarsForPayload("gift_premium_u1_u2_premium_plus", "u1"),
    ).toBe(1000);
    expect(
      expectedStarsForPayload("gift_premium_u1_u2_premium", "u3"),
    ).toBeNull();
  });

  it("accepts gift payloads at the gift's star price for the sender only", () => {
    expect(expectedStarsForPayload("gift_u1_u2_rose", "u1")).toBe(10);
    expect(expectedStarsForPayload("gift_u1_u2_diamond", "u1")).toBe(100);
    expect(expectedStarsForPayload("gift_u1_u2_rose", "u2")).toBeNull();
    expect(expectedStarsForPayload("gift_u1_u2_yacht", "u1")).toBeNull();
  });

  it("rejects unknown payload shapes", () => {
    expect(expectedStarsForPayload("whatever_u1", "u1")).toBeNull();
    expect(expectedStarsForPayload("", "u1")).toBeNull();
    expect(expectedStarsForPayload("dm_credit_u1_x_u2", "u1")).toBeNull();
  });
});
