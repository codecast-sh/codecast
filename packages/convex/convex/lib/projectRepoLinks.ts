// A person's opt-in links from projects to repos (schema project_repo_links,
// session-projects.md SP7). A link is the owner's own: it is read by its owner
// alone and only ever places the owner's sessions.
//
// The link places a NEW session that nothing else places: `placement` stamps
// project_id with project_via_link set, which the shared rule ranks below a task,
// a plan and a parent (shared/contracts/sessionProject). It never moves a session
// later on its own. "Move existing sessions too" is an explicit one-time run: the
// start functions below only mark the link row and hand the first page to the
// scheduler (projects.repoLinkPage), and `runPage` does one page of the count,
// the move or its undo, then hands on the cursor. The run's state, its progress
// and the review's count live on the link row, which every client already syncs.
import type { Id } from "../_generated/dataModel";
import {
  REPO_LINKS_PER_USER_MAX,
  checkedRepoLinkTarget,
  moveMarkOf,
  repoLinkClientKey,
  repoLinkHoldsMove,
  repoLinkRunLive,
  repoLinkTargetOf,
  takesLinkedSessions,
  targetOfLink,
  type ProjectRepoLinkRow,
  type RepoLinkTarget,
} from "@codecast/shared/contracts/projectRepoLink";
import { canAccessProject } from "./access";
import { COUNT_CAP, SCAN_ROWS, scanPage, unplaced } from "./repoLinkScan";
import { linkFor } from "./repoLinkPlacement";

// Placement lives in a leaf so conversations.ts, which places a new session, does not load the scan (entryClosure budget).
export { NEW_SESSION_MS, linkedProjectFor, placement } from "./repoLinkPlacement";

type Db = { db: any };

export function toWire(row: any): ProjectRepoLinkRow {
  const target = targetOfLink(row);
  return {
    _id: String(row._id),
    client_key: target ? repoLinkClientKey(String(row.project_id), target) : String(row._id),
    user_id: String(row.user_id),
    project_id: String(row.project_id),
    ...(row.repo_key ? { repo_key: row.repo_key } : {}),
    ...(row.device_id ? { device_id: row.device_id } : {}),
    ...(row.folder_path ? { folder_path: row.folder_path } : {}),
    ...(row.move_mark ? { move_mark: row.move_mark } : {}),
    ...(row.moved_count ? { moved_count: row.moved_count } : {}),
    ...(row.move_run ? { move_run: row.move_run } : {}),
    ...(row.run_at ? { run_at: row.run_at } : {}),
    ...(row.preview ? { preview: row.preview } : {}),
    updated_at: row.updated_at,
  };
}

/** Every link the viewer holds: one indexed read of their own rows, and no other table. */
export async function ownLinks(ctx: Db, userId: Id<"users">): Promise<ProjectRepoLinkRow[]> {
  const rows = await ctx.db.query("project_repo_links").withIndex("by_user_repo", (q: any) => q.eq("user_id", userId)).take(REPO_LINKS_PER_USER_MAX);
  return rows.map(toWire);
}

// A link in a live run, or holding a move that can still be undone (repoLinkHoldsMove), stays as it is: unlinking or handing it
// on would lose the marker the moved sessions carry, and with it the undo.
const HOLDS_MOVE = "Undo the move of this repo's sessions first";

/** Link a repo (or a remote-less folder on one machine) to a project the person can read. One link per person and target: a
 *  target another project of theirs held moves here, and the project it left is returned. */
