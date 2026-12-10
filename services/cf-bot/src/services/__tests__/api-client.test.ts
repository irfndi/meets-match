import { describe, it, expect, vi } from "vitest";
import { ApiServiceClient } from "../api-client.js";

/** A JSON-serializable value used for test response/request bodies. */
type JsonData =
  | string
  | number
  | boolean
  | null
  | JsonData[]
  | { [key: string]: JsonData };

// --------------------------------------------------------------------------
// Test helpers
// --------------------------------------------------------------------------

/** Human-readable summary of a Request for assertions. */
interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

async function captureRequest(req: Request): Promise<CapturedRequest> {
  const rawHeaders: Record<string, string> = {};
  req.headers.forEach((val, key) => {
    rawHeaders[key] = val;
  });
  let body: unknown;
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  if (req.body && ct.includes("application/json")) {
    try {
      body = await req.clone().json();
    } catch {
      body = await req.clone().text();
    }
  }
  return {
    url: req.url,
    method: req.method,
    headers: rawHeaders,
    body: body ?? null,
  };
}

/** Create a mock Fetcher whose .fetch() returns a given Response. */
function mockFetcher(response: Response) {
  return {
    fetch: vi
      .fn<(input: Request) => Promise<Response>>()
      .mockResolvedValue(response),
  };
}

/** Shorthand: a successful JSON response. */
function ok(data: JsonData, init?: ResponseInit): Response {
  return new Response(JSON.stringify(data), {
    status: 200,
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
}

// --------------------------------------------------------------------------
// Reusable client creation helpers
// --------------------------------------------------------------------------

type MockFetcher = ReturnType<typeof mockFetcher>;

interface CreatedClient {
  client: ApiServiceClient;
  fetcher: MockFetcher;
}

function createClient(response: Response): CreatedClient {
  const fetcher = mockFetcher(response);
  const client = new ApiServiceClient(fetcher as any);
  return { client, fetcher };
}

async function getLastRequest(fetcher: MockFetcher): Promise<CapturedRequest> {
  expect(fetcher.fetch).toHaveBeenCalledTimes(1);
  const call = fetcher.fetch.mock.calls[0];
  if (!call) throw new Error("fetch was not called");
  const req: Request = call[0] as Request;
  return captureRequest(req);
}

// --------------------------------------------------------------------------
// getUser
// --------------------------------------------------------------------------

describe("getUser", () => {
  it("adds ?fields= projection to the URL when requested", async () => {
    const { client, fetcher } = createClient(ok({ user: { language: "id" } }));
    await client.getUser({ userId: "u1", fields: ["language"] });
    const req = await getLastRequest(fetcher);
    expect(req.url).toBe("http://api/users/u1?fields=language");
  });
});

// --------------------------------------------------------------------------
// createUser
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// updateUser
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// updateLastActive
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// updateLastRemindedAt
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// getPotentialMatches
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// getPendingLikes
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// getMatchList
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// createMatch
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// likeMatch
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// getInteractionStatus
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// recordLike
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// recordDislike
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// getDMStatus
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// sendDM
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// purchaseDMCredits
// --------------------------------------------------------------------------

describe("purchaseDMCredits", () => {
  const response = { granted: true, dmCredits: 10 };

  it("sends POST with amount and chargeId in body and returns parsed JSON", async () => {
    const { client, fetcher } = createClient(ok(response));
    const result = await client.purchaseDMCredits("u1", 5, "charge_1");
    expect(result).toEqual(response);
    const req = await getLastRequest(fetcher);
    expect(req.method).toBe("POST");
    expect(req.url).toBe("http://api/users/u1/purchase-dm-credits");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body).toEqual({ amount: 5, chargeId: "charge_1" });
  });
});

// --------------------------------------------------------------------------
// grantPremium
// --------------------------------------------------------------------------

describe("grantPremium", () => {
  const response = { granted: true };

  it("sends POST with tier, expiresAt and chargeId in body", async () => {
    const { client, fetcher } = createClient(ok(response));
    const result = await client.grantPremium(
      "u1",
      "premium",
      "2026-09-01T00:00:00.000Z",
      "charge_prem_1",
    );
    expect(result).toEqual(response);
    const req = await getLastRequest(fetcher);
    expect(req.method).toBe("POST");
    expect(req.url).toBe("http://api/users/u1/grant-premium");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.body).toEqual({
      tier: "premium",
      expiresAt: "2026-09-01T00:00:00.000Z",
      chargeId: "charge_prem_1",
    });
  });
});

// --------------------------------------------------------------------------
// uploadMedia
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// deleteMedia
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// undoMatch
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// reportUser
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// restoreProfile
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// interact
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// getReferralCode
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// blockUser
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// unblockUser
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// ApiError class
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// Idempotency header tests
// --------------------------------------------------------------------------

// --------------------------------------------------------------------------
// Non-JSON error response handling
// --------------------------------------------------------------------------

describe("Non-JSON error response", () => {
  it("handles error response with empty body", async () => {
    const emptyResponse = new Response(null, { status: 503 });
    const { client } = createClient(emptyResponse);
    let error: any;
    try {
      await client.getUser({ userId: "u1" });
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(error.name).toBe("ApiError");
    expect(error.status).toBe(503);
    expect(error.endpoint).toBe("/users/u1");
  });
});

// --------------------------------------------------------------------------
// Constructor & edge-case checks
// --------------------------------------------------------------------------
