import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    exclude: ["**/node_modules/**", "**/dist/**"],
    testTimeout: 15000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      thresholds: {
        // Set just below measured coverage (57.7/54.8/54.8/58.8 on
        // 2026-12-11 after the low-value test purge in #194) so CI gates
        // regressions; raise as coverage genuinely grows.
        statements: 55,
        branches: 52,
        functions: 52,
        lines: 56,
      },
      include: ["packages/**/src/**/*.ts", "services/**/src/**/*.ts"],
      exclude: [
        "**/node_modules/**",
        "**/__tests__/**",
        "**/*.test.ts",
        "**/*.spec.ts",
        "**/*.d.ts",
        "**/dist/**",
        "**/index.ts",
        "**/lib/version.ts",
        "**/testing/**",
        "**/types.ts",
      ],
    },
  },
});
