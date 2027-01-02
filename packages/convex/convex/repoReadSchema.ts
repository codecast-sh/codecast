import { defineTable } from "convex/server";
import { v } from "convex/values";

export const repoReadTables = {
  // A read the repo pages asked for that only a teammate's checkout can
  // answer: no installation covers the repository and the daemon has not
  // pushed this row yet (a file, a deeper tree, an older page of history, a
  // commit's diff). The daemons publishing the repository subscribe to these
  // (repos.pendingLocalReads), answer through repos.answerLocalRead — which
  // writes the cache row and deletes the request — or leave it `failed` with
  // the reason, so the page can say why. Keyed like repo_cache: one read, one
  // row, however many pages ask.
  repo_read_requests: defineTable({
    team_id: v.id("teams"),
    repository: v.string(),
    kind: v.string(),
    ref: v.string(),
    path: v.string(),
    params: v.optional(v.any()),
    requested_by: v.id("users"),
    status: v.union(v.literal("pending"), v.literal("failed")),
    error: v.optional(v.string()),
    // Publishers whose checkout could not answer. The request fails only once
    // every publisher has declined; until then another machine may still hold
    // the ref.
    declined_by: v.optional(v.array(v.id("users"))),
    // When the first of those declines landed. A re-ask of a read GitHub also
    // refused keeps declines younger than LOCAL_DECLINE_TTL_MS (repos.ts).
    declined_at: v.optional(v.number()),
    // The GitHub App installation that answers instead when no checkout can:
    // every publisher declined, or none answered within the grace window.
    fallback_installation_id: v.optional(v.number()),
    fallback_team_id: v.optional(v.id("teams")),
    created_at: v.number(),
    updated_at: v.number(),
  })
    .index("by_key", ["repository", "kind", "ref", "path"])
    // Failed rows stay (the page reads their reason), so a repository can hold
    // tens of thousands of them; the daemons' subscription reads only the
    // pending ones for their own team.
    .index("by_repository_status_team", ["repository", "status", "team_id"])
    // What waits for a team, whatever the repository. Staged: pendingLocalReads moves to it once it is built, so a
    // daemon's subscription stops reading every checkout row its person has.
    .index("by_status_team", { fields: ["status", "team_id"], staged: true }),
};
