import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import {
  isRecordValue,
  isStringValue,
  type GuardInput,
} from "@meetsmatch/cf-shared/guards";

const log = createLogger("cf-bot");

const JOURNEY_TTL_SECONDS = 60 * 60 * 24 * 2; // 2 days
// Reports only ever display the last 10 events (formatJourneyForReport);
// storing 20 doubled every journey KV read+write for nothing.
const JOURNEY_MAX_EVENTS = 10;

export interface JourneyEvent {
  ts: string;
  action: string;
  detail?: string;
  targetId?: string;
}

export interface UserJourney {
  events: JourneyEvent[];
  lastErrorAt?: string;
  lastErrorTrace?: string;
}

function parseJourneyEvent(value: GuardInput): JourneyEvent | undefined {
  if (!isRecordValue(value)) return undefined;
  if (!isStringValue(value.ts) || !isStringValue(value.action)) {
    return undefined;
  }
  const event: JourneyEvent = { ts: value.ts, action: value.action };
  if (value.detail !== undefined) {
    if (!isStringValue(value.detail)) return undefined;
    event.detail = value.detail;
  }
  if (value.targetId !== undefined) {
    if (!isStringValue(value.targetId)) return undefined;
    event.targetId = value.targetId;
  }
  return event;
}

function parseUserJourney(value: GuardInput): UserJourney | undefined {
  if (!isRecordValue(value)) return undefined;
  const journey: UserJourney = { events: [] };
  if (value.events !== undefined) {
    if (!Array.isArray(value.events)) return undefined;
    const events: JourneyEvent[] = [];
    for (const item of value.events) {
      const event = parseJourneyEvent(item);
      if (event === undefined) return undefined;
      events.push(event);
    }
    journey.events = events;
  }
  if (value.lastErrorAt !== undefined) {
    if (!isStringValue(value.lastErrorAt)) return undefined;
    journey.lastErrorAt = value.lastErrorAt;
  }
  if (value.lastErrorTrace !== undefined) {
    if (!isStringValue(value.lastErrorTrace)) return undefined;
    journey.lastErrorTrace = value.lastErrorTrace;
  }
  return journey;
}

export async function getJourney(
  kv: KVNamespace,
  userId: string,
): Promise<UserJourney> {
  const raw = await kv.get(`journey:${userId}`);
  if (!raw) return { events: [] };
  try {
    return parseUserJourney(JSON.parse(raw)) ?? { events: [] };
  } catch {
    return { events: [] };
  }
}

export async function recordJourneyEvent(
  kv: KVNamespace,
  userId: string,
  event: Omit<JourneyEvent, "ts">,
): Promise<void> {
  try {
    // Note: KV is eventually consistent; concurrent events may race.
    // Journey data is best-effort telemetry, not critical state.
    const journey = await getJourney(kv, userId);
    journey.events.push({ ts: new Date().toISOString(), ...event });
    if (journey.events.length > JOURNEY_MAX_EVENTS) {
      journey.events = journey.events.slice(-JOURNEY_MAX_EVENTS);
    }
    await kv.put(`journey:${userId}`, JSON.stringify(journey), {
      expirationTtl: JOURNEY_TTL_SECONDS,
    });
  } catch (error) {
    log.error(
      "recordJourneyEvent",
      "Failed to record journey",
      { userId },
      error,
    );
  }
}

export async function recordJourneyError(
  kv: KVNamespace,
  userId: string,
  traceId: string,
): Promise<void> {
  try {
    // Note: KV read-modify-write race possible. Best-effort telemetry.
    const journey = await getJourney(kv, userId);
    journey.lastErrorAt = new Date().toISOString();
    journey.lastErrorTrace = traceId;
    await kv.put(`journey:${userId}`, JSON.stringify(journey), {
      expirationTtl: JOURNEY_TTL_SECONDS,
    });
  } catch (error) {
    log.error(
      "recordJourneyError",
      "Failed to record error",
      { userId },
      error,
    );
  }
}

export function formatJourneyForReport(journey: UserJourney): string {
  if (!journey.events.length) return "No recent activity recorded.";
  const lines = journey.events.slice(-10).map((e) => {
    const tsValid = !Number.isNaN(Date.parse(e.ts));
    const time = tsValid
      ? new Date(e.ts).toISOString().slice(11, 19)
      : "invalid time";
    const detail = e.detail ? ` (${e.detail})` : "";
    const target = e.targetId ? ` → ${e.targetId}` : "";
    return `${time} ${e.action}${detail}${target}`;
  });
  return lines.join("\n");
}

export function generateTraceId(): string {
  return crypto.randomUUID().slice(0, 8).toUpperCase();
}
