// Who reads the pull request a session carries (conversations.pr_status, written by prShepherd). The line belongs to
// the pull request, so its rule is the pull request's own (canAccessPullRequest), asked for each reader. Every place
// that hands the field on asks here; prStatusReaders.guard.test.ts fails on one that does not.

import type { Doc, Id } from "../_generated/dataModel";
import type { AccessLevel } from "../privacy";
import { canAccessPullRequest } from "./access";

type Stored = NonNullable<Doc<"conversations">["pr_status"]>;
export type ReadPrStatus = Omit<Stored, "team_id">;
type Session = { user_id: unknown; pr_status?: Stored | null };
type InTeam = (team: Id<"teams">) => boolean | Promise<boolean>;

const line = ({ team_id: _team, ...rest }: Stored): ReadPrStatus => rest;

/** A status written before it held its team goes to the session's own person alone (prStatusTeamBackfill fills the team in). */
const ownOnly = (status: Stored, viewer: unknown, person: unknown) => (!status.team_id && viewer != null && String(viewer) === String(person) ? line(status) : null);

/** The session's pull request as this viewer may read it, else null. `inTeam` answers for a caller that already knows. */
export async function prStatusFor(ctx: { db: any }, viewer: Id<"users"> | null, session: Session, inTeam?: InTeam): Promise<ReadPrStatus | null> {
  const status = session.pr_status;
  if (!status || !viewer) return null;
  if (!status.team_id) return ownOnly(status, viewer, session.user_id);
  const reads = inTeam ? await inTeam(status.team_id) : await canAccessPullRequest(ctx, viewer, { team_id: status.team_id });
  return reads ? line(status) : null;
}

/** The same rule for a pull request known only by its name, as a workflow run records it. A team holds every pull request
 *  of a repository it is connected to, so this asks for the repository, once for many of its pull requests. One no team
 *  holds stays with `person`, whose run it is. */
export async function readsPullRequestsOf(ctx: { db: any }, viewer: Id<"users">, repository: string, person: unknown): Promise<boolean> {
  const memberships: Doc<"team_memberships">[] = await ctx.db.query("team_memberships").withIndex("by_user_id", (q: any) => q.eq("user_id", viewer)).collect();
  for (const m of memberships) {
    if (await ctx.db.query("pull_requests").withIndex("by_team_repository", (q: any) => q.eq("team_id", m.team_id).eq("repository", repository)).first()) return true;
  }
  return String(viewer) === String(person) && !(await ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", repository)).first());
}

/** For the conversation page: null, never absent, so an open tab drops one it held. A link's answer has no such field (lib/shareLinkFields). */
export async function prStatusOverlay(ctx: { db: any }, viewer: Id<"users"> | null, access: AccessLevel, session: Session): Promise<{ pr_status?: ReadPrStatus | null }> {
  return access === "owner" || access === "team" ? { pr_status: await prStatusFor(ctx, viewer, session) } : {};
}

const memos = new WeakMap<object, Map<string, Promise<boolean>>>();

/** Lays it on an inbox row that carries the field. `getDoc` is the call's memo, so a list asks once for each team. */
export async function stampPrStatus(row: any, session: Session, viewer: Id<"users">, getDoc: { ctx?: { db: any } }): Promise<void> {
  if (!("pr_status" in row)) return;
  const ctx = getDoc.ctx;
  const asked = memos.get(getDoc) ?? new Map<string, Promise<boolean>>();
  memos.set(getDoc, asked);
  row.pr_status = await prStatusFor(ctx!, viewer, session, async (team) => {
    if (!ctx) return false;
    const key = `${viewer}|${team}`;
    if (!asked.has(key)) asked.set(key, canAccessPullRequest(ctx, viewer, { team_id: team }));
    return await asked.get(key)!;
  });
}

/** A sync log change of a session, as this viewer reads it: a status they may not read clears the one their copy holds. */
export function prStatusCargo<C extends { patch?: Record<string, any>; unset?: string[] }>(cargo: C, viewer: { userId: string; heldKeys: ReadonlySet<string> } | undefined, person: unknown): C {
  const status: Stored | undefined = cargo.patch?.pr_status;
  if (!status) return cargo;
  const { pr_status: _status, ...patch } = cargo.patch!;
  const shown = !status.team_id ? ownOnly(status, viewer?.userId, person) : viewer?.heldKeys.has(`team:${status.team_id}`) ? line(status) : null;
  return shown ? { ...cargo, patch: { ...patch, pr_status: shown } } : { ...cargo, patch, unset: [...(cargo.unset ?? []), "pr_status"] };
}
