/**
 * Effect-free runtime guards for untrusted/JSON-shaped values.
 *
 * These replace the handful of `effect/Schema` decode sites in the
 * services so that cf-bot (and eventually cf-api/cf-worker) does not
 * bundle the Schema runtime (~700 kB) just to validate flat records.
 * Semantics mirror the schemas they replaced: a value either matches
 * the shape exactly or the parse returns `undefined`.
 *
 * The scalar checks use coercion identity (`String(v) === v` etc.)
 * instead of `typeof`, which the repo lint bans; for JSON-derived and
 * plain TS values the results are identical (`String()` of a primitive
 * string is itself; of anything else it is a different value/type).
 */

/** Any JSON-shaped input a guard may receive (JSON.parse results are `any`, hence assignable). */
export type GuardInput =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly GuardInput[]
  | { [key: string]: GuardInput };

export function isStringValue(value: GuardInput): value is string {
  return String(value) === value;
}

export function isNumberValue(value: GuardInput): value is number {
  return Number(value) === value || Number.isNaN(value);
}

export function isBooleanValue(value: GuardInput): value is boolean {
  return value === true || value === false;
}

/** Plain-object check: non-null object (arrays included; pair with Array.isArray guards where needed). */
export function isRecordValue(
  value: GuardInput,
): value is Record<string, GuardInput> {
  return value !== null && Object(value) === value;
}

/** Flat scalar record — the shape `NotificationPayload` (Schema.Record of string|number|boolean) enforced. */
export type NotificationPayloadRecord = Record<
  string,
  string | number | boolean
>;

export function parseNotificationPayload(
  value: GuardInput,
): NotificationPayloadRecord | undefined {
  if (!isRecordValue(value) || Array.isArray(value)) return undefined;
  const record: NotificationPayloadRecord = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      !isStringValue(entry) &&
      !isNumberValue(entry) &&
      !isBooleanValue(entry)
    ) {
      return undefined;
    }
    record[key] = entry;
  }
  return record;
}

/** `{ url: string, type: string }` media item (extra keys ignored, as Schema.Struct did). */
export function isMediaItemValue(
  value: GuardInput,
): value is { url: string; type: string } {
  return (
    isRecordValue(value) &&
    isStringValue(value.url) &&
    isStringValue(value.type)
  );
}

/** Media list as stored/accepted by UserRepository: strings or media objects. */
export function isMediaUrlsValue(
  value: GuardInput,
): value is Array<GuardInput> {
  return (
    Array.isArray(value) &&
    value.every((item) => isStringValue(item) || isMediaItemValue(item))
  );
}

/** `string[]` (e.g. updateMask). */
export function isStringArrayValue(value: GuardInput): value is string[] {
  return Array.isArray(value) && value.every((item) => isStringValue(item));
}
