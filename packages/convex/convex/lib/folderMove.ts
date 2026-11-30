// Moving a session to the folder, and so the workspace, its work belongs in
// (ct-103570). A session's workspace is fixed at start from its folder's
// directory mapping; one that started in a team repo and worked in a personal
// one sat where teammates could read it. The daemon notices the drift
// (reportFolderDrift), the agent runs `cast migrate move --dir`
// (moveToFolder), and this module holds the parts both share:
//
// - the direction of a move, from the workspace the session is in to the one
//   its new folder maps to: same, narrow (into personal: it only hides work,
//   so it happens now and a card offers it back) or widen (into a team: it
//   adds viewers, so nothing moves until the owner answers a card);
// - performFolderMove, the one write of a move: folder fields, visibility
//   through patchConversationVisibility, kill and resume in the new folder,
//   and the notice the restarted agent reads;
// - settleFolderMoveCard, which acts on either card's answer from
//   settleResolution, so the person's click is the consent.
//
// No function definitions here: sessionDecisions imports this module and this
// module imports askCore from it, the same shape as lib/personWait.ts.

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { formatFolderMovedNotice, isHostedAgentType, repositoryKeyOfRemote, titleLine } from "@codecast/shared/contracts";
import { resolveTeamForPath, teamVisibleConvTeam, type DirectoryMapping } from "../privacy";
import { patchConversationVisibility } from "./conversationVisibility";
import { isTeamOwnedConversation } from "./viewerTriage";
import { enqueueKillAndResume } from "../conversations";
import { enqueuePendingMessage } from "../pendingMessages";
import { askCore, withdrawCore, type AnsweredBy } from "../sessionDecisions";
import type { Verdict } from "./decisionVerdict";

// Every mutation has a scheduler; sessionDecisions types it optional for its pure tests.
type Ctx = { db: any; scheduler?: any };
type Conv = Doc<"conversations">;
type DecisionRow = Doc<"session_decisions">;

export type FolderTarget = { dir: string; git_root?: string; git_remote_url?: string };
export type FolderVisibility = NonNullable<Conv["folder_move"]>["from_visibility"];
export type MoveDirection = "same" | "narrow" | "widen";

/** The team whose workspace the session is in now; undefined is personal. */
export function currentWorkspaceTeam(conv: FolderVisibility): Id<"teams"> | undefined {
  return teamVisibleConvTeam(conv);
}

/** The team whose workspace a session in `target` would be shared with, by the
 *  owner's directory mappings and the resolver creation uses; undefined is
 *  personal (no mapping, a private lock, or a mapping that routes without
 *  sharing). A move is made now, so a mapping's share start always covers it. */
export async function targetWorkspaceTeam(ctx: { db: any }, ownerId: Id<"users">, target: FolderTarget): Promise<Id<"teams"> | undefined> {
  const mappings = await ctx.db
    .query("directory_team_mappings")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", ownerId))
    .collect();
  const { teamId, isPrivate } = resolveTeamForPath(
    mappings as DirectoryMapping[],
    target.git_root || target.dir,
    undefined,
    undefined,
    repositoryKeyOfRemote(target.git_remote_url),
  );
  return teamId && !isPrivate ? teamId : undefined;
}

export function moveDirection(from: Id<"teams"> | undefined, to: Id<"teams"> | undefined): MoveDirection {
  if (String(from ?? "") === String(to ?? "")) return "same";
  return to ? "widen" : "narrow";
}

/** The visibility fields a session takes in a workspace: personal, or shared
 *  with team T as creation shares a session in a folder T's mapping covers. */
export function visibilityFor(teamId: Id<"teams"> | undefined): FolderVisibility {
  return teamId
    ? { team_id: teamId, is_private: false, auto_shared: true, team_visibility: undefined }
    : { team_id: undefined, is_private: true, auto_shared: undefined, team_visibility: undefined };
}

/** The four visibility fields exactly as the row holds them, for a move back. */
export function visibilityOf(conv: Pick<Conv, "team_id" | "is_private" | "auto_shared" | "team_visibility">): FolderVisibility {
  return { team_id: conv.team_id, is_private: conv.is_private, auto_shared: conv.auto_shared, team_visibility: conv.team_visibility };
}

export async function teamName(ctx: { db: any }, teamId: Id<"teams"> | undefined): Promise<string> {
  const team = teamId ? await ctx.db.get(teamId) : null;
  return team?.name || "the team";
}

