// The one read of a role's brief and charter. Both are documents with their
// own access, which can be narrower than the role's: everybody in the
// workspace sees the role, and a document limited to its owner opens for the
// owner alone. So every read names who is asking, and gets the document,
// "closed" (there is one this reader can't open) or "none". Whoever would
// write a new document over a missing one asks for the difference.
// lib/roleDocs.guard.test.ts fails on a module that reads the rows itself.
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessDoc } from "./access";
import { limitLeavesOpen } from "./limitedDoc";
import { resolveWorkspaceKey, workspaceKey } from "./accessKeys";

export type RoleDocKind = "brief" | "charter";
export type RoleDocRead = { state: "none" } | { state: "closed" } | { state: "open"; doc: Doc<"docs"> };
type RoleRow = { brief_doc_id?: unknown; charter_doc_id?: unknown; team_id?: unknown; scope_user_id?: unknown; handle?: string };

/** Nobody in particular: a cron or a pass whose result others read. It opens
 *  only what everyone who can see the role can open. */
export const NOBODY = null;
export type RoleDocViewer = Id<"users"> | typeof NOBODY;

/** What a surface shows in place of a text its reader can't open. */
export const CLOSED_ROLE_DOC: Record<RoleDocKind, string> = {
  brief: "This brief is limited to its owner. You can't open it.",
  charter: "This charter is limited to its owner. You can't open it.",
};

/** The standing session's state line while its brief is limited. */
export const LIMITED_BRIEF_STATE = "Brief limited to its owner";

export async function readRoleDoc(ctx: { db: any }, role: RoleRow, kind: RoleDocKind, viewer: RoleDocViewer): Promise<RoleDocRead> {
  const id = kind === "brief" ? role.brief_doc_id : role.charter_doc_id;
  const doc = id ? await ctx.db.get(id) : null;
  if (!doc) return { state: "none" };
  const boundary = role.team_id
    ? workspaceKey({ type: "team", teamId: role.team_id as Id<"teams"> })
    : workspaceKey({ type: "personal", userId: role.scope_user_id as Id<"users"> });
  const open = viewer ? await canAccessDoc(ctx, viewer, doc) : (await resolveWorkspaceKey(ctx, doc)) === boundary;
  return open ? { state: "open", doc } : { state: "closed" };
}

/** Whether a limit closes this text to somebody who can see the role. What is
 *  written from it for others (a state line, a summary, a proposal) carries
 *  none of its words then, whoever runs the write. */
export async function roleDocLimited(ctx: { db: any }, role: RoleRow, kind: RoleDocKind): Promise<boolean> {
  return (await textLimitedFrom(ctx, role, kind, NOBODY)) !== null;
}

/** The text a limit keeps from `viewer`, or null when it keeps none. It is for
 *  finding its words in something they are about to read, never for showing. */
export async function textLimitedFrom(ctx: { db: any }, role: RoleRow, kind: RoleDocKind, viewer: RoleDocViewer): Promise<string | null> {
  const id = kind === "brief" ? role.brief_doc_id : role.charter_doc_id;
  const doc = id ? await ctx.db.get(id) : null;
  return doc && !(await limitLeavesOpen(ctx, doc, viewer)) ? String(doc.content ?? "") : null;
}

/** The document, or null both when there is none and when it can't be opened. */
export async function openRoleDoc(ctx: { db: any }, role: RoleRow, kind: RoleDocKind, viewer: RoleDocViewer): Promise<Doc<"docs"> | null> {
  const read = await readRoleDoc(ctx, role, kind, viewer);
  return read.state === "open" ? read.doc : null;
}

/** The document a write lands in, or null when the role has none and one may
 *  be made. A document this person can't open refuses the write. */
export async function roleDocToWrite(ctx: { db: any }, role: RoleRow, kind: RoleDocKind, viewer: RoleDocViewer): Promise<Doc<"docs"> | null> {
  const read = await readRoleDoc(ctx, role, kind, viewer);
  if (read.state === "closed") throw new Error(`${role.handle ? `@${role.handle}'s` : "This role's"} ${kind} is limited to its owner. Nothing was written, and no second ${kind} was made: its owner can open it with cast doc limit <doc> --off`);
  return read.state === "open" ? read.doc : null;
}

/** The text as a surface shows it: the words, "" for none, a fixed line for closed. */
export function shownRoleDoc(read: RoleDocRead, kind: RoleDocKind): string {
  return read.state === "open" ? String(read.doc.content ?? "") : read.state === "closed" ? CLOSED_ROLE_DOC[kind] : "";
}
