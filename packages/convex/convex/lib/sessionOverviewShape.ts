// What a stored session overview holds (conversation_summaries). Apart from
// lib/sessionOverview.ts so the schema loads no request code.

import { v } from "convex/values";
import type { Infer } from "convex/values";

export const overviewValue = v.object({
  /** Only on rows written before the overview was steps alone. Nothing reads it. */
  now: v.optional(v.string()),
  steps: v.array(v.object({
    id: v.id("messages"), at: v.number(), human: v.boolean(), text: v.string(),
  })),
  count: v.number(),
  revision: v.number(),
  through: v.number(),
  generated: v.number(),
});

/** The last time a summary was asked for, and the transcript it was asked about. `writing` until that call settles, `failed` once it ended without a summary. */
export const overviewAttemptValue = v.object({
  at: v.number(),
  count: v.number(),
  revision: v.number(),
  writing: v.optional(v.boolean()),
  failed: v.optional(v.boolean()),
});

export type Overview = Infer<typeof overviewValue>;
export type Evidence = Overview["steps"][number];
export type OverviewAttempt = Infer<typeof overviewAttemptValue>;
