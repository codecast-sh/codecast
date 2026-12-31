// Vault access (docs/architecture/vault.md, Access): changing who may use a
// team secret, ending a session give, and the team's groups. A write here is a
// person's, signed in to the app: an api token is what an agent holds. A team
// admin's token may only close what is open (setAccess, setAdminsOnly).
// A widening confirms with a passkey when the secret has Passkey on, when an
// admin changes a secret they do not manage (the override), and for any group
// edit that gives someone use of a restricted secret.

import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { findSecret } from "./secrets";
import { getAuthenticatedUserId } from "./pendingMessages";
import {
  accessForWrite,
  accessInputValidator,
  defaultAccessFor,
  groupPeople,
  stillManaged,
  teamOfWorkspace,
  vaultAccessFor,
} from "./lib/secretAccess";
import { VAULT_PAGE, afterAccessChange, askerKept, closesToAdmins, endMemberApprovals, narrowToAdminsPage, settleLeft, settleLost, settleMemberPage, usersWithManage, usersWithUse, vaultLeave, writeAccess } from "./lib/secretAccessWrites";
import { recordSecretEvent } from "./lib/secretApprovals";
import { closeAsks } from "./lib/secretAccessAsks";
import { approvalHolds } from "./lib/secretAskFirst";
import { consumePresence } from "./lib/presence";
import { recordAuthorityEvent } from "./lib/authorityEvents";
import { displayName } from "./lib/displayNames";
import { personNamer } from "./lib/personNaming";
import { accessChange, accessOf, adminsOnlyAccess, grantKey, isRestricted } from "@codecast/shared/contracts/secretAccess";

type SecretRow = Doc<"secrets">;

const PERSON_ONLY = "Only a person changes who can use a secret: do it in its Access section on the Vault page";
const GROUP_NAME_MAX = 60;

/**
 * Whose manage a change keeps: the manager making it, so a change that leaves
 * them out (restricting a secret they managed through the team) never locks
 * them out, unless it names them on Can use: a manager steps down that way,
 * while someone else still manages it (stillManaged).
 */
function keepsManage(input: { grants: { to: { user?: string }; role: string }[] }, userId: Id<"users">, manages: boolean): Id<"users"> | undefined {
  const stepsDown = input.grants.some((g) => String(g.to.user ?? "") === String(userId) && g.role !== "manage");
  return manages && !stepsDown ? userId : undefined;
}

/**
 * Who may use and manage a team secret. Its managers change it, and a team
 * admin always can (the override, which always takes a passkey). Widening a
 * passkey secret takes one too. A change that would leave nobody able to
 * manage it is refused. The one making it keeps manage when they had it.
 * A team admin's api token (`cast vault restrict`) may do one thing: restrict
 * a secret still open to the team, keeping the admins on Can manage, so it
 * never gives anyone a use they lacked and an admin can always undo it.
 */
export const setAccess = mutation({
  args: { ref: v.string(), access: accessInputValidator, grant: v.optional(v.string()), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const person = await getAuthUserId(ctx);
    const userId = person ?? (args.api_token ? await getAuthenticatedUserId(ctx, args.api_token) : null);
    if (!userId) return { error: PERSON_ONLY };
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    if ("error" in row) return row;
    if (!teamOfWorkspace(row.workspace)) return { error: `${row.name} is personal: it is yours alone` };
    if (!person) {
      if (!judge.isAdminOf(row)) return { error: `${row.name} is restricted from the command line only by the team's admins` };
      if (isRestricted(row.access as any)) return { error: `${row.name} is already restricted. ${PERSON_ONLY}` };
      if (args.access.team !== "none" || !args.access.grants.some((g) => g.to.admins && g.role === "manage")) return { error: `From the command line a secret closes to the team and keeps the admins on Can manage. ${PERSON_ONLY}` };
    }
    const manages = judge.roleOf(row) === "manage";
    if (!manages && !judge.isAdminOf(row)) return { error: `${row.name} is changed by its managers and the team's admins` };
    const now = Date.now();
    const set = await accessForWrite(ctx, row.workspace, args.access, userId, now, keepsManage(args.access, userId, manages));
    if ("error" in set) return set;
    // Grants that already existed keep who made them and when.
    const kept = new Map((row.access?.grants ?? []).map((g) => [grantKey(g.to), g]));
    set.access.grants = set.access.grants.map((g) => {
      const had = kept.get(grantKey(g.to));
      return had && had.role === g.role ? had : g;
    });
    const change = accessChange(accessOf(row as any), set.access as any);
    if (!change.widens && !change.narrows) return { id: String(row._id), short_id: row.short_id, name: row.name, changed: false };
    if (!(await stillManaged(ctx, set.access as any))) return { error: `That leaves nobody who can manage ${row.name}: keep at least one person or group on Can manage` };
    if (!manages || (change.widens && row.touch_id)) {
      const refusal = await consumePresence(ctx, userId, "access", String(row._id), args.grant);
      if (refusal) return { error: refusal };
    }
    const done = await writeAccess(ctx, row, set.access, userId);
    return { id: String(row._id), short_id: row.short_id, name: row.name, changed: true, lost: done?.lost.length ?? 0, holders: done?.holders ?? 0 };
  },
});

