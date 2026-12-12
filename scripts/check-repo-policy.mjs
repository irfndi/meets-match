#!/usr/bin/env node
// Deterministic repo-policy checks that used to live as prose in AGENTS.md.
// Each check corresponds to a rule an agent would otherwise have to remember;
// if a rule matters, it belongs here (or in .oxlintrc.json / a type), not in docs.
// Usage: node scripts/check-repo-policy.mjs [--pr-title "<PR title>"]
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const failures = [];
const fail = (msg) => failures.push(msg);

const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
  .sort();
const read = (p) => readFileSync(join(root, p), "utf8");

// 1. No tracked plan/archive/screenshot/agent-state folders; no tracked images.
const BANNED_PATH =
  /(^|\/)(plans?|archives?|screenshots?|\.sisyphus|\.jules|\.omo|\.deepsec|\.clawpatch)\//i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|ico|mp4|mov)$/i;
for (const f of tracked) {
  if (BANNED_PATH.test(f))
    fail(`banned tracked path (plan/archive/agent-state): ${f}`);
  if (IMAGE_EXT.test(f))
    fail(`tracked image/binary asset (use external/R2 hosting): ${f}`);
}

// 2. Docs budget: tracked markdown stays a thin router, not an encyclopedia.
const MD_TOTAL_CAP = 20_000; // bytes across tracked *.md
const AGENTS_CAP = 9_000; // bytes for AGENTS.md (thin router)
const mdFiles = tracked.filter((f) => f.endsWith(".md"));
let mdTotal = 0;
for (const f of mdFiles) {
  const bytes = Buffer.byteLength(read(f), "utf8");
  mdTotal += bytes;
  if (f === "AGENTS.md" && bytes > AGENTS_CAP) {
    fail(
      `AGENTS.md is ${bytes}B (cap ${AGENTS_CAP}B): shrink to a thin router; enforce rules in code/lint/CI instead`,
    );
  }
}
if (mdTotal > MD_TOTAL_CAP) {
  fail(
    `tracked markdown totals ${mdTotal}B (cap ${MD_TOTAL_CAP}B): prune restating/dead prose, move rules into code`,
  );
}

// 3. No tracked secrets / env files (examples allowed).
const SECRET_PATH =
  /(^|\/)(\.env(\..*)?|\.dev\.vars(\..*)?|secrets\.json|id_rsa.*)$|\.(pem|key)$/;
for (const f of tracked) {
  if (f.endsWith(".example")) continue;
  if (SECRET_PATH.test(f)) fail(`tracked secret/env file: ${f}`);
}

// 4. Bindings live in alchemy.run.ts; wrangler.toml files are limited to the
//    cf-api dev-tooling config and the deploy/wrangler bridge configs
//    (temporary direct-deploy path while R2 is disabled on the account).
const WRANGLER_ALLOWLIST = new Set([
  "services/cf-api/wrangler.toml",
  "deploy/wrangler/api.toml",
  "deploy/wrangler/bot.toml",
  "deploy/wrangler/worker.toml",
  "deploy/wrangler/tail.toml",
]);
for (const f of tracked.filter((x) => x.endsWith("wrangler.toml"))) {
  if (!WRANGLER_ALLOWLIST.has(f)) {
    fail(
      `wrangler.toml not allowlisted: ${f} (declare bindings in alchemy.run.ts)`,
    );
  }
}

// 5. Migrations: NNNN_name.sql, contiguous from 0001.
const migrations = tracked.filter((f) =>
  /^services\/cf-api\/migrations\/[^/]+\.sql$/.test(f),
);
const migNums = [];
for (const f of migrations) {
  const base = f.split("/").pop();
  const m = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(base);
  if (!m) fail(`migration naming: ${f}`);
  else migNums.push(Number(m[1]));
}
migNums.sort((a, b) => a - b);
for (let i = 0; i < migNums.length; i++) {
  if (migNums[i] !== i + 1) {
    fail(`migration sequence gap/dup at position ${i + 1}: got ${migNums[i]}`);
    break;
  }
}

