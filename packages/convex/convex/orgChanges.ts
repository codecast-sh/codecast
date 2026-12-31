import { v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getAuthenticatedUserId } from "./pendingMessages";
import { workspaceGrantsAccess } from "./lib/access";
import { roleByHandleForRead, rolesInBoundary, userCanAdminRole } from "./lib/orgAccess";
import { checkConversationAccess } from "./privacy";
import { performReparentSession } from "./sessionOwnership";
import { namerFor } from "./lib/personNaming";
import { performReparentRole, performSetCaps, performSetTrust, performUpdateRole } from "./orgRoles";
import { ownerSetOf, removeSessionOwnerRow, setSessionOwnerRows, syncPrimaryOwnerCache } from "./sessionOwners";
import { proposalNamesFor } from "./lib/closedProposals";
import { patchTask } from "./lib/agentTaskRows";
import { recalcPlanProgress } from "./tasks";
import { setTaskStatus } from "./orgInit";
import { outsideKeptArea, scopeIds } from "./lib/orgScope";
import { cliDocWriter, writeDocBody } from "./lib/docBody";
import { CLOSED_ROLE_DOC, readRoleDoc } from "./lib/roleDocs";
import { noteOrgChange, openOrgBatch, openBatchId, resumeOrgBatch, sessionParent, withOrgChange, type OrgWrite } from "./lib/orgChangeLog";
import { withOwnersAudit } from "./lib/ownersAudit";
import { roleMayHoldSession } from "./lib/sessionTell";
import { letGoAgain, releaseLater, releaseStranded, undoLater } from "./orgRelease";
import { pastSeatsFromLog } from "./lib/roleSeats";
import { canonical, dependentBatches, invertRow, type OrgLogEntry, type OrgLogRow, type OrgUndoPreview } from "@codecast/shared/contracts/orgChange";

type Ctx = { db: any; auth?: any; scheduler?: any };
type StoredRow = OrgLogRow & { workspace: string; writes?: OrgWrite[]; created_at: number };
type Step = { row: StoredRow; inverse: OrgLogRow; writes: OrgWrite[]; parent?: NonNullable<OrgLogRow["before"]["parent"]>; /** Sessions that come off a role this undo retires, each with that role. */ releases?: Map<string, any> };
const CAP = 1000;
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const fieldsMatch = (doc: any, fields: Record<string, any>) => !!doc && Object.entries(fields).every(([key, value]) => same(doc[key] ?? null, value));
const patchOf = (fields: Record<string, any>) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value === null ? undefined : value]));

function publicRow(row: any): OrgLogRow {
  const { _id, batch, seq, kind, subject, before, after, effects, labels, role_ids, undoes, undone_by } = row;
  return { _id, batch, seq, kind, subject, before: { ...before }, after: { ...after }, effects: { ...effects }, labels, role_ids, at: row.created_at, ...(undoes ? { undoes } : {}), ...(undone_by ? { undone_by } : {}) };
}

/** The log names a charter's text before and after an edit. A charter limited
 *  to its owner since (lib/roleDocs) shows a fixed line to everybody else. */
async function asReadBy(ctx: Ctx, userId: Id<"users">, rows: OrgLogRow[]): Promise<OrgLogRow[]> {
  const closed = new Map<string, boolean>();
  const hide = (f: OrgLogRow["before"]) => (f.charter ? { ...f, charter: CLOSED_ROLE_DOC.charter } : f);
  return Promise.all(rows.map(async (row) => {
    if (row.subject.type !== "role" || (!row.before.charter && !row.after.charter)) return row;
    if (!closed.has(row.subject.id)) {
      const role = await ctx.db.get(row.subject.id);
      closed.set(row.subject.id, !!role && (await readRoleDoc(ctx, role, "charter", userId)).state === "closed");
    }
    return closed.get(row.subject.id) ? { ...row, before: hide(row.before), after: hide(row.after) } : row;
  }));
}

async function rowsOf(ctx: Ctx, batch: string): Promise<StoredRow[]> {
  return (await ctx.db.query("org_changes").withIndex("by_batch", (q: any) => q.eq("batch", batch)).take(CAP + 1)).sort((a: any, b: any) => a.seq - b.seq);
}

async function requireBatch(ctx: Ctx, userId: Id<"users">, ref: string): Promise<any> {
  const id = ctx.db.normalizeId("org_change_batches", ref);
  const batch = id ? await ctx.db.get(id) : null;
  if (!batch || !(await workspaceGrantsAccess(ctx, userId, batch.workspace))) throw new Error("Org history entry not found");
  return batch;
}

async function mayChangeRow(ctx: Ctx, userId: Id<"users">, row: any): Promise<boolean> {
  if (!(await workspaceGrantsAccess(ctx, userId, row.workspace))) return false;
  if (row.subject.type === "role") return userCanAdminRole(ctx, userId, await ctx.db.get(row.subject.id));
  if (row.subject.type === "session") {
    const c = await ctx.db.get(row.subject.id);
    if (!c) return false;
    const access = await checkConversationAccess(ctx, userId, c);
    if (access !== "owner" && access !== "team") return false;
    const roleId = row.before.parent?.org_role_id ?? row.after.parent?.org_role_id;
    return !roleId || access === "owner" || userCanAdminRole(ctx, userId, await ctx.db.get(roleId));
  }
  if (row.subject.type === "person") return mayEditProfile(ctx, userId, row.workspace, await ctx.db.get(row.subject.id));
  const record = await ctx.db.get(row.subject.id);
  return !!record && record.workspace === row.workspace;
}

async function entryOf(ctx: Ctx, userId: Id<"users">, batch: any): Promise<OrgLogEntry> {
  const lead = batch.lead_row_id ? await ctx.db.get(batch.lead_row_id) : null;
  const actor = await ctx.db.get(batch.user_id);
  const undone = batch.undone_by;
  const target = batch.gesture === "undo" && batch.undoes ? await ctx.db.get(batch.undoes) : null;
  const targetLead = target?.workspace === batch.workspace && target.lead_row_id ? await ctx.db.get(target.lead_row_id) : null;
  const named = await proposalNamesFor(ctx, userId, batch);
  return {
    _id: String(batch._id), batch: String(batch._id), workspace: batch.workspace, ...(batch.team_id ? { team_id: String(batch.team_id) } : {}),
    seq: batch.seq, at: batch.created_at, door: batch.door, gesture: batch.gesture,
    actor: { user_id: String(batch.user_id), name: await namerFor(ctx, userId).name(actor), ...(named.proposal ? { proposal: named.proposal } : {}), ...(named.ask ? { ask: named.ask } : {}) },
    row_count: batch.row_count, kinds: batch.kinds, lead: lead ? (await asReadBy(ctx, userId, [publicRow(lead)]))[0] : null, role_ids: batch.role_ids,
    ...(batch.undoes ? { undoes: String(batch.undoes) } : {}),
    ...(batch.gesture === "undo" ? { undoes_lead: targetLead?.workspace === batch.workspace ? (await asReadBy(ctx, userId, [publicRow(targetLead)]))[0] : null } : {}),
    ...(undone ? { undone_by: { ...undone, name: await namerFor(ctx, userId).name(await ctx.db.get(undone.user_id)) } } : {}),
    may_undo: !!lead && await mayChangeRow(ctx, userId, lead),
  };
}

