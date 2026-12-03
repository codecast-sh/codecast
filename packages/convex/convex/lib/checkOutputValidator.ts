import { v } from "convex/values";

/** A failed check run's findings as kept on a pull request's checks (lib/gitRefs checkOutput). */
export const checkOutputValidator = v.object({
  title: v.optional(v.string()),
  summary: v.optional(v.string()),
  text: v.optional(v.string()),
});
