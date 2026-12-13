import type { MiddlewareFn } from "grammy";
import type { MyContext } from "../types.js";
import type { Env } from "../index.js";
import { ApiServiceClient } from "../services/api-client.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";

const log = createLogger("cf-bot");

const DEBOUNCE_WINDOW_MS = 5 * 60 * 1000;
const MAX_CACHE_SIZE = 10000;

export const lastActiveCache = new Map<string, number>();

export function activityTrackerMiddleware(
  env: Env,
  waitUntil?: ((promise: Promise<unknown>) => void) | ExecutionContext,
): MiddlewareFn<MyContext> {
  return async (ctx, next) => {
    if (ctx.from?.id) {
      const userId = String(ctx.from.id);
      const now = Date.now();
      const lastUpdate = lastActiveCache.get(userId);

      if (!lastUpdate || now - lastUpdate > DEBOUNCE_WINDOW_MS) {
        if (lastActiveCache.size >= MAX_CACHE_SIZE) {
          lastActiveCache.clear();
        }
        lastActiveCache.set(userId, now);

        // Non-blocking: never await the service call in the middleware
        // chain. Prefer ctx.waitUntil so the isolate stays alive for the
        // write; otherwise fire-and-forget with the rejection logged.
        const client = new ApiServiceClient(env.API_SERVICE, env.API_SECRET);
        const promise = client.updateLastActive({ userId }).catch((error) => {
          log.error(
            "activityTracker",
            "Failed to update last active",
            { userId },
            error,
          );
        });
        if (waitUntil) {
          if ("waitUntil" in waitUntil) {
            waitUntil.waitUntil?.(promise);
          } else if (waitUntil instanceof Function) {
            waitUntil(promise);
          }
          // Plain-object contexts (test doubles cast to ExecutionContext):
          // neither branch — the promise already has .catch attached, so
          // fire-and-forget is safe and must not throw before next().
        }
      }
    }

    return next();
  };
}