/** A workspace as the agent's notices name it. */
export async function workspaceLabel(ctx: { db: any }, teamId: Id<"teams"> | undefined): Promise<string> {
  return teamId ? `the ${await teamName(ctx, teamId)} workspace` : "your personal workspace";
}

export function folderOf(conv: Pick<Conv, "project_path" | "git_root">): string {
  return conv.project_path ?? conv.git_root ?? "";
}

/** Why this session can never be moved by folder, or null. */
export async function folderMoveRefusal(ctx: { db: any }, conv: Conv): Promise<string | null> {
  if (isHostedAgentType(conv.agent_type)) return "the hosted assistant has no folder to move";
  if (conv.register_only) return "codecast does not resume a registered session, so it can't move it";
  if (conv.is_subagent || conv.parent_conversation_id) return "a subagent runs inside its parent session: move the parent";
  if (await isTeamOwnedConversation(ctx, conv._id, conv)) return "a team session stays in its team's workspace";
  return null;
}

/**
 * The one write of a move. Points the row at the new folder, gives it
 * `visibility` (null keeps it), restarts the agent there with its history
 * rebuilt from the database, and queues the notice it reads first.
 * `hideDescendants` (a narrowing move only): every shared worker and
 * subagent below it that the same person owns goes personal, in paged
 * follow-up mutations, unrestarted. Children only ever lose viewers: no move
 * shares one, and moving the parent back leaves them personal.
 */
export async function performFolderMove(
  ctx: Ctx,
  conv: Conv,
  target: FolderTarget,
  visibility: FolderVisibility | null,
  actor: Id<"users">,
  opts: { hideDescendants?: boolean } = {},
): Promise<void> {
  await ctx.db.patch(conv._id, { project_path: target.dir, git_root: target.git_root, git_remote_url: target.git_remote_url });
  if (visibility) await patchConversationVisibility(ctx, conv, { ...visibility }, actor);
  const moved: Conv = (await ctx.db.get(conv._id))!;
  const queued = await enqueueKillAndResume(ctx as any, moved.user_id, moved, { forceReconstitute: true, cause: "folder_move" });
  // A move right after another (a "Move it back" before the machine took the
  // first resume) joins the resume already queued, which names the old folder.
  if (queued.deduplicated) await repointQueuedResumes(ctx, moved, target.dir);
  await enqueuePendingMessage(ctx, moved, moved.user_id, {
    content: formatFolderMovedNotice({ dir: target.dir, workspace: await workspaceLabel(ctx, currentWorkspaceTeam(moved)) }),
    client_id: `folder-moved:${conv._id}:${Date.now()}`,
  });
  if (opts.hideDescendants) {
    await ctx.scheduler?.runAfter(0, internal.folderMove.hideChildren, { parent_id: conv._id, via: "spawned", cursor: null, depth: 0 });
  }
}

/** Point the session's unclaimed queued resumes at `dir`. */
async function repointQueuedResumes(ctx: { db: any }, conv: Conv, dir: string): Promise<void> {
  const pending = await ctx.db
    .query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", conv.user_id).eq("executed_at", undefined))
    .collect();
  for (const command of pending) {
    if (command.command !== "resume_session" || command.claimed_by) continue;
    const args = JSON.parse(command.args || "{}");
    if (String(args.conversation_id ?? "") !== String(conv._id) || args.project_path === dir) continue;
    await ctx.db.patch(command._id, { args: JSON.stringify({ ...args, project_path: dir, force_reconstitute: true }) });
  }
}

export const CHILD_PAGE = 50;
/** How deep the descendant walk goes: a guard against a spawned_by loop. */
export const CHILD_DEPTH_MAX = 20;

const childIndex = (via: "spawned" | "parent") => via === "spawned"
  ? { index: "by_spawned_by", field: "spawned_by_conversation_id" }
  : { index: "by_parent_conversation_id", field: "parent_conversation_id" };

async function hasChildren(ctx: { db: any }, id: Id<"conversations">): Promise<boolean> {
  for (const via of ["spawned", "parent"] as const) {
    const { index, field } = childIndex(via);
    if (await ctx.db.query("conversations").withIndex(index, (q: any) => q.eq(field, id)).first()) return true;
  }
  return false;
}