/**
 * What an access change would do, before it is made, for the confirm: who
 * gains and who loses use, how many of those losing it hold the current value
 * (their agents read it, their browser signed in, their daemon loaded it, or
 * they revealed it), the sessions that read it in the last 30 days and would
 * stop, whether a passkey is needed, and a refusal when it would leave nobody
 * to manage it. Nothing is written.
 */
export const accessPreview = query({
  args: { ref: v.string(), access: accessInputValidator },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    if ("error" in row || !teamOfWorkspace(row.workspace)) return null;
    const manages = judge.roleOf(row) === "manage";
    if (!manages && !judge.isAdminOf(row)) return null;
    const set = await accessForWrite(ctx, row.workspace, args.access, userId, Date.now(), keepsManage(args.access, userId, manages));
    if ("error" in set) return { error: set.error };
    const change = accessChange(accessOf(row as any), set.access as any);
    const before = await usersWithUse(ctx, row);
    const after = await usersWithUse(ctx, { workspace: row.workspace, access: set.access });
    const gains = [...after].filter((u) => !before.has(u));
    const loses = [...before].filter((u) => !after.has(u));
    const namer = personNamer(ctx, userId);
    const nameAll = async (ids: string[]) => Promise.all(ids.map(async (id) => namer.name(await ctx.db.get(id as Id<"users">))));
    // Who losing use holds the current value, and which of their sessions read it lately.
    const since = row.value_updated_at ?? row.updated_at;
    let holders = 0;
    const sessions = new Set<string>();
    const recent = Date.now() - 30 * 24 * 3_600_000;
    for (const u of loses) {
      const evs = await ctx.db.query("secret_events").withIndex("by_secret_actor_kind_at", (q: any) => q.eq("secret_id", row._id).eq("actor_user_id", u as Id<"users">)).collect();
      if (evs.some((e) => e.at >= since && ["read", "signed_in", "redaction_sync", "revealed"].includes(e.kind))) holders++;
      for (const e of evs) if (e.conversation_id && e.at >= recent && (e.kind === "read" || e.kind === "signed_in")) sessions.add(String(e.conversation_id));
    }
    return {
      widens: change.widens,
      narrows: change.narrows,
      gains: await nameAll(gains),
      loses: await nameAll(loses),
      holders: row.status === "ready" ? holders : 0,
      sessions: sessions.size,
      passkey: !manages || (change.widens && !!row.touch_id),
      error: (await stillManaged(ctx, set.access as any)) ? undefined : `That leaves nobody who can manage ${row.name}: keep at least one person or group on Can manage`,
    };
  },
});

