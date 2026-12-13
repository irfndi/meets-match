import type { Context } from "grammy";
import type { ConversationState } from "./lib/conversations.js";

export type MyContext = Context & {
  // Preloaded once per update by index.ts middleware; null = no active conversation.
  convState?: ConversationState | null;
};