export async function listEntries(ctx: Ctx, userId: Id<"users">, args: { team_id?: Id<"teams">; role?: string; since?: number; before?: number; limit?: number }) {
  const workspace = args.team_id ? `team:${args.team_id}` : `user:${userId}`;
  if (!(await workspaceGrantsAccess(ctx, userId, workspace))) return null;
  let role: any = null;
  if (args.role) {
    const boundary = args.team_id ? { team_id: args.team_id } : { scope_user_id: userId };
    role = await roleByHandleForRead(ctx, boundary, args.role);
    if (!role) {
      const id = ctx.db.normalizeId("org_roles", args.role);
      role = id ? await ctx.db.get(id) : await ctx.db.query("org_roles").withIndex("by_short_id", (q: any) => q.eq("short_id", args.role)).first();
    }
    if (!role) return { entries: [], has_more: false };
  }
  const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 50)));
  const q = ctx.db.query("org_change_batches").withIndex("by_workspace", (q: any) => {
    let range = q.eq("workspace", workspace);
    if (args.since !== undefined) range = range.gte("created_at", args.since);
    if (args.before !== undefined) range = range.lt("created_at", args.before);
    return range;
  }).order("desc");
  const rows = await (role ? ctx.db.query("org_change_batches").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).order("desc").take(CAP) : q.take(limit + 1));
  const selected = rows.filter((b: any) => (!role || b.role_ids.includes(String(role._id))) && (args.since === undefined || b.created_at >= args.since) && (args.before === undefined || b.created_at < args.before));
  return { entries: await Promise.all(selected.slice(0, limit).map((b: any) => entryOf(ctx, userId, b))), has_more: selected.length > limit };
}

export async function getEntry(ctx: Ctx, userId: Id<"users">, ref: string) {
  const batch = await requireBatch(ctx, userId, ref);
  const rows = await rowsOf(ctx, batch._id);
  if (rows.length > CAP) throw new Error("This entry is too large to open at once");
  return { entry: await entryOf(ctx, userId, batch), rows: await asReadBy(ctx, userId, rows.filter((r) => r.workspace === batch.workspace).map(publicRow)) };
}

/** A profile is the person's own or a team admin's to change (orgPeople.performSetProfile). */
async function mayEditProfile(ctx: Ctx, userId: Id<"users">, workspace: string, m: any): Promise<boolean> {
  if (!m || `team:${m.team_id}` !== workspace) return false;
  if (String(m.user_id) === String(userId)) return true;
  const mine: any = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", m.team_id)).first();
  return mine?.role === "admin";
}

async function mayWrite(ctx: Ctx, userId: Id<"users">, workspace: string, write: OrgWrite, doc: any): Promise<boolean> {
  if (!doc) return false;
  if (write.table === "org_roles") return userCanAdminRole(ctx, userId, doc);
  if (write.table === "conversations") {
    const access = await checkConversationAccess(ctx, userId, doc);
    return access === "owner" || access === "team";
  }
  if (write.table === "agent_tasks") {
    const c = doc.originating_conversation_id ? await ctx.db.get(doc.originating_conversation_id) : null;
    return String(doc.user_id) === String(userId) || !!c && ["owner", "team"].includes(await checkConversationAccess(ctx, userId, c));
  }
  if (write.table === "anchors") return userCanAdminRole(ctx, userId, doc);
  if (write.table === "users") return !!doc.is_bot;
  if (write.table === "team_memberships") return mayEditProfile(ctx, userId, workspace, doc);
  return doc.workspace === workspace;
}

async function validateRestoredRoles(ctx: Ctx, writes: OrgWrite[], read: (id: string) => Promise<any>) {
  const roles = new Map<string, any>();
  for (const w of writes) {
    if (w.table !== "org_roles") continue;
    const restored = await read(w.id);
    if (!restored) continue;
    for (const r of [...await rolesInBoundary(ctx, restored), restored]) roles.set(String(r._id), await read(r._id));
  }
  const handles = new Set<string>();
  for (const role of roles.values()) {
    if (!role || role.status === "retired") continue;
    const handle = `${role.team_id ?? role.scope_user_id}:${role.handle}`;
    if (handles.has(handle)) return `Cannot restore @${role.handle}: that handle is now taken`;
    handles.add(handle);
    const seen = new Set<string>([String(role._id)]);
    let parent = role.reports_to;
    while (parent?.kind === "role") {
      if (seen.has(String(parent.role_id))) return "Cannot undo: the reporting line would form a cycle";
      seen.add(String(parent.role_id));
      const r = await read(parent.role_id);
      if (!r || r.status === "retired") return "Cannot undo: the previous parent role is no longer active";
      if (String(r.team_id ?? r.scope_user_id) !== String(role.team_id ?? role.scope_user_id)) return "Cannot undo across workspaces";
      const planProjectOf = new Map<string, string | null>();
      for (const id of [...(role.scope?.plan_ids ?? []), ...(r.scope?.plan_ids ?? [])]) planProjectOf.set(id, (await read(id))?.project_id ?? null);
      const outside = outsideKeptArea(r, scopeIds(role.scope), planProjectOf);
      if (outside.project_ids.length || outside.plan_ids.length) return "Cannot undo: the scope no longer fits its parent";
      parent = r.reports_to;
    }
    for (const id of [...(role.scope?.project_ids ?? []), ...(role.scope?.plan_ids ?? [])]) {
      const record = await read(id);
      if (!record || record.workspace !== (role.team_id ? `team:${role.team_id}` : `user:${role.scope_user_id}`)) return "Cannot undo: a former scope record is no longer in this workspace";
    }
  }
}