/** The live session gives on a secret: which session, whose, who gave it, until when. Read by its users and its admins. */
export const gives = query({
  args: { ref: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    if ("error" in row) return [];
    if (judge.roleOf(row) === "none" && !judge.isAdminOf(row)) return [];
    const now = Date.now();
    const namer = personNamer(ctx, userId);
    const out = [];
    for (const a of await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id)).collect()) {
      if (a.via !== "give") continue;
      const conversation: any = await ctx.db.get(a.conversation_id);
      if (!approvalHolds(a, conversation, now)) continue;
      out.push({
        conversation_id: String(a.conversation_id),
        session_short_id: conversation.short_id as string | undefined,
        person: await namer.name(await ctx.db.get(conversation.user_id as Id<"users">)),
        given_by: a.approved_by ? await namer.name(await ctx.db.get(a.approved_by)) : undefined,
        at: a.at,
      });
    }
    return out;
  },
});

/**
 * Decline an open ask for access, from the secret's Access section or its
 * Asked for card: any manager, or a team admin. The asker's sessions hear no,
 * and their asks for it are held for a day.
 */
export const declineAsk = mutation({
  args: { ref: v.string(), user_id: v.id("users") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: PERSON_ONLY };
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    if ("error" in row) return row;
    if (judge.roleOf(row) !== "manage" && !judge.isAdminOf(row)) return { error: `${row.name}'s asks are answered by its managers` };
    return { declined: await closeAsks(ctx, row, new Set([String(args.user_id)]), userId, "declined") };
  },
});

/** End a session give before it runs out. */
export const endGive = mutation({
  args: { ref: v.string(), conversation_id: v.id("conversations") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return { error: PERSON_ONLY };
    const judge = await vaultAccessFor(ctx, userId);
    const row = await findSecret(ctx, userId, args.ref, "see", { judge });
    if ("error" in row) return row;
    if (judge.roleOf(row) !== "manage" && !judge.isAdminOf(row)) return { error: `${row.name}'s gives are ended by its managers` };
    const a = await ctx.db.query("secret_approvals").withIndex("by_secret_conversation", (q: any) => q.eq("secret_id", row._id).eq("conversation_id", args.conversation_id)).first();
    if (!a || a.via !== "give") return { ended: false };
    await ctx.db.delete(a._id);
    await recordSecretEvent(ctx, row, "give_ended", { actor: userId, conversation_id: args.conversation_id });
    return { ended: true };
  },
});

// ── Groups ───────────────────────────────────────────────────────────────────

async function requireMember(ctx: any, userId: Id<"users">, teamId: Id<"teams">): Promise<Doc<"team_memberships"> | null> {
  return await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId)).first();
}

/** The team's secrets whose access names the group. */
async function secretsReached(ctx: any, group: Doc<"team_groups">): Promise<SecretRow[]> {
  const rows: SecretRow[] = await ctx.db.query("secrets").withIndex("by_workspace", (q: any) => q.eq("workspace", `team:${String(group.team_id)}`)).collect();
  return rows.filter((r) => !r.managed_by && (r.access?.grants ?? []).some((g) => String(g.to.group ?? "") === String(group._id)));
}

/** Every group in a team with its people and the secrets it reaches. Every member reads it. */
export const listGroups = query({
  args: { team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId || !(await requireMember(ctx, userId, args.team_id))) return [];
    const groups: Doc<"team_groups">[] = await ctx.db.query("team_groups").withIndex("by_team", (q: any) => q.eq("team_id", args.team_id)).collect();
    const namer = personNamer(ctx, userId);
    return await Promise.all(groups.sort((a, b) => a.name.localeCompare(b.name)).map(async (g) => ({
      _id: String(g._id),
      // Filed like every Vault row: by the team's workspace key (web store, useWorkspacesCollection).
      workspace: `team:${String(g.team_id)}`,
      name: g.name,
      people: await Promise.all((await groupPeople(ctx, g._id)).map(async (id) => ({ _id: String(id), name: await namer.name(await ctx.db.get(id)) }))),
      secrets: (await secretsReached(ctx, g)).map((s) => ({ _id: String(s._id), short_id: s.short_id, name: s.name })),
    })));
  },
});

