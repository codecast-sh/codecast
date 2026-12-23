import { v } from "convex/values";

/**
 * Privacy settings on the users row that live outside schema.ts, which is at
 * its line pin: who sees a person's activity, their sessions' metadata and their
 * address. Spread into the `users` table.
 */
export const userPrivacyFields = {
  hide_activity: v.optional(v.boolean()),
  share_session_metadata: v.optional(v.boolean()),
  activity_visibility: v.optional(v.union(
    v.literal("detailed"),
    v.literal("summary"),
    v.literal("minimal"),
    v.literal("hidden")
  )),
  // Keep this person's email to themselves. The setting is stored, and the helper
  // (lib/personNaming.ts) honors it: it gives the address and the part before the
  // @ to no one but the person and the admins of a team on that team's own page.
  // Queries that still read the address off the row do not honor it yet; they are
  // listed in emailLeaks.guard.test.ts and move onto the helper in the surfaces PR.
  // Absent is off, so existing rows need no migration. False is off too, for a person who hid it once.
  hide_email: v.optional(v.boolean()),
  // The name this person had when hiding replaced it (a name that spelled an address of theirs), and the name the
  // replacement wrote, so turning hiding off puts the first back unless they chose another since
  // (lib/personNaming.settleName). It spells an address, so no query returns it, their own included.
  hidden_name: v.optional(v.object({ kept: v.string(), written: v.string() })),
};