/** One page of a session's children (`via`: workers by spawned_by, subagents
 *  by parent): each one the same person owns that is shared goes personal.
 *  Returns the next cursor (null when that index is done) and the children
 *  that have children of their own, for the caller to walk next. */
export async function hideChildrenPage(
  ctx: { db: any; scheduler?: any },
  parentId: Id<"conversations">,
  via: "spawned" | "parent",
  cursor: string | null,
): Promise<{ hidden: number; next: string | null; parents: Id<"conversations">[] }> {
  const parent: Conv | null = await ctx.db.get(parentId);
  if (!parent) return { hidden: 0, next: null, parents: [] };
  const { index, field } = childIndex(via);
  const page = await ctx.db
    .query("conversations")
    .withIndex(index, (q: any) => q.eq(field, parentId))
    .paginate({ numItems: CHILD_PAGE, cursor });
  let hidden = 0;
  const parents: Id<"conversations">[] = [];
  for (const child of page.page as Conv[]) {
    if (String(child.user_id) !== String(parent.user_id)) continue;
    if (currentWorkspaceTeam(child)) {
      // Locked, not just personal: the child still sits in the team's folder,
      // and a resume's path restamp or a mapping save would share it again.
      await patchConversationVisibility(ctx, child, { ...visibilityFor(undefined), team_visibility: "private" }, parent.user_id);
      hidden++;
    }
    if (await hasChildren(ctx, child._id)) parents.push(child._id);
  }
  return { hidden, next: page.isDone ? null : page.continueCursor, parents };
}

const quotedTitle = (conv: Conv) => `"${(titleLine(conv.title) || "this session").replace(/"/g, "'").slice(0, 100)}"`;

/** Post a move's card. Addressed to the owner alone; a workspace whose
 *  roster can't name them (a second-party owner) falls back to the
 *  session's own people. */
async function postCard(ctx: Ctx, conv: Conv, card: { question: string; options: Array<{ label: string; description: string }>; blocking: boolean; silent?: boolean; default_option?: number }): Promise<{ id: Id<"session_decisions">; short_id?: string }> {
  const base = { session_id: conv.session_id, category: "access", ...card };
  let asked = await askCore(ctx, { userId: conv.user_id }, { ...base, to: [String(conv.user_id)] });
  if (asked?.error && String(asked.error).startsWith("--to")) asked = await askCore(ctx, { userId: conv.user_id }, base);
  if (asked?.error) throw new Error(String(asked.error));
  return { id: asked.id, short_id: asked.short_id };
}

export type MoveResult =
  | { moved: true; direction: "same" | "narrow"; dir: string; workspace: string; card?: { id: Id<"session_decisions">; short_id?: string } }
  | { moved: false; direction: "widen"; dir: string; workspace: string; card: { id: Id<"session_decisions">; short_id?: string }; waiting_on: string };

/**
 * Move `conv` to `target`, by direction: same workspace moves now; narrowing
 * moves now and posts the advisory card that offers it back; widening moves
 * nothing and posts the blocking card whose "Move it" makes the move.
 * The caller has authenticated the owner and checked folderMoveRefusal.
 */
