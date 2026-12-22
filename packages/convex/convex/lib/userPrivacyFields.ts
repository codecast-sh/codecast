import { v } from "convex/values";

/**
 * Privacy settings on the users row that live outside schema.ts, which is at
 * its line pin. Spread into the `users` table.
 */
export const userPrivacyFields = {
  // Keep this person's email to themselves: nobody else is sent it, nor the part
  // before the @, except the admins of a team on that team's own page
  // (lib/personNaming.ts). Absent is off, so existing rows need no migration.
  hide_email: v.optional(v.boolean()),
};