function inverseFor(row: StoredRow, writes: OrgWrite[], parent?: Step["parent"]): OrgLogRow {
  const inverse = invertRow(publicRow(row));
  const ids = new Set(writes.map((w) => w.id));
  const e = { ...inverse.effects };
  if (e.takeover) e.takeover = { ...e.takeover, sessions: e.takeover.sessions.filter((c) => ids.has(c.conversation_id)) };
  for (const key of ["sessions_released", "tasks_handed", "children_moved", "routines_started", "routines_stopped", "tasks_closed", "rows_moved"] as const) {
    if (e[key]) (e as any)[key] = e[key]!.filter((r: any) => ids.has(r.conversation_id ?? r.task_id ?? r.role_id ?? r.agent_task_id ?? r.id));
  }
  if (e.scope_gained && !ids.has(e.scope_gained.role_id)) delete e.scope_gained;
  if (e.seat && !ids.has(e.seat.conversation_id)) delete e.seat;
  if (!parent && row.subject.type === "session") { delete inverse.before.parent; delete inverse.after.parent; }
  inverse.effects = e;
  if (inverse.kind === "retire" && inverse.after.status === null) inverse.after = { ...inverse.after, status: "retired" };
  return inverse;
}

// `leaving` names the sessions this same undo takes off the role outside `writes`:
// on a later page, or because where they came from no longer takes them. A role in
// `releasing` lets go of whatever it still holds (orgRelease.ts), so none of that counts.
async function refuseOrphans(ctx: Ctx, writes: OrgWrite[], read: (id: string) => Promise<any>, leaving: ReadonlySet<string>, releasing: ReadonlySet<string>) {
  for (const w of writes) {
    if (w.table !== "org_roles" || (await read(w.id))?.status !== "retired") continue;
    const role = await ctx.db.get(w.id);
    const references: any[] = [];
    for (const [table, index, field] of [["conversations", "by_org_role", "org_role_id"], ["conversations", "by_standing_role", "standing_role_id"], ["tasks", "by_assignee_updated", "assignee"]]) {
      if (field === "org_role_id" && releasing.has(w.id)) continue;
      references.push(...await ctx.db.query(table).withIndex(index, (q: any) => q.eq(field, w.id)).take(CAP + 1 + leaving.size));
    }
    references.push(...await rolesInBoundary(ctx, role));
    const workspace = role.team_id ? `team:${role.team_id}` : `user:${role.scope_user_id}`;
    for (const table of ["projects", "plans", "initiatives"]) references.push(...await ctx.db.query(table).withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).take(CAP + 1));
    const staying = references.filter((c) => !leaving.has(String(c._id)));
    if (staying.length > CAP) return "Too much later work to retire this role safely in one undo";
    for (const candidate of staying) {
      const r = await read(candidate._id);
      const points = r?.org_role_id === w.id || r?.standing_role_id === w.id || (r?.assignee === w.id && !["done", "dropped"].includes(r.status)) || (r?.reports_to?.role_id === w.id && r.status !== "retired") || r?.owner_role_id === w.id || r?.owner?.role_id === w.id;
      if (points) return `Cannot retire @${role.handle}: later work still reports to it; move that work first`;
    }
  }
}

/** Why a session cannot go back under the role a write names, or null when it
 *  can: the refusals of performReparentSession, asked before anything is
 *  written, so one session is left alone and the rest of the undo goes on. */
async function cannotRefile(ctx: Ctx, userId: Id<"users">, w: OrgWrite, current: any, roleThen: (id: string) => Promise<any>): Promise<string | null> {
  const to = w.before.org_role_id;
  if (w.table !== "conversations" || !to || same(to, current.org_role_id)) return null;
  const role = await roleThen(to);
  if (!role || role.status === "retired") return "the role it was under is retired";
  if ((current.standing_role_id || current.anchor_id) && !("standing_role_id" in w.after) && !("anchor_id" in w.after)) return "it is a standing agent's own session now";
  if (role.team_id && String(current.team_id ?? "") !== String(role.team_id)) return "it is no longer in the role's team";
  if (!(await roleMayHoldSession(ctx, role, current))) return "it is private now, and the role is one the team can read";
  if ((await checkConversationAccess(ctx, userId, current)) !== "owner" && !(await userCanAdminRole(ctx, userId, role))) return "it is not yours to file there";
  return null;
}

/** Two moves of one session in one undo, the older first, as the one move from
 *  where the older found it to where the newer left it. */
const joined = (older: OrgWrite, newer: OrgWrite): OrgWrite => ({ ...older, before: { ...newer.before, ...older.before }, after: { ...older.after, ...newer.after } });
const follows = (older: OrgWrite, newer: OrgWrite) => Object.keys(older.after).every((k) => !(k in newer.before) || same(older.after[k] ?? null, newer.before[k] ?? null));

/** What undoing one row writes now: each record that still reads as the row left
 *  it goes back, the others are named in `leftAlone`. Null when nothing does.
 *  A session that cannot go back, filed under a role this undo retires, is put
 *  in `homeless` with that role: it still has to leave it. `onward` names the
 *  sessions whose write in `row` reaches past it, to where a page left them. */
