import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { resolveSessionConversation } from "./access";
import { computeWorkspaceKey } from "./accessKeys";
import { cliDocWriter, writeDocBody } from "./docBody";
import { openRoleDoc, readRoleDoc, roleDocLimited, roleDocToWrite, shownRoleDoc, type RoleDocViewer } from "./roleDocs";

// A role's charter has one home: its charter doc (org-roles-standing.md T2).
// The role row holds only `charter_doc_id`. Every surface that shows the
// charter, and every door that changes it (the role page, `cast role update
// --charter`, a proposal's charter edit, a template's loader), reads and
// writes the doc through these two functions, so what a person edits is what
// the role reads at its next run.

/** The charter's text as `viewer` may read it (lib/roleDocs): its doc's
 *  content, or "" for a role without one and for one they can't open. A
 *  surface that shows it, or writes from it, tells the two apart through
 *  shownCharterOf and charterToEdit. */
export async function roleCharterOf(ctx: { db: any }, role: any, viewer: RoleDocViewer): Promise<string> {
  return String((await openRoleDoc(ctx, role, "charter", viewer))?.content ?? "").trim();
}

/** The charter as a page shows it to `viewer`: a fixed line when they can't open it. */
export async function shownCharterOf(ctx: { db: any }, role: any, viewer: RoleDocViewer): Promise<string> {
  return shownRoleDoc(await readRoleDoc(ctx, role, "charter", viewer), "charter").trim();
}

/** The text an edit starts from. Refused when `viewer` can't open the charter. */
export async function charterToEdit(ctx: { db: any }, role: any, viewer: RoleDocViewer): Promise<string> {
  return String((await roleDocToWrite(ctx, role, "charter", viewer))?.content ?? "").trim();
}

/** Add a line to the charter's timeline, for a change to the role `userId`
 *  made. A charter they can't open gets none; the org log has the change. */
export async function noteOnCharter(ctx: { db: any }, userId: Id<"users">, role: any, words: (name: string | undefined) => string): Promise<void> {
  const charter: any = await openRoleDoc(ctx, role, "charter", userId);
  if (!charter) return;
  const now = Date.now();
  const user = await ctx.db.get(userId);
  await ctx.db.patch(charter._id, { entries: [...(charter.entries ?? []), { type: "note", timestamp: now, content: words(user?.name), author: user?.name ?? "a person" }], updated_at: now });
}

/** The charter a role is born with when nobody wrote one: its job, in a sentence. */
export function defaultCharter(role: { name: string }, scopeNames: string[], parentName: string): string {
  return scopeNames.length
    ? `${role.name} looks after the work in its area on behalf of ${parentName}: it keeps the area's plans and tasks moving, reports what changed and why, and raises what needs a person with a recommendation.`
    : `${role.name} works on behalf of ${parentName}: it runs its routine, answers what it is asked, and raises what needs a person with a recommendation.`;
}

/** A new charter doc for `role`, holding `content`. The caller sets `charter_doc_id`. */
export async function insertCharterDoc(ctx: { db: any }, userId: Id<"users">, role: { name: string; team_id?: Id<"teams"> | null }, content: string): Promise<Id<"docs">> {
  const now = Date.now();
  return await ctx.db.insert("docs", {
    user_id: userId,
    team_id: role.team_id ?? undefined,
    // The role's boundary, the key an undo of a charter edit is checked against (orgChanges.mayWrite).
    workspace: computeWorkspaceKey({ user_id: userId, team_id: role.team_id ?? undefined }, null),
    title: `Charter: ${role.name}`,
    content,
    doc_type: "charter",
    source: "human",
    created_at: now,
    updated_at: now,
  });
}

// A charter belongs to the humans (org-roles-standing.md T2): no session
// carrying a standing or hand pointer may write one, through the doc's own
// write or through the role's charter edit. Keyed on the STORED doc type, so
// retyping the doc in the same call cannot slip past it, and on a session the
// caller RUNS (resolveSessionConversation resolves only rows the caller can
// see; the ownership check keeps a teammate's id from mattering).
export async function refuseRoleCharterWrite(ctx: any, userId: Id<"users">, doc: any, sessionRef: string | undefined): Promise<void> {
  if (doc.doc_type !== "charter" || !sessionRef) return;
  const caller = await resolveSessionConversation(ctx, userId, sessionRef);
  if (!caller || String(caller.user_id) !== String(userId)) return;
  if (caller.standing_role_id || caller.org_role_id) {
    throw new Error("A charter is written by people: a role's session or a hand may read it but not change it");
  }
}

/** Replace the charter's text. Writes the doc the way every whole-body write
 *  does (lib/docBody), so an open editor remounts on it and unsaved editor
 *  steps refuse the write. A role without a doc gets one. Returns the doc id
 *  when it was created here, for the caller to store on the row. */
export async function writeRoleCharter(ctx: MutationCtx, userId: Id<"users">, role: any, text: string, fromSession?: string): Promise<Id<"docs"> | null> {
  const content = text.trim();
  await refuseRoleCharterWrite(ctx, userId, { doc_type: "charter" }, fromSession);
  const doc = await roleDocToWrite(ctx, role, "charter", userId);
  if (!doc) return await insertCharterDoc(ctx, userId, role, content);
  if ((doc.content ?? "").trim() === content) return null;
  await writeDocBody(ctx, doc, { content, title: doc.title }, {
    writer: await cliDocWriter(ctx, userId, fromSession),
    reread: "open the role's charter again",
  });
  return null;
}

/** The charter as an analyzer reads it. What it writes from it is a proposal the team reads, so a team role's limited charter gives nothing, to its owner too. */
export async function charterForProposals(ctx: { db: any }, role: any, viewer: Id<"users">): Promise<string> {
  return role.team_id && (await roleDocLimited(ctx, role, "charter")) ? "" : roleCharterOf(ctx, role, viewer);
}
