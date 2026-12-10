import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  classifySeverity,
  sendImmediateAlert,
  sendAggregatedAlerts,
} from "../admin-alerts.js";

function createMockApiService(responseMap: Record<string, () => Response>) {
  const sortedPatterns = Object.entries(responseMap).sort(
    (a, b) => b[0].length - a[0].length,
  );
  return {
    fetch: vi.fn().mockImplementation((req: Request) => {
      const url = String(req.url ?? "");
      for (const [pattern, factory] of sortedPatterns) {
        if (url.includes(pattern)) {
          return Promise.resolve(factory());
        }
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    }),
  };
}

describe("classifySeverity", () => {
  it("returns silent for silenced sources (callback_query)", () => {
    expect(classifySeverity({ action: "callback_query" })).toBe("silent");
  });

  it("returns high for gift_payment", () => {
    expect(classifySeverity({ action: "gift_payment" })).toBe("high");
  });

  it("returns low for unrecognized sources", () => {
    expect(classifySeverity({ action: "random_action" })).toBe("low");
  });
});

describe("sendImmediateAlert", () => {
  beforeEach(() => {
    (globalThis as any).fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ) as any;
  });

  it("does nothing when ADMIN_CHAT_ID is not set", async () => {
    const env = {
      ADMIN_CHAT_ID: undefined,
      BOT_TOKEN: "test-token",
    } as any;

    await sendImmediateAlert(env, {
      traceId: "TRACE001",
      userId: "123",
      source: "match_action",
      severity: "high",
      message: "Test alert",
    });

    expect((globalThis as any).fetch).not.toHaveBeenCalled();
  });
});

describe("sendAggregatedAlerts", () => {
  beforeEach(() => {
    (globalThis as any).fetch = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ) as any;
  });

  it("sends summary and marks alerts as sent", async () => {
    const env = {
      ADMIN_CHAT_ID: "admin123",
      BOT_TOKEN: "test-token",
      API_SERVICE: createMockApiService({
        "/error-reports/mark-sent": () =>
          new Response(JSON.stringify({ ok: true }), { status: 200 }),
        "/error-reports/summary": () =>
          new Response(
            JSON.stringify({
              severity: "low",
              count: 5,
              sources: [
                { source: "source_a", count: 3 },
                { source: "source_b", count: 2 },
              ],
              latestAt: "2024-01-01T00:00:00Z",
            }),
            { status: 200 },
          ),
      }),
    } as any;

    await sendAggregatedAlerts(env);

    expect((globalThis as any).fetch).toHaveBeenCalledWith(
      expect.stringContaining("https://api.telegram.org/bot"),
      expect.objectContaining({
        body: expect.stringContaining("Error Report Summary"),
      }),
    );

    const markSentCall = (env.API_SERVICE.fetch as any).mock.calls.find(
      (call: any) => String(call[0].url).includes("mark-sent"),
    );
    expect(markSentCall).toBeDefined();
  });
});