async function stepFor(ctx: Ctx, userId: Id<"users">, row: StoredRow, read: (id: string) => Promise<any>, leftAlone: OrgUndoPreview["left_alone"], homeless: Map<string, string>, onward: ReadonlySet<string> = new Set()): Promise<Step | null> {
  // A role as this row's undo leaves it.
  const roleThen = async (id: string) => {
    const role = await read(id);
    const own = row.writes?.find((w) => w.table === "org_roles" && w.id === id);
    return role && own ? { ...role, ...patchOf(own.before) } : role;
  };
  const writes: OrgWrite[] = [];
  // Ids whose write stands: restored as recorded, or with only its owners
  // left as they are now.
  const standing = new Set<string>();
  const releases = new Map<string, any>();
  for (const w of row.writes ?? []) {
    const current = await read(w.id);
    const leaveAlone = (suffix: string, skipped: string) => leftAlone.push({ row: { ...publicRow(row), _id: `${row._id}:${suffix}`, subject: w.id === row.subject.id ? row.subject : { type: w.table === "conversations" ? "session" : w.table === "org_roles" ? "role" : w.table === "tasks" ? "task" : w.table === "plans" ? "plan" : w.table === "initiatives" ? "initiative" : w.table === "team_memberships" ? "person" : "project", id: w.id, label: current?.title ?? current?.name ?? row.subject.label }, skipped } });
    if (!(await mayWrite(ctx, userId, row.workspace, w, current))) {
      leftAlone.push({ row: { ...publicRow(row), _id: `${row._id}:unavailable`, skipped: "a related record is no longer available in this workspace" } });
      continue;
    }
    // A session's owners are judged apart from its other fields: owners that
    // moved since (a co-owner added) stay as they are, and the rest of the
    // write (the seat markers of an adopt) still comes back.
    const { owner_user_ids: ownersAfter, ...fieldsAfter } = w.after;
    // A role's old charter field is no longer its charter (lib/roleCharter): the rest of an old write is judged without it.
    if (w.table === "org_roles") delete fieldsAfter.charter;
    if (!fieldsMatch(current, fieldsAfter)) {
      leaveAlone(w.id, current ? "it changed after this, or is no longer editable by you" : "it no longer exists");
      continue;
    }
    const unfit = await cannotRefile(ctx, userId, w, current, roleThen);
    if (unfit) {
      const held = current.org_role_id ? await roleThen(String(current.org_role_id)) : null;
      if (held?.status === "retired") homeless.set(w.id, String(held._id));
      else leaveAlone(w.id, unfit);
      continue;
    }
    if (w.table === "conversations" && current.org_role_id && "org_role_id" in w.before && !w.before.org_role_id) {
      const left = await roleThen(String(current.org_role_id));
      if (left?.status === "retired") releases.set(w.id, left);
    }
    standing.add(w.id);
    if (ownersAfter === undefined || fieldsMatch(current, { owner_user_ids: ownersAfter })) {
      writes.push(w);
      continue;
    }
    leaveAlone(`${w.id}:owners`, "its owners changed after this");
    const { owner_user_ids: _owners, owner_rows: _rows, ...fieldsBefore } = w.before;
    if (Object.keys(fieldsAfter).length) writes.push({ ...w, before: fieldsBefore, after: fieldsAfter });
  }
  let parent: Step["parent"];
  if (row.subject.type === "session" && row.before.parent) {
    const c = await read(row.subject.id);
    const now = c ? await sessionParent(ctx, c) : null;
    // Taken back from where a page left it: that is where a redo returns it to.
    const w = onward.has(row.subject.id) ? row.writes?.find((w) => w.id === row.subject.id) : undefined;
    if (now && w && same([...now.owner_user_ids].sort(), [...(w.after.owner_user_ids ?? row.after.parent?.owner_user_ids ?? [])].sort())) row = { ...row, after: { ...row.after, parent: now } };
    if (now && same(now, row.after.parent)) parent = row.before.parent;
    else leftAlone.push({ row: { ...publicRow(row), skipped: "its reporting line changed after this" } });
  }
  const subjectWrite = row.writes?.find((w) => w.id === row.subject.id);
  if (subjectWrite && !standing.has(subjectWrite.id)) return null;
  const seatWrites = (row.writes ?? []).filter((w) => w.table === "anchors" || w.id === row.effects.seat?.conversation_id);
  if (seatWrites.some((w) => !standing.has(w.id))) return null;
  if (!writes.length && !parent) {
    if (!row.writes?.length) leftAlone.push({ row: { ...publicRow(row), skipped: "this older entry has no reversible snapshot" } });
    return null;
  }
  return { row, inverse: inverseFor(row, writes, parent), writes, parent, releases };
}

/** Records as the undo leaves them: `virtual` holds those a step already put back.
 *  A session reads with its owner set, which its write records as `owner_user_ids`. */
const undoReader = (ctx: Ctx, virtual: Map<string, any>) => async (id: string): Promise<any> => {
  if (virtual.has(String(id))) return virtual.get(String(id));
  const doc = await ctx.db.get(id);
  return doc && ctx.db.normalizeId("conversations", id) ? { ...doc, owner_user_ids: await ownerSetOf(ctx, doc._id, doc) } : doc;
};

