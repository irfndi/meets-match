import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const RUN_METHODS = new Set([
  "runPromise",
  "runPromiseExit",
  "runSync",
  "runSyncExit",
  "runFork",
]);

function calleeEffectMethod(node: ESTree.CallExpression): string | null {
  const { callee } = node;
  if (callee.type !== "MemberExpression") return null;
  if (callee.object.type !== "Identifier" || callee.object.name !== "Effect") {
    return null;
  }
  const { property } = callee;
  if (property.type === "Identifier") return property.name;
  if (property.type === "Literal") {
    const value: unknown = property.value;
    if (
      value === "runPromise" ||
      value === "runPromiseExit" ||
      value === "runSync" ||
      value === "runSyncExit" ||
      value === "runFork"
    ) {
      return value;
    }
  }
  return null;
}

/**
 * True when `node` sits inside the `try` thunk of an `Effect.tryPromise`
 * call: walk ancestors until the first function boundary; report only when
 * that function is the value of a `try:` property.
 */
function isInsideTryPromiseThunk(node: ESTree.CallExpression): boolean {
  let current: ESTree.Node = node;
  let parent = node.parent;
  while (parent) {
    if (
      parent.type === "ArrowFunctionExpression" ||
      parent.type === "FunctionExpression"
    ) {
      if (parent.parent.type !== "Property") return false;
      const { key } = parent.parent;
      return (
        (key.type === "Identifier" && key.name === "try") ||
        (key.type === "Literal" && key.value === "try")
      );
    }
    current = parent;
    parent = parent.parent;
  }
  void current;
  return false;
}

/** Disallow Effect.run* calls nested inside Effect.tryPromise thunks. */
export const noRunPromiseInTryPromiseRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Effect.runPromise/runSync/runFork inside an Effect.tryPromise `try` thunk; compose sibling effects with Effect.gen and yield them instead of spinning a second runtime per call.",
    },
    messages: {
      nestedRun:
        "An Effect.run* call nested inside an Effect.tryPromise thunk spins up a second runtime per invocation and double-wraps errors. Compose the inner effect with Effect.gen and `yield*` it instead (see MatchRepository.create/like for the pattern).",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        const method = calleeEffectMethod(node);
        if (method === null || !RUN_METHODS.has(method)) return;
        if (isInsideTryPromiseThunk(node)) {
          context.report({ node, messageId: "nestedRun" });
        }
      },
    };
  },
});
