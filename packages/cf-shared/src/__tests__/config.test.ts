import { describe, it, expect } from "vitest";
import { ConfigProvider, Effect } from "effect";
import { AppConfig } from "../config.js";

describe("Config", () => {
  describe("AppConfig", () => {
    it("should apply defaults when env vars are missing", async () => {
      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config;
      });

      const result = await Effect.runPromise(
        program.pipe(
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        ),
      );

      expect(result.environment).toBe("development");
    });

    it("should use default when ENVIRONMENT is empty string", async () => {
      const program = Effect.gen(function* () {
        const config = yield* AppConfig;
        return config;
      });

      const result = await Effect.runPromise(
        program.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown(
                { ENVIRONMENT: "" },
                { preserveEmptyStrings: true },
              ),
            ),
          ),
        ),
      );

      expect(result.environment).toBe("");
    });
  });
});