export async function planUndo(ctx: Ctx, userId: Id<"users">, ref: string, included: string[] = []) {
  const original = await requireBatch(ctx, userId, ref);
  const target = original.undone_by ? await requireBatch(ctx, userId, original.undone_by.batch) : original;
  const redoing = target._id !== original._id;
  const preview: OrgUndoPreview = { batch: String(target._id), will_change: [], left_alone: [], depends: [], cannot_take_back: [] };
  const work = { steps: [] as Step[], pages: [] as StoredRow[], homeless: new Map<string, string>(), placed: new Map<string, string[]>(), unfinished: [] as Id<"org_change_batches">[] };
  const targetRows = await rowsOf(ctx, target._id);
  const firstSeq = Math.min(target.seq, ...targetRows.map((row) => row.seq));
  const later = await ctx.db.query("org_change_batches").withIndex("by_workspace_seq", (q: any) => q.eq("workspace", target.workspace).gt("seq", firstSeq)).take(CAP + 1);
  if (later.length > CAP || targetRows.length > CAP) return { original, target, preview: { ...preview, refused: "This history window is too large to undo safely" }, ...work };
  const candidates = [];
  let count = targetRows.length;
  // The entry's own chain (its undo, the redo of that, and on) is its history, never later work that depends on it.
  const chain = new Set<string>([String(target._id)]);
  for (const batch of later.filter((b: any) => b._id !== target._id).sort((a: any, b: any) => a.seq - b.seq)) {
    if (batch.undoes && chain.has(String(batch.undoes))) {
      chain.add(String(batch._id));
      if (batch.undoing) work.unfinished.push(batch._id);
      continue;
    }
    const rows = await rowsOf(ctx, batch._id);
    count += rows.length;
    if (count > CAP) return { original, target, preview: { ...preview, refused: "This history window is too large to undo safely" }, ...work };
    candidates.push({ batch: String(batch._id), undoes: batch.undoes, undone: !!batch.undone_by, rows: rows.map(publicRow) });
  }
  const dependencies = dependentBatches({ batch: String(target._id), rows: targetRows.map(publicRow) }, candidates);
  for (const dep of dependencies) preview.depends.push(await entryOf(ctx, userId, await requireBatch(ctx, userId, dep.batch)));
  if (included.some((id) => !dependencies.some((d) => d.batch === id))) throw new Error("Only the displayed dependent entries can be undone together");
  const batches = [...preview.depends, { _id: target._id, seq: target.seq }].sort((a, b) => b.seq - a.seq);
  const virtual = new Map<string, any>();
  const read = undoReader(ctx, virtual);
  const { steps, pages, homeless, placed } = work;
  // A page runs after every other row, so an older row that moved one of its
  // sessions takes it back over both moves at once, and the page leaves it out.
  const paged = new Map<string, { write: OrgWrite; rows: string[] }>();
  // The pages of one entry are all about its role: who may change it is read once.
  const mayPage = new Map<string, boolean>();
  const mayChange = async (row: StoredRow) => {
    if (!row.effects?.paged) return mayChangeRow(ctx, userId, row);
    const key = `${row.workspace}:${row.subject.id}`;
    if (!mayPage.has(key)) mayPage.set(key, await mayChangeRow(ctx, userId, row));
    return mayPage.get(key)!;
  };
  let messageCount = 0;
  const sessions = new Set<string>();
  const orderedRows = (await Promise.all(batches.map((batch) => rowsOf(ctx, batch._id)))).flat().sort((a, b) => b.seq - a.seq);
  for (const row of orderedRows) {
    // Pages an undone redo never reached count too: an older row had their session.
    if (row.effects?.paged) {
      for (const w of row.writes ?? []) {
        const later = paged.get(w.id);
        // A redo that went on past this page released the session again, in a newer row.
        if (later && row.undone_by) continue;
        if (w.table === "conversations") paged.set(w.id, { write: later && follows(w, later.write) ? joined(w, later.write) : w, rows: [...(later?.rows ?? []), String(row._id)] });
      }
    }
    if (row.undone_by) continue;
    if (!(await mayChange(row))) { preview.refused = "You can only undo changes you could make yourself"; continue; }
    if (row.effects?.restarted_fresh || row.effects?.reseated) {
      const what = row.effects.restarted_fresh ? "fresh restart" : "move of the seat to another session";
      preview.refused = String(row.batch) === String(target._id)
        ? (row.effects.restarted_fresh
          ? "A fresh restart cannot be undone: the old session was retired. Restart the role fresh again for a new session"
          : "Moving the seat cannot be undone: the old session was retired. Adopt another session with cast role adopt")
        : `This cannot be undone: a later ${what} depends on it, and it retired the old session`;
      continue;
    }
    // A retire's release page (orgRelease.ts) goes back in a transaction of its
    // own, which judges each session then: reading hundreds here would not fit.
    if (row.effects?.paged) {
      if (!row.writes?.length) continue;
      pages.push(row);
      preview.will_change.push(inverseFor(row, row.writes));
      continue;
    }
    const onward = new Set<string>();
    const reach: OrgWrite[] = [];
    for (const w of row.writes ?? []) {
      const later = w.table === "conversations" ? paged.get(w.id) : undefined;
      const whole = later && follows(w, later.write) ? joined(w, later.write) : null;
      if (whole && same((await read(w.id))?.org_role_id ?? null, whole.after.org_role_id ?? null)) onward.add(w.id);
      reach.push(whole && onward.has(w.id) ? whole : w);
    }
    const step = await stepFor(ctx, userId, onward.size ? { ...row, writes: reach } : row, read, preview.left_alone, homeless, onward);
    for (const id of onward) {
      if (!homeless.has(id) && !step?.writes.some((w) => w.id === id)) continue;
      for (const page of paged.get(id)!.rows) placed.set(page, [...(placed.get(page) ?? []), id]);
      paged.delete(id);
    }
    if (!step) continue;
    const { writes } = step;
    for (const w of writes) {
      virtual.set(w.id, { ...(await read(w.id)), ...patchOf(w.before) });
      if (w.table === "conversations") sessions.add(w.id);
    }
    steps.push(step);
    preview.will_change.push(step.inverse);
    messageCount += row.effects.takeover?.told?.sessions ?? 0;
  }
  const leaving = new Set([...homeless.keys(), ...pages.flatMap((p) => (p.writes ?? []).filter((w) => w.table === "conversations" && w.before.org_role_id !== p.subject.id).map((w) => w.id))]);
  // The retire this redoes was undone part way: the sessions that never left go too.
  const unreleased = redoing ? (target.unreleased ?? []).map((u: any) => String(u.role)) : [];
  for (const id of unreleased) {
    const retire = targetRows.find((r) => r.subject.id === id);
    const held: any[] = retire ? await ctx.db.query("conversations").withIndex("by_org_role", (q: any) => q.eq("org_role_id", id)).take(CAP) : [];
    const rest = held.filter((c) => !leaving.has(String(c._id)) && !sessions.has(String(c._id)));
    if (retire && rest.length) preview.will_change.push({ ...publicRow(retire), _id: `${retire._id}:unreleased`, kind: "scope", before: {}, after: {}, effects: { sessions_released: rest.map((c) => ({ conversation_id: String(c._id), short_id: c.short_id ?? String(c._id).slice(0, 7) })) } });
  }
  const refusal = await validateRestoredRoles(ctx, steps.flatMap((s) => s.writes), read) ?? await refuseOrphans(ctx, steps.flatMap((s) => s.writes), read, leaving, new Set(unreleased));
  if (refusal) preview.refused ??= refusal;
  if (messageCount) preview.cannot_take_back.push({ kind: "message_sent", count: messageCount });
  let worked = 0;
  for (const id of sessions) if ((await ctx.db.get(id))?.message_count) worked++;
  if (worked) preview.cannot_take_back.push({ kind: "session_worked", count: worked });
  return { original, target, preview, steps, pages, homeless, placed, unfinished: work.unfinished };
}

// A session's owners an undo puts back are one audited change (lib/ownersAudit),
// whichever of the writes below makes it.
async function restoreWrite(ctx: Ctx, userId: Id<"users">, w: OrgWrite, leaving?: any) {
  if (w.table !== "conversations") return restoreWriteCore(ctx, userId, w);
  const current = await ctx.db.get(w.id);
  if (!current) return restoreWriteCore(ctx, userId, w);
  return withOwnersAudit(ctx, current, { user_id: userId }, "org_undo", () => restoreWriteCore(ctx, userId, w, leaving));
}