/** The admin calling, signed in to the app or, where the caller passes one, through their api token. */
async function requireAdmin(ctx: any, teamId: Id<"teams">, apiToken?: string): Promise<Id<"users"> | { error: string }> {
  const userId = apiToken ? await getAuthenticatedUserId(ctx, apiToken) : await getAuthUserId(ctx);
  if (!userId) return { error: "Only a person signed in to the app edits groups" };
  const m = await requireMember(ctx, userId, teamId);
  if (m?.role !== "admin") return { error: "Only the team's admins edit groups" };
  return userId;
}

function groupNameProblem(name: string): string | null {
  if (!name) return "Name the group";
  if (name.length > GROUP_NAME_MAX) return `A group's name holds at most ${GROUP_NAME_MAX} characters`;
  return null;
}

export const createGroup = mutation({
  args: { team_id: v.id("teams"), name: v.string() },
  handler: async (ctx, args) => {
    const admin = await requireAdmin(ctx, args.team_id);
    if (typeof admin !== "string") return admin;
    const name = args.name.trim();
    const problem = groupNameProblem(name);
    if (problem) return { error: problem };
    if (await ctx.db.query("team_groups").withIndex("by_team_name", (q: any) => q.eq("team_id", args.team_id).eq("name", name)).first()) return { error: `${name} already exists` };
    const id = await ctx.db.insert("team_groups", { team_id: args.team_id, name, created_by: admin as Id<"users">, created_at: Date.now() });
    await recordAuthorityEvent(ctx, { kind: "vault_group_created", actor_user_id: admin as Id<"users">, team_id: args.team_id, detail: { after: { group: name } } } as any);
    return { id: String(id), name };
  },
});

export const renameGroup = mutation({
  args: { group_id: v.id("team_groups"), name: v.string() },
  handler: async (ctx, args) => {
    const group = await ctx.db.get(args.group_id);
    if (!group) return { error: "That group was deleted" };
    const admin = await requireAdmin(ctx, group.team_id);
    if (typeof admin !== "string") return admin;
    const name = args.name.trim();
    const problem = groupNameProblem(name);
    if (problem) return { error: problem };
    const twin = await ctx.db.query("team_groups").withIndex("by_team_name", (q: any) => q.eq("team_id", group.team_id).eq("name", name)).first();
    if (twin && twin._id !== group._id) return { error: `${name} already exists` };
    await ctx.db.patch(group._id, { name });
    await recordAuthorityEvent(ctx, { kind: "vault_group_renamed", actor_user_id: admin as Id<"users">, team_id: group.team_id, detail: { before: { group: group.name }, after: { group: name } } } as any);
    return { id: String(group._id), name };
  },
});

/**
 * Add a person to a group, or take them out. Adding gives them use of every
 * secret the group reaches, so it takes a passkey when any of those is
 * restricted. Taking out is refused when it would leave a secret with nobody
 * to manage it.
 */
export const setGroupMember = mutation({
  args: { group_id: v.id("team_groups"), user_id: v.id("users"), member: v.boolean(), grant: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const group = await ctx.db.get(args.group_id);
    if (!group) return { error: "That group was deleted" };
    const admin = await requireAdmin(ctx, group.team_id);
    if (typeof admin !== "string") return admin;
    const actor = admin as Id<"users">;
    const had = await ctx.db.query("team_group_members").withIndex("by_group_user", (q: any) => q.eq("group_id", group._id).eq("user_id", args.user_id)).first();
    if (!!had === args.member) return { changed: false };
    if (args.member && !(await requireMember(ctx, args.user_id, group.team_id))) return { error: "Add only people in this team" };
    const reached = await secretsReached(ctx, group);
    if (args.member && reached.some((r) => isRestricted(r.access as any))) {
      const refusal = await consumePresence(ctx, actor, "access", String(group._id), args.grant);
      if (refusal) return { error: refusal };
    }
    const befores = await Promise.all(reached.map(async (r) => ({ id: r._id, use: await usersWithUse(ctx, r), manage: await usersWithManage(ctx, r) })));
    if (args.member) {
      await ctx.db.insert("team_group_members", { group_id: group._id, team_id: group.team_id, user_id: args.user_id, added_by: actor, added_at: Date.now() });
    } else {
      await ctx.db.delete(had!._id);
      const orphaned = [];
      for (const r of reached) if (!(await stillManaged(ctx, accessOf(r as any)))) orphaned.push(r.name);
      if (orphaned.length) throw new Error(`That leaves nobody who can manage ${orphaned.join(", ")}: give someone Can manage there first`);
    }
    const who = displayName(await ctx.db.get(args.user_id));
    for (const b of befores) {
      const done = await afterAccessChange(ctx, b.id, b.use, b.manage, actor, `${group.name}: ${who} ${args.member ? "added" : "removed"}`);
      const row = done?.gained.length ? await ctx.db.get(b.id) : null;
      if (row) await closeAsks(ctx, row, new Set(done!.gained), actor, "given");
    }
    await recordAuthorityEvent(ctx, { kind: args.member ? "vault_group_member_added" : "vault_group_member_removed", actor_user_id: actor, team_id: group.team_id, target_user_id: args.user_id, detail: { after: { group: group.name } } } as any);
    return { changed: true, secrets: reached.length };
  },
});