// 6. Bot command registration lives in scripts/setup-bot-commands.ts only;
//    bot.command/bot.on registration lives in cf-bot/src/index.ts only.
for (const f of tracked) {
  if (!/^services\/cf-bot\/src\/.+\.ts$/.test(f) || f.includes("__tests__"))
    continue;
  const text = read(f);
  if (text.includes("setMyCommands")) {
    fail(
      `setMyCommands in ${f}: register commands only via scripts/setup-bot-commands.ts`,
    );
  }
  if (
    f !== "services/cf-bot/src/index.ts" &&
    /\bbot\.(command|on)\s*\(/.test(text)
  ) {
    fail(
      `bot.command/bot.on in ${f}: register handlers only in services/cf-bot/src/index.ts`,
    );
  }
}

// 7. No bundler in direct dependencies; no bundler config files tracked.
const BUNDLERS = new Set(["vite", "webpack", "esbuild", "rollup", "parcel"]);
const manifests = tracked.filter((f) => f.endsWith("package.json"));
for (const f of manifests) {
  const pkg = JSON.parse(read(f));
  for (const section of ["dependencies", "devDependencies"]) {
    for (const dep of Object.keys(pkg[section] ?? {})) {
      if (BUNDLERS.has(dep))
        fail(
          `bundler "${dep}" in ${f} ${section} (alchemy bundles Workers; do not add a bundler)`,
        );
    }
  }
}
for (const f of tracked) {
  if (/(^|\/)(vite|webpack|rollup)\.config\.[a-z]+$/.test(f))
    fail(`bundler config tracked: ${f}`);
}

// 8. Deploy scripts must stay non-interactive (--yes; prod also --adopt).
const rootPkg = JSON.parse(read("package.json"));
for (const name of ["deploy", "deploy:dev", "deploy:prod"]) {
  const cmd = rootPkg.scripts?.[name] ?? "";
  if (!cmd.includes("--yes"))
    fail(
      `package.json script "${name}" lost --yes (alchemy exits without deploying in non-interactive terminals)`,
    );
}
if (!(rootPkg.scripts?.["deploy:prod"] ?? "").includes("--adopt")) {
  fail(
    `package.json script "deploy:prod" lost --adopt (prod adopts pre-existing cloud resources)`,
  );
}

// 9. Version coupling: effect == @effect/platform-*; alchemy == @alchemy.run/cloudflare;
//    oxlint trio exact-pinned (no range operators).
const versions = new Map();
for (const f of manifests) {
  const pkg = JSON.parse(read(f));
  for (const section of ["dependencies", "devDependencies"]) {
    for (const [dep, v] of Object.entries(pkg[section] ?? {})) {
      if (!versions.has(dep)) versions.set(dep, new Set());
      versions.get(dep).add(v);
    }
  }
}
const onlyWherePresent = (names, label) => {
  const vals = new Set(names.flatMap((n) => [...(versions.get(n) ?? [])]));
  if (vals.size > 1)
    fail(
      `${label} version mismatch: ${[...vals].join(", ")} across ${names.join(", ")}`,
    );
};
onlyWherePresent(
  ["effect", "@effect/platform-bun", "@effect/platform-node"],
  "effect/platform",
);
onlyWherePresent(["alchemy", "@alchemy.run/cloudflare"], "alchemy");
for (const trio of ["oxlint", "@oxlint/plugins", "oxlint-tsgolint"]) {
  for (const v of versions.get(trio) ?? []) {
    if (/[\^~>=<]/.test(v))
      fail(
        `${trio} must be exact-pinned (found "${v}"): tsgo only ships artifacts for specific oxlint versions`,
      );
  }
}

// 10. Generated version files are never tracked.
for (const f of tracked) {
  if (/^services\/[^/]+\/src\/lib\/version\.ts$/.test(f)) {
    fail(
      `generated file tracked: ${f} (regenerated by scripts/generate-version.ts on install)`,
    );
  }
}

// 11. Tests are co-located under __tests__/.
for (const f of tracked) {
  if (/\.test\.ts$/.test(f) && !f.includes("/__tests__/")) {
    fail(`test outside __tests__/: ${f}`);
  }
}

// 12. No public CORS headers (API is internal service-binding only).
for (const f of tracked) {
  if (!/\.(ts|js)$/.test(f) || f.includes("__tests__")) continue;
  if (!/^(packages|services)\//.test(f) && f !== "alchemy.run.ts") continue;
  if (read(f).includes("Access-Control-Allow-Origin")) {
    fail(
      `public CORS header in ${f} (API is internal-only; no CORS configuration)`,
    );
  }
}

// 13. No living-plan / per-PR-summary doc instructions in tracked markdown.
const LIVING_PLAN =
  /(living plan|plan file|append (a |your )?(per-PR|summary|notes)|per-PR (feature )?summar|update this file)/i;
for (const f of mdFiles) {
  if (LIVING_PLAN.test(read(f))) {
    fail(
      `living-plan/per-PR-summary instruction in ${f}: enforce rules in code/lint/CI; do not grow docs`,
    );
  }
}

// 14. Optional: PR title conventional-commit check (CI passes --pr-title on PR events).
const titleIdx = process.argv.indexOf("--pr-title");
if (titleIdx >= 0) {
  const title = process.argv[titleIdx + 1] ?? "";
  const CONVENTIONAL =
    /^(feat|fix|refactor|chore|test|docs|style|perf|ci|build|revert)(\([^)]*\))?!?:\s/;
  if (title && !CONVENTIONAL.test(title)) {
    fail(
      `PR title not conventional ("feat: ...", "fix(scope): ..."): ${title}`,
    );
  }
}

void existsSync;
if (failures.length > 0) {
  console.error(`repo policy check FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `repo policy check passed (${tracked.length} tracked files, ${mdFiles.length} markdown files, ${mdTotal}B markdown)`,
);