async function restoreWriteCore(ctx: Ctx, userId: Id<"users">, w: OrgWrite, leaving?: any) {
  const current = await ctx.db.get(w.id);
  // A row logged before a role's charter moved to its doc (lib/roleCharter) may name the old field: it is never written back.
  const { owner_user_ids: owners, owner_rows: ownerRows, ...patch } = patchOf(w.before);
  if (w.table === "org_roles") delete patch.charter;
  if (w.table === "org_roles" && current.status !== "retired" && patch.status !== "retired") {
    if (patch.reports_to) await performReparentRole(ctx, userId, { role_id: w.id, reports_to: patch.reports_to });
    // The whole caps object as it was, the line's slots and start switch included
    // (LL5): a line switched on after the change goes back to off.
    if (patch.caps) await performSetCaps(ctx, userId, { role_id: w.id, hands: patch.caps.hands_per_day, wakes: patch.caps.wakes_per_day, tokens: patch.caps.tokens_per_day, cards: patch.caps.cards, line_on: patch.caps.line_on ?? (current.caps?.line_on ? false : undefined) });
    if (patch.trust) await performSetTrust(ctx, userId, { role_id: w.id, trust: patch.trust });
    const fields = Object.fromEntries(Object.entries(patch).filter(([k, value]) => ["name", "handle", "scope", "avatar", "status"].includes(k) && value !== undefined));
    if (Object.keys(fields).length) await performUpdateRole(ctx, userId, { role_id: w.id, ...fields, leave_sessions: true });
  }
  if (leaving) await letGoAgain(ctx, userId, leaving, current);
  else if (w.table === "conversations" && "org_role_id" in patch) {
    const owners = (await sessionParent(ctx, current)).owner_user_ids;
    await performReparentSession(ctx, userId, { session_id: w.id, via: "org_undo", target: patch.org_role_id ? { kind: "role", role_id: patch.org_role_id } : { kind: "user", owners: (await sessionParent(ctx, current)).owner_user_ids.length ? (await sessionParent(ctx, current)).owner_user_ids : [String(current.owner_user_id ?? current.user_id)] } });
    if (!owners.length) {
      for (const id of (await sessionParent(ctx, current)).owner_user_ids) await removeSessionOwnerRow(ctx, current._id, id as Id<"users">);
      await syncPrimaryOwnerCache(ctx, current._id);
    }
  }
  // A charter's text goes back the way every body write goes (lib/docBody), so an open editor remounts on it.
  if (w.table === "docs" && "content" in patch) {
    const { content, ...rest } = patch;
    await writeDocBody(ctx as any, current, { content: content ?? "", title: current.title }, { writer: await cliDocWriter(ctx as any, userId, undefined) });
    if (Object.keys(rest).length) await ctx.db.patch(w.id, rest);
    return;
  }
  if (w.table === "tasks" && patch.status) await setTaskStatus(ctx, { team_id: current.team_id }, current, patch.status, Date.now(), { actorUserId: userId });
  if (w.table === "anchors" && "status" in patch && current.team_id) {
    const memberships = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", current.bot_user_id).eq("team_id", current.team_id)).collect();
    if (patch.status === "decommissioned") { for (const m of memberships) await ctx.db.delete(m._id); }
    else if (!memberships.length) await ctx.db.insert("team_memberships", { user_id: current.bot_user_id, team_id: current.team_id, role: "member", joined_at: Date.now(), visibility: "full" });
  }
  // A routine that starts again, or goes back to the cadence it had before a
  // tune (S38), runs one interval from now. A tune taken back mid-run leaves
  // the slot to the arming after that run.
  const interval = patch.interval_ms ?? current.interval_ms;
  const rearm = interval && (patch.status === "scheduled" || ("interval_ms" in patch && current.status === "scheduled"));
  if (w.table === "agent_tasks") await patchTask(ctx, current, { ...patch, ...(rearm ? { run_at: Date.now() + interval, cadence_slot_at: undefined } : {}) });
  else await ctx.db.patch(w.id, patch);
  if (w.table === "conversations" && owners) await setSessionOwnerRows(ctx, current._id, owners, userId, ownerRows ?? [], { replaceTeam: true });
  if (w.table === "tasks" && current.plan_id) await recalcPlanProgress(ctx, current.plan_id, current._id, patch.status ?? current.status);
}

async function applyStep(ctx: Ctx, userId: Id<"users">, step: Step, teamId: Id<"teams"> | undefined): Promise<void> {
  // A session's step is one owners change, however many writes put it back.
  const subjectRow = step.row.subject?.type === "session" ? await ctx.db.get(step.row.subject.id) : null;
  const audited = <T>(run: () => Promise<T>): Promise<T> => (subjectRow ? withOwnersAudit(ctx, subjectRow, { user_id: userId }, "org_undo", run) : run());
  await withOrgChange(ctx, userId, { kind: step.inverse.kind, subject: step.row.subject, undoes: step.row._id as Id<"org_changes"> }, () => audited(async () => {
    for (const w of [...step.writes].reverse()) await restoreWrite(ctx, userId, w, step.releases?.get(w.id));
    if (step.parent) {
      const c = await ctx.db.get(step.row.subject.id);
      await performReparentSession(ctx, userId, { session_id: c._id, via: "org_undo", target: { kind: "user", owners: step.parent.owner_user_ids, mode: "set" } });
      if (step.parent.org_role_id) await performReparentSession(ctx, userId, { session_id: c._id, via: "org_undo", target: { kind: "role", role_id: step.parent.org_role_id } });
    }
    await noteOrgChange(ctx, userId, { workspace: step.row.workspace, team_id: teamId }, { kind: step.inverse.kind, subject: step.inverse.subject, before: step.inverse.before, after: step.inverse.after, effects: step.inverse.effects, labels: step.inverse.labels });
  }));
}

/** A redo takes back an undo row: the row that undo had taken back stands again. */
async function standAgain(ctx: Ctx, undoRow: StoredRow): Promise<void> {
  const restored = undoRow.undoes ? await ctx.db.get(undoRow.undoes) : null;
  if (!restored) return;
  await ctx.db.patch(restored._id, { undone_by: undefined });
  await ctx.db.patch(restored.batch, { undone_by: undefined });
}

/** A session a redo released, instead of putting it where the entry says, is
 *  recorded where it went, so the next undo finds it there: the row that took it
 *  off that role holds the release, and the entry's later moves of it are gone. */