/** Delete a group: every secret it reached loses that grant. Refused when one would be left with nobody to manage it. */
export const deleteGroup = mutation({
  args: { group_id: v.id("team_groups") },
  handler: async (ctx, args) => {
    const group = await ctx.db.get(args.group_id);
    if (!group) return { deleted: false };
    const admin = await requireAdmin(ctx, group.team_id);
    if (typeof admin !== "string") return admin;
    const actor = admin as Id<"users">;
    const reached = await secretsReached(ctx, group);
    const without = (r: SecretRow) => ({ ...accessOf(r as any), grants: accessOf(r as any).grants.filter((g) => String(g.to.group ?? "") !== String(group._id)) });
    const orphaned = [];
    for (const r of reached) if (!(await stillManaged(ctx, without(r) as any))) orphaned.push(r.name);
    if (orphaned.length) return { error: `Deleting ${group.name} leaves nobody who can manage ${orphaned.join(", ")}: give someone Can manage there first` };
    for (const r of reached) await writeAccess(ctx, r, without(r) as any, actor);
    for (const m of await ctx.db.query("team_group_members").withIndex("by_group", (q: any) => q.eq("group_id", group._id)).collect()) await ctx.db.delete(m._id);
    await ctx.db.delete(group._id);
    await recordAuthorityEvent(ctx, { kind: "vault_group_deleted", actor_user_id: actor, team_id: group.team_id, detail: { before: { group: group.name } } } as any);
    return { deleted: true, secrets: reached.length };
  },
});

// ── Admins only ──────────────────────────────────────────────────────────────

type Closing = Doc<"vault_closings">;

const closingOf = (ctx: any, teamId: Id<"teams">): Promise<Closing | null> =>
  ctx.db.query("vault_closings").withIndex("by_team", (q: any) => q.eq("team_id", teamId)).first();

/**
 * What turning on admins only would do, for its confirm: the secrets it
 * narrows, and who loses use. Once pressed, how far that got (`closing`): the
 * secrets still open, 0 when only following it through is left, and whether it
 * stopped, which an admin resumes. While it is on with nothing under way,
 * `shared` names what the whole team can still use. An admin's.
 */
