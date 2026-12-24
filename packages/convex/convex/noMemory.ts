// The query the /cli/ router asks before it runs a route that reads other
// sessions or writes memory (lib/noMemoryGate.ts). Internal: nothing outside
// the backend can call it. The decisions are lib/noMemoryDecide.ts.
import { v } from "convex/values";
import { internalQuery } from "./functions";
import { verifyApiToken } from "./apiTokens";
import { callerRunsWithoutMemory, memoryRefusal } from "./lib/noMemoryDecide";
import { NO_MEMORY_WRITE_REFUSAL } from "./lib/noMemory";

/** The sentence that refuses the call, or null. A token that proves nobody is not refused here: the route's own handler answers Unauthorized. */
export const refusal = internalQuery({
  args: {
    api_token: v.string(),
    caller: v.object({ session_id: v.optional(v.string()), conversation_id: v.optional(v.string()) }),
    /** "read": open `targets` (or list, with `listing`). "write": keep something for later sessions. */
    kind: v.union(v.literal("read"), v.literal("write")),
    targets: v.array(v.string()),
    listing: v.boolean(),
  },
  handler: async (ctx, args): Promise<string | null> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) return null;
    if (args.kind === "write") return (await callerRunsWithoutMemory(ctx, auth.userId, args.caller)) ? NO_MEMORY_WRITE_REFUSAL : null;
    return memoryRefusal(ctx, auth.userId, args.caller, { targets: args.targets, listing: args.listing });
  },
});