async function recordReleased(ctx: Ctx, undoBatches: Iterable<string>, released: ReadonlyMap<string, OrgWrite>): Promise<void> {
  if (!released.size) return;
  const entries = new Set<string>();
  for (const undo of new Set(undoBatches)) {
    for (const row of await rowsOf(ctx, undo)) {
      const taken = row.undoes ? await ctx.db.get(row.undoes) : null;
      if (taken) entries.add(String(taken.batch));
    }
  }
  const rows = (await Promise.all([...entries].map((id) => rowsOf(ctx, id)))).flat().sort((a, b) => a.seq - b.seq);
  const found = new Set<string>();
  for (const row of rows) {
    const writes: OrgWrite[] = [];
    for (const w of row.writes ?? []) {
      const release = released.get(w.id);
      if (!release) writes.push(w);
      else if (found.has(w.id)) continue;
      else if (same(w.before.org_role_id ?? null, release.before.org_role_id ?? null)) { found.add(w.id); writes.push(release); }
      else writes.push(w);
    }
    if (canonical(writes) !== canonical(row.writes ?? [])) await ctx.db.patch(row._id, { writes });
  }
}

async function undoPage(ctx: Ctx, userId: Id<"users">, batch: any, page: StoredRow, redo: boolean, placed: string[]): Promise<number> {
  const row = placed.length ? { ...page, writes: page.writes?.filter((w) => !placed.includes(w.id)) } : page;
  const step = await stepFor(ctx, userId, row, undoReader(ctx, new Map()), [], new Map());
  resumeOrgBatch(ctx, batch._id);
  if (step) await applyStep(ctx, userId, step, batch.team_id);
  const ids = (row.writes ?? []).filter((w) => w.table === "conversations").map((w) => w.id);
  const released = await releaseStranded(ctx, userId, row.subject.id, ids);
  const settled = new Set([...(step?.writes ?? []).map((w) => w.id), ...released.keys()]);
  if (redo) {
    await recordReleased(ctx, [row.batch], released);
    await standAgain(ctx, row);
  }
  // The preview could not judge these one by one, so the entry says how many stayed.
  // One this undo moved on another page is where it belongs.
  const stayed = ids.filter((id) => !settled.has(id));
  const moved = new Set(stayed.length ? (await rowsOf(ctx, batch._id)).flatMap((r) => (r.writes ?? []).map((w) => w.id)) : []);
  const kept = stayed.filter((id) => !moved.has(id)).length;
  if (kept) {
    await withOrgChange(ctx, userId, { kind: row.kind, subject: row.subject }, () =>
      noteOrgChange(ctx, userId, { workspace: row.workspace, team_id: batch.team_id }, { kind: row.kind, subject: row.subject, labels: row.labels, effects: { sessions_kept: kept, paged: true } }));
  }
  return settled.size;
}

/** Take back the next release page of an entry whose own undo has run, then
 *  leave the rest to the next transaction. `batch` is that undo's entry, and
 *  `undoing` on it is what is left: the handoff sweep picks up a page that failed. */
export async function undoPagesCore(ctx: Ctx, batchId: Id<"org_change_batches">): Promise<{ changed: number }> {
  const batch = await ctx.db.get(batchId);
  const rest = batch?.undoing;
  if (!rest) return { changed: 0 };
  const [first, ...rows] = batch.undone_by ? [] : rest.rows;
  const row: StoredRow | null = first ? await ctx.db.get(first) : null;
  const changed = row && !row.undone_by && (await ctx.db.get(row.batch))?.undone_by?.batch === batch._id ? await undoPage(ctx, rest.by, batch, row, rest.redo, rest.placed?.find((p: any) => String(p.row) === String(first))?.ids ?? []) : 0;
  if (rows.length) await undoLater(ctx, batchId, { ...rest, rows });
  else {
    await ctx.db.patch(batchId, { undoing: undefined });
    if (!batch.undone_by) for (const role of rest.release ?? []) await ctx.scheduler?.runAfter(0, internal.orgRelease.next, { role_id: role });
  }
  return { changed };
}

export async function performUndo(ctx: Ctx, userId: Id<"users">, args: { batch: string; with?: string[]; api_token?: string; from_session?: string }, redo = false) {
  const original = await requireBatch(ctx, userId, args.batch);
  // "Redo is undo of the undo": an undo or redo entry stands for the entry it
  // took back or applied again, so a verb on it is the matching verb on that
  // entry, and the record keeps one chain. A struck one is already answered.
  if (original.gesture === "undo" || original.gesture === "redo") {
    if (!!original.undone_by !== redo) return { batch: original._id, already_applied: true };
    let root = original;
    while ((root.gesture === "undo" || root.gesture === "redo") && root.undoes) root = await requireBatch(ctx, userId, root.undoes);
    return performUndo(ctx, userId, { ...args, batch: String(root._id) }, original.gesture === "undo" ? !redo : redo);
  }
  if (!redo && original.undone_by) return { batch: original.undone_by.batch, already_applied: true };
  if (redo && !original.undone_by) return { batch: original._id, already_applied: true };
  const plan = await planUndo(ctx, userId, args.batch, args.with);
  if (plan.preview.refused) throw new Error(plan.preview.refused);
  if (plan.preview.depends.some((e) => !args.with?.includes(e._id))) throw new Error("Include the dependent entries shown in the undo preview");
  if (!plan.steps.length) throw new Error("Nothing can be restored: the records changed after this entry");
  openOrgBatch(ctx, { door: "history", gesture: redo ? "redo" : "undo", undoes: plan.target._id });
  // This has the last word: an undo or redo of the entry that still had pages to
  // run stops where it is, and its pages never come back later.
  for (const id of plan.unfinished) await ctx.db.patch(id, { undoing: undefined });
  // A retire that had not finished, the first time or in a redo, still holds
  // sessions: the undo keeps which roles, and a redo goes on with their release
  // in the entry it belongs to.
  const unreleased: Array<{ role: Id<"org_roles">; fall_back?: boolean }> = [];
  if (!redo) {
    for (const step of plan.steps) {
      const role = step.row.kind === "retire" ? await ctx.db.get(step.row.subject.id) : null;
      if (role?.status !== "retired" || !(await ctx.db.query("conversations").withIndex("by_org_role", (q: any) => q.eq("org_role_id", role._id)).first())) continue;
      unreleased.push({ role: role._id, ...(role.releasing?.fall_back === undefined ? {} : { fall_back: role.releasing.fall_back }) });
      if (role.releasing) await ctx.db.patch(role._id, { releasing: undefined });
    }
  }
  for (const step of plan.steps) {
    await applyStep(ctx, userId, step, plan.target.team_id);
  }
  const released = new Map<string, OrgWrite>();
  for (const role of new Set(plan.homeless.values())) {
    for (const [id, w] of await releaseStranded(ctx, userId, role, [...plan.homeless].filter(([, r]) => r === role).map(([id]) => id))) released.set(id, w);
  }
  const batch = openBatchId(ctx)!;
  for (const id of new Set([...plan.steps.map((s) => s.row.batch), ...plan.pages.map((p) => p.batch)])) await ctx.db.patch(id, { undone_by: { batch, user_id: userId, at: Date.now() } });
  if (redo) {
    await recordReleased(ctx, plan.steps.map((s) => String(s.row.batch)), released);
    for (const step of plan.steps) await standAgain(ctx, step.row);
  }
  const release: Id<"org_roles">[] = [];
  if (redo) {
    for (const u of plan.target.unreleased ?? []) {
      if ((await ctx.db.get(u.role))?.status !== "retired") continue;
      await releaseLater(ctx, u.role, { by: userId, fall_back: u.fall_back, batch: original._id, after: batch });
      release.push(u.role);
    }
  } else if (unreleased.length) await ctx.db.patch(batch, { unreleased });
  if (plan.pages.length || release.length) await undoLater(ctx, batch, { by: userId, rows: plan.pages.map((p) => p._id as Id<"org_changes">), redo, placed: [...plan.placed].map(([row, ids]) => ({ row: row as Id<"org_changes">, ids })), release });
  return { batch, changed: plan.steps.length, left_alone: plan.preview.left_alone.length };
}

