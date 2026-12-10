import type { Env } from "../index.js";

export interface TrackProps {
  city?: string | null;
  gender?: string | null;
  tier?: string | null;
  extra?: string | null;
  value?: number;
}

/**
 * Funnel event to Analytics Engine (`bot_metrics` dataset, shared with
 * cf-tail request metrics). Best-effort: analytics must never break or
 * block product flows, so failures are swallowed.
 */
export function track(
  env: Env,
  event: string,
  userId: string,
  props: TrackProps = {},
): void {
  try {
    env.METRICS_ANALYTICS?.writeDataPoint({
      blobs: [
        event,
        props.city ?? "unknown",
        props.gender ?? "unknown",
        props.tier ?? "unknown",
        props.extra ?? "",
      ],
      doubles: [1, Date.now(), props.value ?? 0],
      indexes: [userId],
    });
  } catch {
    // Analytics write failure should not block product flows.
  }
}

export function userDims(
  user:
    | {
        location?: { city?: string } | null;
        gender?: string;
        subscriptionTier?: string;
      }
    | null
    | undefined,
): TrackProps {
  return {
    city: user?.location?.city ?? null,
    gender: user?.gender ?? null,
    tier: user?.subscriptionTier ?? null,
  };
}