export const adminsOnlyPreview = query({
  args: { team_id: v.id("teams"), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const admin = await requireAdmin(ctx, args.team_id, args.api_token);
    if (typeof admin !== "string") return null;
    const workspace = `team:${String(args.team_id)}`;
    const rows = (await ctx.db.query("secrets").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).collect()).filter((r) => !r.managed_by);
    const open = rows.filter(closesToAdmins);
    // Everyone can use: restricted, so it stays as it is, readable by the whole team.
    const everyone = rows.filter((r) => r.access?.team === "use").length;
    const keeps = await usersWithUse(ctx, { workspace, access: adminsOnlyAccess() as any });
    const namer = personNamer(ctx, admin as Id<"users">);
    const members = await usersWithUse(ctx, { workspace });
    // An open request keeps the person who asked, so it closes to them besides the admins.
    const askerOf = (r: (typeof rows)[number]) => String(askerKept(r) ?? "");
    const asked = open.filter((r) => members.has(askerOf(r)) && !keeps.has(askerOf(r))).length;
    const loses = [];
    for (const id of members) {
      // Losing use takes a secret that closes and does not keep them as its asker.
      const user = keeps.has(id) || open.every((r) => askerOf(r) === id) ? null : await ctx.db.get(id as Id<"users">);
      if (user && !user.is_bot) loses.push(await namer.name(user));
    }
    const row = await closingOf(ctx, args.team_id);
    const job = row?.job ? await ctx.db.system.get(row.job) : null;
    const closing = row ? { left: row.cursor === undefined ? 0 : open.length, stopped: job?.state.kind !== "pending" && job?.state.kind !== "inProgress" } : null;
    const on = !!(await ctx.db.get(args.team_id))?.vault_admins_only;
    const shared = on && !closing ? rows.filter((r) => closesToAdmins(r) || r.access?.team === "use").map((r) => ({ short_id: r.short_id, name: r.name })) : [];
    return { on, closing, shared, open: open.length, asked, restricted: rows.length - open.length - everyone, everyone, loses, stored: open.some((r) => r.status === "ready") };
  },
});

/**
 * A team's Vault opens to its admins only (teams.vault_admins_only): every
 * secret open to the whole team narrows to the admins, in pages, and one added
 * later that names nobody lands the same way (defaultAccessFor). Off closes
 * nothing further and opens nothing: opening a secret again is a widening,
 * made on the secret itself. The same answer again resumes a closing that
 * stopped, and with none under way changes nothing, so a secret opened since
 * stays open. An admin's api token (`cast vault admins-only`) turns it on, never
 * off.
 */