export async function moveToFolderCore(ctx: Ctx, conv: Conv, target: FolderTarget, now: number): Promise<MoveResult> {
  if (target.dir === conv.project_path) throw new Error(`this session is already in ${target.dir}`);
  const open = conv.folder_move ? ((await ctx.db.get(conv.folder_move.card_id)) as DecisionRow | null) : null;
  if (open?.status === "pending") {
    if (conv.folder_move!.kind === "widen") throw new Error(`a move of this session is already waiting on its card (${open.short_id ?? open._id})`);
    // An offer to move back that nobody took is past: this move replaces it.
    await withdrawCore(ctx, open, now, undefined, "the session moved again");
    conv = (await ctx.db.get(conv._id))!;
  }
  const fromTeam = currentWorkspaceTeam(conv);
  const toTeam = await targetWorkspaceTeam(ctx, conv.user_id, target);
  const direction = moveDirection(fromTeam, toTeam);
  const workspace = await workspaceLabel(ctx, toTeam);
  const fromDir = folderOf(conv);
  const stamp = (cardId: Id<"session_decisions">, kind: "narrow" | "widen", before: Conv) => ({
    card_id: cardId,
    kind,
    from_dir: fromDir,
    from_git_root: before.git_root,
    from_git_remote_url: before.git_remote_url,
    from_visibility: visibilityOf(before),
    to_dir: target.dir,
    to_git_root: target.git_root,
    to_git_remote_url: target.git_remote_url,
    to_team_id: toTeam,
    at: now,
  });

  if (direction === "same") {
    await performFolderMove(ctx, conv, target, null, conv.user_id);
    return { moved: true, direction, dir: target.dir, workspace };
  }

  if (direction === "narrow") {
    const before = conv;
    const team = await teamName(ctx, fromTeam);
    await performFolderMove(ctx, conv, target, visibilityFor(undefined), conv.user_id, { hideDescendants: true });
    const moved: Conv = (await ctx.db.get(conv._id))!;
    const card = await postCard(ctx, moved, {
      question: `Moved ${quotedTitle(moved)} to your personal workspace`,
      options: [
        { label: "Keep it there", description: `continues in ${target.dir}; ${team} no longer sees it` },
        { label: `Move it back to ${team}`, description: `resumes in ${fromDir}; ${team} sees this session again (its workers stay personal)` },
      ],
      blocking: false,
      default_option: 0,
      // Its answer acts here (settleFolderMoveCard); the agent has nothing to do with "Keep it there".
      silent: true,
    });
    await ctx.db.patch(conv._id, { folder_move: stamp(card.id, "narrow", before) });
    return { moved: true, direction, dir: target.dir, workspace, card };
  }

  const team = await teamName(ctx, toTeam);
  const losing = fromTeam ? ` and ${await teamName(ctx, fromTeam)} no longer does` : "";
  const card = await postCard(ctx, conv, {
    question: `Move ${quotedTitle(conv)} to ${team}?`,
    options: [
      { label: "Move it", description: `continues in ${target.dir}; ${team} sees the whole session${losing}` },
      { label: "Keep it here", description: `stays in ${fromDir}, visible as it is now` },
    ],
    blocking: true,
  });
  await ctx.db.patch(conv._id, { folder_move: stamp(card.id, "widen", conv) });
  const owner = await ctx.db.get(conv.user_id);
  return { moved: false, direction, dir: target.dir, workspace, card, waiting_on: owner?.name || owner?.email || "your person" };
}

/**
 * A folder move's card was resolved (every path reaches settleResolution).
 * Only the conversation's owner, answering as a person, acts: the narrow
 * card's "Move it back" restores the old folder and the exact old visibility,
 * the widen card's "Move it" makes the move. Their other option, a dismissal
 * or a withdrawal clears the pending move; anyone else's answer changes nothing.
 */
export async function settleFolderMoveCard(ctx: Ctx, row: DecisionRow, verdict: Verdict, by: AnsweredBy): Promise<void> {
  const conv: Conv | null = await ctx.db.get(row.conversation_id);
  const fm = conv?.folder_move;
  if (!conv || !fm || String(fm.card_id) !== String(row._id)) return;
  const byOwner = by.kind === "user" && !!by.signed_in && !by.via && String(by.user_id ?? "") === String(conv.user_id);
  if (verdict.status === "answered" && !byOwner) return;
  await ctx.db.patch(conv._id, { folder_move: undefined });
  if (verdict.status !== "answered") return;
  const acts = fm.kind === "narrow" ? verdict.answer_index === 1 : verdict.answer_index === 0;
  if (!acts) return;
  const fresh: Conv = (await ctx.db.get(conv._id))!;
  if (await folderMoveRefusal(ctx, fresh)) return;
  if (fm.kind === "narrow") {
    await performFolderMove(ctx, fresh, { dir: fm.from_dir, git_root: fm.from_git_root, git_remote_url: fm.from_git_remote_url }, fm.from_visibility, conv.user_id);
  } else {
    // Out of team A into team B: A stops seeing the workers too (the card says A no longer sees it).
    const fromTeam = currentWorkspaceTeam(fm.from_visibility);
    const leavesTeam = !!fromTeam && String(fromTeam) !== String(fm.to_team_id ?? "");
    await performFolderMove(ctx, fresh, { dir: fm.to_dir, git_root: fm.to_git_root, git_remote_url: fm.to_git_remote_url }, visibilityFor(fm.to_team_id), conv.user_id, { hideDescendants: leavesTeam });
  }
}
