import { Cause, Effect, Exit } from "effect";

/**
 * Run an Effect to completion, unwrapping success and rethrowing the
 * typed failure (or a defect stringified). The single prod unwrap
 * helper — do not reimplement runPromiseExit at call sites.
 */
export async function runEffect<A, E>(
  effect: Effect.Effect<A, E, never>,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag === "Some") throw failure.value;
  throw new Error(String(exit.cause));
}