/**
 * Where a record came from (initiatives-projects-role-page.md "I1, revised"):
 * the log row that brought it into being, when a proposal did. The
 * initiative page says "Proposed by the review on <date>" from this. Null
 * for a record made at any other door, one the viewer cannot read, or one
 * nothing in the log made.
 */
export async function recordOrigin(ctx: Ctx, userId: Id<"users">, subjectId: string): Promise<{ at: number; batch: string; proposal?: { short_id: string; title?: string }; undone: boolean } | null> {
  const rows: any[] = await ctx.db.query("org_changes").withIndex("by_subject", (q: any) => q.eq("subject.id", subjectId)).take(50);
  const made = rows.find((r) => r.kind === "initiative" || r.kind === "projects" || r.kind === "role");
  if (!made || !(await workspaceGrantsAccess(ctx, userId, made.workspace))) return null;
  const batch = await ctx.db.get(made.batch);
  if (!batch || batch.door !== "proposal") return null;
  const { proposal } = await proposalNamesFor(ctx, userId, batch);
  return { at: made.created_at, batch: String(batch._id), ...(proposal ? { proposal: { short_id: proposal.short_id, ...(proposal.title ? { title: proposal.title } : {}) } } : {}), undone: !!made.undone_by };
}

/**
 * The sessions that held a role's seat before this one, newest first, when
 * `conversationId` is a role's standing session; null otherwise. A fresh seat
 * starts an empty transcript, so its page names where the role's earlier work
 * is. Seats the viewer cannot open are left out.
 */
export async function previousSeatsOf(ctx: Ctx, userId: Id<"users">, conversationId: string) {
  const convId = ctx.db.normalizeId("conversations", conversationId);
  const conv = convId ? await ctx.db.get(convId) : null;
  if (!conv?.standing_role_id || (await checkConversationAccess(ctx, userId, conv)) === "denied") return null;
  const role = await ctx.db.get(conv.standing_role_id);
  if (!role) return null;
  const rows: any[] = await ctx.db.query("org_changes").withIndex("by_subject", (q: any) => q.eq("subject.id", String(role._id))).order("desc").take(500);
  const seats = [];
  for (const s of pastSeatsFromLog(rows, String(conv._id), role.previous_standing_conversation_id ? String(role.previous_standing_conversation_id) : null)) {
    const id = ctx.db.normalizeId("conversations", s.conversation_id);
    const c = id ? await ctx.db.get(id) : null;
    if (!c || (await checkConversationAccess(ctx, userId, c)) === "denied") continue;
    seats.push({ conversation_id: String(c._id), short_id: c.short_id ?? null, started_at: s.seated_at ?? c.started_at ?? c._creationTime, left_at: s.left_at ?? null, message_count: c.message_count ?? null });
  }
  return { role_name: role.name as string, seats };
}

async function caller(ctx: any, token?: string) {
  const id = await getAuthenticatedUserId(ctx, token);
  if (!id) throw new Error("Authentication required");
  return id;
}
const authArgs = { api_token: v.optional(v.string()) };
export const list = query({ args: { ...authArgs, team_id: v.optional(v.id("teams")), role: v.optional(v.string()), since: v.optional(v.number()), before: v.optional(v.number()), limit: v.optional(v.number()) }, handler: async (ctx, args) => listEntries(ctx, await caller(ctx, args.api_token), args) });
export const get = query({ args: { ...authArgs, batch: v.string() }, handler: async (ctx, args) => getEntry(ctx, await caller(ctx, args.api_token), args.batch) });
export const origin = query({ args: { subject: v.string() }, handler: async (ctx, args) => { const id = await getAuthenticatedUserId(ctx); return id ? recordOrigin(ctx, id, args.subject) : null; } });
export const previousSeats = query({ args: { conversation_id: v.string() }, handler: async (ctx, args) => { const id = await getAuthenticatedUserId(ctx); return id ? previousSeatsOf(ctx, id, args.conversation_id) : null; } });
export const previewUndo = query({ args: { ...authArgs, batch: v.string(), with: v.optional(v.array(v.string())) }, handler: async (ctx, args) => {
  const userId = await caller(ctx, args.api_token);
  const { preview } = await planUndo(ctx, userId, args.batch, args.with);
  const left = await asReadBy(ctx, userId, preview.left_alone.map((l) => l.row));
  return { ...preview, will_change: await asReadBy(ctx, userId, preview.will_change), left_alone: preview.left_alone.map((l, i) => ({ ...l, row: { ...l.row, ...left[i] } })) };
} });
const undoArgs = { ...authArgs, batch: v.string(), with: v.optional(v.array(v.string())), from_session: v.optional(v.string()) };
export const undo = mutation({ args: undoArgs, handler: async (ctx, args) => performUndo(ctx, await caller(ctx, args.api_token), args) });
export const redo = mutation({ args: undoArgs, handler: async (ctx, args) => performUndo(ctx, await caller(ctx, args.api_token), args, true) });
export const undoPages = internalMutation({
  args: { batch: v.id("org_change_batches") },
  handler: async (ctx, { batch }): Promise<{ changed: number }> => undoPagesCore(ctx, batch),
});
