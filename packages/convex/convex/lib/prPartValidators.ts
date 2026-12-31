import { v } from "convex/values";

export const prFileValidator = v.object({
  filename: v.string(),
  status: v.string(),
  additions: v.number(),
  deletions: v.number(),
  changes: v.number(),
  patch: v.optional(v.string()),
});

export const prCommitValidator = v.object({
  sha: v.string(),
  message: v.string(),
  author_login: v.optional(v.string()),
  author_name: v.optional(v.string()),
  author_avatar_url: v.optional(v.string()),
  committed_at: v.optional(v.number()),
  url: v.optional(v.string()),
});

export const prCheckValidator = v.object({
  name: v.string(),
  status: v.string(),
  conclusion: v.optional(v.string()),
  url: v.optional(v.string()),
  updated_at: v.number(),
  external_id: v.optional(v.string()),
  suite_id: v.optional(v.string()),
  event: v.optional(v.string()),
  app: v.optional(v.string()),
  sha: v.optional(v.string()),
});
