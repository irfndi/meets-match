import * as Effect from "effect/Effect";
import type { Env } from "../index.js";
import { createLogger } from "@meetsmatch/cf-shared/structured-log";

const log = createLogger("cf-worker.subscriptionExpiry");

export async function runSubscriptionExpiryJob(env: Env): Promise<void> {
  log.info("runSubscriptionExpiryJob", "Starting expiry check");

  const effect = Effect.tryPromise({
    try: async (signal) => {
      const response = await env.API_SERVICE.fetch(
        new Request("http://api/cron/downgrade-expired-subscriptions", {
          method: "POST",
          headers: env.API_SECRET
            ? { "x-api-secret": env.API_SECRET }
            : undefined,
          signal,
        }),
      );
      if (!response.ok) {
        throw new Error(
          `API returned ${response.status}: ${await response.text()}`,
        );
      }
      return (await response.json()) as { downgraded?: number };
    },
    catch: (error) =>
      error instanceof Error ? error : new Error(String(error)),
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.tap((data) =>
      Effect.sync(() =>
        log.info(
          "runSubscriptionExpiryJob",
          `Downgraded ${data.downgraded ?? 0} expired subscriptions`,
        ),
      ),
    ),
  );

  try {
    await Effect.runPromise(effect);
  } catch (error) {
    log.error(
      "runSubscriptionExpiryJob",
      "Job failed",
      undefined,
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error;
  }
}
