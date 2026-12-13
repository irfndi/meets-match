import { describe, it, expect } from "vitest";
import {
  isStringValue,
  isNumberValue,
  isBooleanValue,
  isRecordValue,
  parseNotificationPayload,
  isMediaItemValue,
  isMediaUrlsValue,
  isStringArrayValue,
} from "../guards.js";

// Bug class caught: the hand-rolled guards replacing Schema decode must
// reject the same malformed shapes — a permissive guard here silently
// admits wrong-typed values into typed code paths downstream.
describe("guards", () => {
  it("scalar guards accept only their own primitive", () => {
    expect(isStringValue("x")).toBe(true);
    expect(isStringValue(1)).toBe(false);
    expect(isStringValue(null)).toBe(false);
    expect(isNumberValue(1.5)).toBe(true);
    expect(isNumberValue("1")).toBe(false);
    expect(isNumberValue(null)).toBe(false);
    expect(isBooleanValue(true)).toBe(true);
    expect(isBooleanValue(false)).toBe(true);
    expect(isBooleanValue(0)).toBe(false);
    expect(isBooleanValue("true")).toBe(false);
  });

  it("parseNotificationPayload accepts flat scalar records only", () => {
    expect(parseNotificationPayload({ days: "3" })).toEqual({ days: "3" });
    expect(parseNotificationPayload({ n: 1, b: true })).toEqual({
      n: 1,
      b: true,
    });
    expect(parseNotificationPayload({})).toEqual({});
    expect(parseNotificationPayload({ nested: { a: 1 } })).toBeUndefined();
    expect(parseNotificationPayload({ list: [1] })).toBeUndefined();
    expect(parseNotificationPayload([1, 2])).toBeUndefined();
    expect(parseNotificationPayload("days")).toBeUndefined();
    expect(parseNotificationPayload(null)).toBeUndefined();
  });

  it("media and string-array guards mirror the stored shapes", () => {
    expect(isMediaItemValue({ url: "https://x/a.jpg", type: "image" })).toBe(
      true,
    );
    // Extra stored keys (uploadedAt) are ignored, as Schema.Struct did.
    expect(
      isMediaItemValue({
        url: "https://x/a.jpg",
        type: "image",
        uploadedAt: "2026-01-01",
      }),
    ).toBe(true);
    expect(isMediaItemValue({ url: 1, type: "image" })).toBe(false);
    expect(isMediaUrlsValue([{ url: "u", type: "image" }])).toBe(true);
    expect(isMediaUrlsValue(["https://x/a.jpg"])).toBe(true);
    expect(isMediaUrlsValue([{}])).toBe(false);
    expect(isMediaUrlsValue("nope")).toBe(false);
    expect(isStringArrayValue(["a", "b"])).toBe(true);
    expect(isStringArrayValue(["a", 1])).toBe(false);
    expect(isStringArrayValue("a")).toBe(false);
  });

  it("isRecordValue excludes null but includes arrays (documented)", () => {
    expect(isRecordValue({})).toBe(true);
    expect(isRecordValue([])).toBe(true);
    expect(isRecordValue(null)).toBe(false);
    expect(isRecordValue("x")).toBe(false);
  });
});
