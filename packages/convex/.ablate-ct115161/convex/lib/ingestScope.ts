// The scope every external data function resolves (docs/architecture/external-data.md),
// and a source by the ref a person types. Out of ingest.ts because ingest.ts
// imports replays.ts, which needs these too. The args validator is in
// ingestScopeArgs.ts, a true leaf: it is spread into args when a module
// loads, and this file sits on an import cycle through data.ts.
import type { Doc, Id } from "../_generated/dataModel";
import type { ScopeArgs } from "./ingestScopeArgs";
import { createWorkContext } from "../data";
import { requireUserOrToken } from "./auth";
import { rowByRef } from "./rowByRef";
import { GITHUB_CI_SOURCE_NAME, normalizeSourceName } from "@codecast/shared/contracts/ingest";

// `user_id` is the server acting as a person (a published page's queries run
// as their publisher): only internal functions take it, so a caller can never
// name one. Every public door resolves the caller from its session or token.
export async function scopeOf(ctx: any, args: ScopeArgs & { user_id?: Id<"users"> }) {
  const userId = args.user_id ?? (await requireUserOrToken(ctx, args.api_token));
  const { db } = await createWorkContext(ctx, {
    userId,
    workspace: args.workspace,
    team_id: args.team_id,
    project_path: args.project_path,
    conversation_id: args.conversation_id,
  });
  return { userId, db, workspaceKey: db.workspaceKey as string };
}

/** A source by short id, Convex id, or name inside the caller's workspace, if the caller may read it. */
export async function sourceByRef(ctx: any, userId: Id<"users">, workspaceKey: string, ref: string): Promise<Doc<"event_sources">> {
  return await rowByRef(ctx, "event_sources", userId, ref, "Source", (needle) =>
    ctx.db.query("event_sources").withIndex("by_workspace_name", (q: any) => q.eq("workspace", workspaceKey).eq("name", normalizeSourceName(needle))).first(),
  );
}

export { scopeArgs, type ScopeArgs } from "./ingestScopeArgs";

/**
 * The scope a source's reports are filed under: the source's own workspace
 * (its access key), never its routing team. A source routed to a team but
 * private to its owner (`team_id: T`, `workspace: user:<owner>`) files into
 * the owner's personal workspace (CLAUDE.md, Workspace access vs routing).
 */
export function sourceFilingScope(source: Pick<Doc<"event_sources">, "workspace">): { workspace: "team"; team_id: Id<"teams"> } | { workspace: "personal" } {
  // The team is the one the access key names; `team_id` is routing and is never read here.
  return source.workspace.startsWith("team:") ? { workspace: "team", team_id: source.workspace.slice("team:".length) as Id<"teams"> } : { workspace: "personal" };
}

/**
 * The canonical name a trigger's `source` filter stores (X4): a name or src-N
 * resolved against the sources of the workspace the trigger fires in, since
 * matchTaskTriggers compares names only and an unresolved value never fires.
 * Refuses an unknown source and lists the known ones. github-ci is known in
 * every team workspace before its first run creates it (recordCiRun), so a
 * trigger can wait for CI on main from the start.
 */
export async function triggerSourceName(ctx: any, userId: Id<"users">, workspaceKey: string, ref: string): Promise<string> {
  const row = await sourceByRef(ctx, userId, workspaceKey, ref).catch(() => null);
  if (row && row.workspace === workspaceKey) return row.name;
  if (!row && normalizeSourceName(ref) === GITHUB_CI_SOURCE_NAME && workspaceKey.startsWith("team:")) return GITHUB_CI_SOURCE_NAME;
  const known = await ctx.db.query("event_sources").withIndex("by_workspace_name", (q: any) => q.eq("workspace", workspaceKey)).take(50);
  const list = known.map((s: Doc<"event_sources">) => `${s.name} (${s.short_id})`).join(", ");
  throw new Error(`No source "${ref.trim()}" in this trigger's workspace. ${list ? `Known: ${list}` : "It has none yet: cast sources add"}`);
}
