// The arguments mainRed.ts and mainRedRunner.ts share. They are read as each module loads, and the two import each other
// (through the CI verdict modules), so they live in a leaf.
import { v } from "convex/values";

export const failureValidator = v.object({
  job: v.string(),
  test: v.union(v.string(), v.null()),
  assertion: v.union(v.string(), v.null()),
  file: v.union(v.string(), v.null()),
  line: v.union(v.number(), v.null()),
  excerpt: v.string(),
});
export const jobValidator = v.object({ name: v.string(), ok: v.boolean() });