export async function setLink(
  ctx: Db,
  userId: Id<"users">,
  projectId: Id<"projects">,
  raw: { repo_key?: string; device_id?: string; folder_path?: string },
): Promise<{ link: ProjectRepoLinkRow; replaced_project_id: string | null }> {
  const target = checkedRepoLinkTarget(raw);
  if (!target) throw new Error("That names no repo or folder to link");
  const project = await ctx.db.get(projectId);
  if (!project || !(await canAccessProject(ctx as any, userId, project))) throw new Error("Project not found");
  const now = Date.now();
  const held = await linkFor(ctx, userId, target);
  if (held) {
    const replaced = String(held.project_id) === String(projectId) ? null : String(held.project_id);
    if (!replaced) return { link: toWire(held), replaced_project_id: null };
    if (repoLinkHoldsMove(held, now)) throw new Error(HOLDS_MOVE);
    const next = { project_id: projectId, preview: undefined, updated_at: now };
    await ctx.db.patch(held._id, next);
    return { link: toWire({ ...held, ...next }), replaced_project_id: replaced };
  }
  // A folder is named by the machine it is on: it must be one of the person's own.
  if (target.kind === "folder" && !(await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", userId).eq("device_id", target.device_id)).first())) throw new Error("That machine is not yours");
  const all = await ctx.db.query("project_repo_links").withIndex("by_user_repo", (q: any) => q.eq("user_id", userId)).take(REPO_LINKS_PER_USER_MAX);
  if (all.length >= REPO_LINKS_PER_USER_MAX) throw new Error(`You can link at most ${REPO_LINKS_PER_USER_MAX} repos`);
  const fields = target.kind === "repo" ? { repo_key: target.repo_key } : { device_id: target.device_id, folder_path: target.path };
  const id = await ctx.db.insert("project_repo_links", { user_id: userId, project_id: projectId, ...fields, updated_at: now });
  return { link: toWire(await ctx.db.get(id)), replaced_project_id: null };
}

export type LinkRef = { project_id: Id<"projects">; repo_key?: string; device_id?: string; folder_path?: string };

/** The person's own link for a project and target (a client names a link by what it links, since a row it just made has no server id yet). */
async function ownLink(ctx: Db, userId: Id<"users">, ref: LinkRef): Promise<any | null> {
  const target = checkedRepoLinkTarget(ref);
  const row = target ? await linkFor(ctx, userId, target) : null;
  return row && String(row.project_id) === String(ref.project_id) ? row : null;
}

/** Take a link away. Sessions it placed stay where they are: unlinking moves nothing. A link whose move can still be undone is
 *  refused (undo the move first), so the undo is never lost. */
export async function removeLink(ctx: Db, userId: Id<"users">, ref: LinkRef): Promise<{ removed: boolean }> {
  const row = await ownLink(ctx, userId, ref);
  if (!row) return { removed: false };
  if (repoLinkHoldsMove(row, Date.now())) throw new Error(HOLDS_MOVE);
  await ctx.db.delete(row._id);
  return { removed: true };
}


export type RunKind = "count" | "move" | "undo";

// A done project takes no sessions by the move, as it takes none by placement (takesLinkedSessions): the count and the move are
// refused up front, so nobody confirms a move that would take nothing.
const DONE_PROJECT = "This project is done, so it takes no sessions";
async function refuseDoneProject(ctx: Db, link: any): Promise<void> {
  const project = await ctx.db.get(link.project_id);
  if (project && !takesLinkedSessions(project)) throw new Error(DONE_PROJECT);
}

/** Start the count behind the move's review: the link row carries `preview` (with the client's nonce) as pages fill it in. */
export async function startCount(ctx: Db, userId: Id<"users">, ref: LinkRef, nonce: string, now = Date.now()): Promise<{ started: boolean; link: any }> {
  const link = await ownLink(ctx, userId, ref);
  if (!link) throw new Error("Link not found");
  if (repoLinkRunLive(link, now)) return { started: false, link };
  await refuseDoneProject(ctx, link);
  await ctx.db.patch(link._id, { preview: { nonce, count: 0, done: false, capped: false }, updated_at: now });
  return { started: true, link };
}

/** Start the move or its undo. Only the link row changes here: the first page is the caller's to schedule. */
export async function startRun(ctx: Db, userId: Id<"users">, ref: LinkRef, kind: "move" | "undo", now = Date.now()): Promise<{ started: boolean; link: any }> {
  const link = await ownLink(ctx, userId, ref);
  if (!link) throw new Error("Link not found");
  if (repoLinkRunLive(link, now)) throw new Error("A move is already running");
  if (kind === "undo") {
    if (!link.move_mark) return { started: false, link };
    await ctx.db.patch(link._id, { move_run: "undoing", run_at: now, updated_at: now });
    return { started: true, link };
  }
  const project = await ctx.db.get(link.project_id);
  if (!project || !(await canAccessProject(ctx as any, userId, project))) throw new Error("Project not found");
  if (!takesLinkedSessions(project)) throw new Error(DONE_PROJECT);
  // A second move before an undo joins the first run's marker, so one undo takes both back.
  await ctx.db.patch(link._id, { move_run: "moving", run_at: now, move_mark: link.move_mark ?? moveMarkOf(now), preview: undefined, updated_at: now });
  return { started: true, link };
}

/** One page of a count, a move or an undo for the link row `linkId`. Returns where the next page starts, or null when the run
 *  is over (or was stopped: the link is gone, a newer count replaced this one, the run was cleared). Reads one page of the
 *  target's own range (repoLinkScan), at most SCAN_ROWS rows. */
export async function runPage(ctx: Db, linkId: Id<"project_repo_links">, kind: RunKind, position: string | null, nonce: string | undefined, now = Date.now()): Promise<string | null> {
  const link = await ctx.db.get(linkId);
  if (!link) return null;
  if (kind === "count") {
    const target = targetOfLink(link);
    if (!target || !link.preview || link.preview.nonce !== nonce || link.preview.done) return null;
    const { rows, next } = await scanPage(ctx, link.user_id, target, position);
    const count = link.preview.count + rows.length;
    const capped = count >= COUNT_CAP;
    const done = capped || next === null;
    await ctx.db.patch(link._id, { preview: { nonce: link.preview.nonce, count: Math.min(count, COUNT_CAP), done, capped }, updated_at: now });
    return done ? null : next;
  }
  if (link.move_run !== (kind === "move" ? "moving" : "undoing")) return null;
  if (kind === "undo") {
    const page = await ctx.db
      .query("conversations")
      .withIndex("by_user_via_link", (q: any) => q.eq("user_id", link.user_id).eq("project_via_link", link.move_mark))
      .paginate({ numItems: SCAN_ROWS, cursor: position });
    let undone = 0;
    for (const c of page.page) {
      if (String(c.project_id) !== String(link.project_id)) continue;
      undone++;
      await ctx.db.patch(c._id, { project_id: undefined, project_via_link: undefined });
    }
    const left = Math.max(0, (link.moved_count ?? 0) - undone);
    await ctx.db.patch(link._id, page.isDone
      ? { move_mark: undefined, moved_count: undefined, move_run: undefined, run_at: undefined, updated_at: now }
      : { moved_count: left, run_at: now, updated_at: now });
    return page.isDone ? null : page.continueCursor;
  }
  const target = targetOfLink(link);
  const project = await ctx.db.get(link.project_id);
  // The move takes sessions into the project by the rule placement uses: a project it could not place a session in (finished, or
  // no longer readable) takes none. The run ends, and a marker with nothing moved under it goes too, so no Undo is offered for nothing.
  if (!target || !project || !takesLinkedSessions(project) || !(await canAccessProject(ctx as any, link.user_id, project))) {
    await ctx.db.patch(link._id, { move_run: undefined, run_at: undefined, move_mark: link.moved_count ? link.move_mark : undefined, updated_at: now });
    return null;
  }
  const { rows, next } = await scanPage(ctx, link.user_id, target, position);
  for (const c of rows) await ctx.db.patch(c._id, { project_id: link.project_id, project_via_link: link.move_mark });
  const moved = (link.moved_count ?? 0) + rows.length;
  await ctx.db.patch(link._id, next === null
    ? { moved_count: moved || undefined, move_mark: moved ? link.move_mark : undefined, move_run: undefined, run_at: undefined, updated_at: now }
    : { moved_count: moved, run_at: now, updated_at: now });
  return next;
}