export const setAdminsOnly = mutation({
  args: { team_id: v.id("teams"), on: v.boolean(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (!args.on && !(await getAuthUserId(ctx))) return { error: "Only a person turns Admins only off: an admin does it in Settings > Vault access" };
    const admin = await requireAdmin(ctx, args.team_id, args.api_token);
    if (typeof admin !== "string") return { error: "Only the team's admins change who the Vault opens to" };
    const actor = admin as Id<"users">;
    const was = !!(await ctx.db.get(args.team_id))?.vault_admins_only;
    if (was !== args.on) {
      await ctx.db.patch(args.team_id, { vault_admins_only: args.on });
      await recordAuthorityEvent(ctx, { kind: "vault_admins_only_changed", actor_user_id: actor, team_id: args.team_id, detail: { before: { on: was }, after: { on: args.on } } } as any);
    }
    const starts = args.on && !was;
    const row = await closingOf(ctx, args.team_id);
    if (row) {
      // Off leaves what closed to follow through; on after off goes over every page again.
      const cursor = !args.on ? undefined : starts ? null : row.cursor;
      await nextStep(ctx, row._id, row.run + 1, { actor, cursor });
    } else if (starts) {
      const id = await ctx.db.insert("vault_closings", { team_id: args.team_id, actor, run: 0, cursor: null, ids: [], lost: [], at: { secret: 0, person: 0 } });
      await nextStep(ctx, id, 0, {});
    }
    return { on: args.on };
  },
});

/** Records where a closing stands and schedules its next step, in one transaction: a step that fails leaves the row as it was, its job failed. */
async function nextStep(ctx: any, id: Id<"vault_closings">, run: number, patch: Partial<Closing>): Promise<void> {
  const job = await ctx.scheduler.runAfter(0, internal.vaultAccess.closeVault, { id, run });
  await ctx.db.patch(id, { ...patch, run, job });
}

/** One step of a team's Vault closing: every page closes first, then what follows for the people who lost use, as far as one transaction goes. */
export const closeVault = internalMutation({
  args: { id: v.id("vault_closings"), run: v.number() },
  handler: async (ctx, args) => {
    const row: Closing | null = await ctx.db.get(args.id);
    if (!row || row.run !== args.run) return;
    const access = row.cursor === undefined ? null : await defaultAccessFor(ctx, row.team_id);
    if (access) {
      const page = await narrowToAdminsPage(ctx, row.team_id, access, row.actor, row.cursor!);
      await nextStep(ctx, row._id, row.run, {
        cursor: page.done ? undefined : page.cursor,
        ...(page.lost.length ? { ids: [...row.ids, ...page.ids], lost: [...new Set([...row.lost, ...page.lost])] } : {}),
      });
      return;
    }
    const upTo = Math.min(row.at.secret + VAULT_PAGE, row.ids.length);
    const at = (await settleLost(ctx, { ids: row.ids.slice(0, upTo), lost: row.lost }, row.at)) ?? { secret: upTo, person: 0 };
    if (at.secret < row.ids.length) await nextStep(ctx, row._id, row.run, { cursor: undefined, at });
    else await ctx.db.delete(row._id);
  },
});

/** A person became an admin, or stopped being one (teams.setMemberRole): what follows on the secrets the admins reach. */
export const settleMember = internalMutation({
  args: { user_id: v.id("users"), team_id: v.id("teams"), was_admin: v.boolean(), actor: v.id("users"), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args) => {
    if (!(await ctx.db.get(args.team_id))) return;
    const who = displayName(await ctx.db.get(args.user_id));
    const detail = `${who}: ${args.was_admin ? "no longer an admin" : "now an admin"}`;
    const page = await settleMemberPage(ctx, { userId: args.user_id, teamId: args.team_id, wasAdmin: args.was_admin, actor: args.actor, detail }, args.cursor);
    if (!page.done) await ctx.scheduler.runAfter(0, internal.vaultAccess.settleMember, { ...args, cursor: page.cursor });
    if (page.ids.length) await ctx.scheduler.runAfter(0, internal.vaultAccess.settleMemberApprovals, { ids: page.ids, user_id: args.user_id });
  },
});

/** Ends a person's approvals on the secrets they lost (with `left_at`, a Give for their sessions too), a page of one secret at a time. */
export const settleMemberApprovals = internalMutation({
  args: { ids: v.array(v.id("secrets")), user_id: v.id("users"), left_at: v.optional(v.number()), after: v.optional(v.id("conversations")) },
  handler: async (ctx, args) => {
    const [id, ...rest] = args.ids;
    if (!id) return;
    const after = await endMemberApprovals(ctx, id, args.user_id, args.left_at, args.after);
    const ids = after ? args.ids : rest;
    if (ids.length) await ctx.scheduler.runAfter(0, internal.vaultAccess.settleMemberApprovals, { ids, user_id: args.user_id, left_at: args.left_at, after: after ?? undefined });
  },
});

/** A membership ending (lib/teamMembershipEnd.ts): the person's own grants go now, the rest a few secrets at a time. Run in the caller's transaction through ctx.runMutation, so teams.ts loads none of this. */
export const leaveVault = internalMutation({
  args: { user_id: v.id("users"), team_id: v.id("teams"), actor: v.id("users") },
  handler: async (ctx, args) => {
    const secrets = await vaultLeave(ctx, args.user_id, args.team_id);
    if (secrets.length) await ctx.scheduler.runAfter(0, internal.vaultAccess.settleLeave, { ...args, left_at: Date.now(), secrets });
  },
});

/** One step of what follows on the secrets of a team someone left. */
export const settleLeave = internalMutation({
  args: {
    user_id: v.id("users"), team_id: v.id("teams"), actor: v.id("users"), left_at: v.number(),
    secrets: v.array(v.object({ id: v.id("secrets"), was: v.union(v.literal("manage"), v.literal("use"), v.literal("none")) })),
  },
  handler: async (ctx, args) => {
    if (!(await ctx.db.get(args.team_id))) return;
    const done = await settleLeft(ctx, args.secrets, args.user_id, args.actor, `${displayName(await ctx.db.get(args.user_id))}: left the team`);
    const rest = args.secrets.slice(done);
    if (rest.length) await ctx.scheduler.runAfter(0, internal.vaultAccess.settleLeave, { ...args, secrets: rest });
    await ctx.scheduler.runAfter(0, internal.vaultAccess.settleMemberApprovals, { ids: args.secrets.slice(0, done).map((s) => s.id), user_id: args.user_id, left_at: args.left_at });
  },
});
