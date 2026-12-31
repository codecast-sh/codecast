// Vault access (docs/architecture/vault.md, Access): the one judge of what a
// person may do with a secret. A personal secret is its owner's; a team
// secret's role comes from its `access` (shared/contracts/secretAccess.ts),
// the person's own grant and the groups they are in, and is "none" outside
// the team. The team is read off the row's `workspace` (access), never its
// team_id (routing).
//
// A caller judging many rows reads their memberships and groups once
// (vaultAccessFor); everything else in the Vault goes through the judge.

import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import { displayName } from "./displayNames";
import { namerFor } from "./personNaming";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import {
  accessOf,
  ADMINS_NAME,
  adminsOnlyAccess,
  atLeast,
  grantTo,
  hasManager,
  isRestricted,
  MAX_GRANTS,
  normalizeAccess,
  roleIn,
  ROLE_LABEL,
  type AccessInput,
  type AccessSummary,
  type SecretAccess,
  type VaultRole,
} from "@codecast/shared/contracts/secretAccess";

type Ctx = { db: any };
type SecretRow = Doc<"secrets">;

export const teamOfWorkspace = (workspace: string): string | null => (workspace.startsWith("team:") ? workspace.slice(5) : null);

export type VaultJudge = {
  userId: Id<"users">;
  /** The caller's role on a row: manage, use or none. */
  roleOf: (row: Pick<SecretRow, "workspace" | "access">) => VaultRole;
  /** Whether the caller is an admin of the team that holds the row. */
  isAdminOf: (row: Pick<SecretRow, "workspace">) => boolean;
  /** The groups the caller is in, in the row's team. */
  groupsOf: (row: Pick<SecretRow, "workspace">) => ReadonlySet<string>;
};

/** Read once per caller: their teams with their role, and their groups in each. */
export async function vaultAccessFor(ctx: Ctx, userId: Id<"users">): Promise<VaultJudge> {
  const memberships: Doc<"team_memberships">[] = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  const teams = new Map<string, { admin: boolean; groups: Set<string> }>();
  for (const m of memberships) {
    const rows: Doc<"team_group_members">[] = await ctx.db
      .query("team_group_members")
      .withIndex("by_team_user", (q: any) => q.eq("team_id", m.team_id).eq("user_id", userId))
      .collect();
    teams.set(String(m.team_id), { admin: m.role === "admin", groups: new Set(rows.map((r) => String(r.group_id))) });
  }
  const personal = `user:${String(userId)}`;
  const teamOf = (row: Pick<SecretRow, "workspace">) => {
    const id = teamOfWorkspace(row.workspace);
    return id ? teams.get(id) : undefined;
  };
  return {
    userId,
    roleOf: (row) => {
      if (row.workspace === personal) return "manage";
      const team = teamOf(row);
      return team ? roleIn(row.access as SecretAccess | undefined, String(userId), team.groups, team.admin) : "none";
    },
    isAdminOf: (row) => !!teamOf(row)?.admin,
    groupsOf: (row) => teamOf(row)?.groups ?? new Set(),
  };
}

/** Whether a session give made at `at` still stands for its person: it ends with the membership it was made under, so leaving stops it at once and rejoining does not revive it. */
export async function giveStands(ctx: Ctx, row: Pick<SecretRow, "workspace">, userId: Id<"users">, at: number): Promise<boolean> {
  const id = ctx.db.normalizeId("teams", teamOfWorkspace(row.workspace) ?? "");
  const seat: Doc<"team_memberships"> | null = id ? await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", id)).first() : null;
  return !!seat && (seat.joined_at ?? 0) <= at;
}

/** One person's role on one row. */
export const roleFor = async (ctx: Ctx, userId: Id<"users">, row: Pick<SecretRow, "workspace" | "access">): Promise<VaultRole> =>
  (await vaultAccessFor(ctx, userId)).roleOf(row);

/** A group's people (user ids). */
export async function groupPeople(ctx: Ctx, groupId: Id<"team_groups">): Promise<Id<"users">[]> {
  const rows: Doc<"team_group_members">[] = await ctx.db.query("team_group_members").withIndex("by_group", (q: any) => q.eq("group_id", groupId)).collect();
  return rows.map((r) => r.user_id);
}

/** Everyone in the team, with their role in it. */
async function teamRoster(ctx: Ctx, teamId: string): Promise<Doc<"team_memberships">[]> {
  const id = ctx.db.normalizeId("teams", teamId);
  return id ? await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", id)).collect() : [];
}

/**
 * Every member of the row's team with at least `need`: the people a fill
 * tells, the managers an ask goes to, the people a change takes use from.
 * A personal row's only such person is its owner.
 */
export async function peopleWith(ctx: Ctx, row: Pick<SecretRow, "workspace" | "access">, need: VaultRole): Promise<Id<"users">[]> {
  if (row.workspace.startsWith("user:")) return [row.workspace.slice(5) as Id<"users">];
  const teamId = teamOfWorkspace(row.workspace);
  if (!teamId) return [];
  const roster = await teamRoster(ctx, teamId);
  const members = roster.map((r) => r.user_id);
  const access = accessOf(row as { access?: SecretAccess });
  if (atLeast(access.team, need)) return members;
  const out = new Set<string>();
  const memberSet = new Set(members.map(String));
  for (const g of access.grants) {
    if (!atLeast(g.role, need)) continue;
    if (g.to.admins) {
      for (const r of roster) if (r.role === "admin") out.add(String(r.user_id));
    } else if (g.to.user) {
      if (memberSet.has(String(g.to.user))) out.add(String(g.to.user));
    } else if (g.to.group) {
      for (const u of await groupPeople(ctx, g.to.group as Id<"team_groups">)) if (memberSet.has(String(u))) out.add(String(u));
    }
  }
  return [...out] as Id<"users">[];
}

/** The team's admins: the managers of last resort. */
export async function teamAdmins(ctx: Ctx, workspace: string): Promise<Id<"users">[]> {
  const teamId = teamOfWorkspace(workspace);
  if (!teamId) return [];
  return (await teamRoster(ctx, teamId)).filter((r) => r.role === "admin").map((r) => r.user_id);
}

/** Whether the access leaves someone able to manage the row: a manage grant to an empty group manages nothing. */
export async function stillManaged(ctx: Ctx, access: SecretAccess): Promise<boolean> {
  const sizes = new Map<string, number>();
  for (const g of access.grants) if (g.to.group) sizes.set(String(g.to.group), (await groupPeople(ctx, g.to.group as Id<"team_groups">)).length);
  return hasManager(access, (id) => sizes.get(id) ?? 0);
}

/**
 * What a person without use sees of who has access, so they know whom to ask:
 * the team's role, each grant with its group's name and people count or the
 * person's name. Built field by field; ids go out as strings.
 */
export async function accessSummary(ctx: Ctx, row: Pick<SecretRow, "access">, nameOf: (id: Id<"users">) => Promise<string>) {
  const access = accessOf(row as { access?: SecretAccess });
  const grants = [];
  for (const g of access.grants) {
    if (g.to.admins) {
      grants.push({ to: { admins: true as const }, role: g.role, name: ADMINS_NAME });
    } else if (g.to.group) {
      const group: Doc<"team_groups"> | null = await ctx.db.get(g.to.group as Id<"team_groups">);
      if (!group) continue;
      grants.push({ to: { group: String(g.to.group) }, role: g.role, name: group.name, people: (await groupPeople(ctx, group._id)).length });
    } else if (g.to.user) {
      grants.push({ to: { user: String(g.to.user) }, role: g.role, name: await nameOf(g.to.user as Id<"users">) });
    }
  }
  return { team: access.team, grants };
}

export { isRestricted };

// ── Writing access ───────────────────────────────────────────────────────────


/** Access as a client sends it: the team's role and grants by group or user id, or to the admins. */
export const accessInputValidator = v.object({
  team: v.union(v.literal("manage"), v.literal("use"), v.literal("none")),
  grants: v.array(v.object({
    to: v.object({ group: v.optional(v.string()), user: v.optional(v.string()), admins: v.optional(v.literal(true)) }),
    role: v.union(v.literal("use"), v.literal("manage")),
  })),
});
export type { AccessInput };

type StoredAccess = NonNullable<SecretRow["access"]>;

/**
 * Access a write stores, checked against the team the secret lives in: each
 * group is the team's, each person a member. `keep` (the author at a create,
 * the person changing it) always ends with manage, so a write never locks out
 * the one making it. Personal secrets take no access.
 */
export async function accessForWrite(
  ctx: Ctx,
  workspace: string,
  input: AccessInput,
  by: Id<"users">,
  now: number,
  keep?: Id<"users">,
  keepUse?: Id<"users">,
): Promise<{ access: StoredAccess } | { error: string }> {
  const teamId = teamOfWorkspace(workspace);
  if (!teamId) return { error: "A personal secret is yours alone: access applies to a team's secrets" };
  const roster = await teamRoster(ctx, teamId);
  const members = new Set(roster.map((r) => String(r.user_id)));
  const isAdmin = (id: Id<"users">) => roster.some((r) => r.role === "admin" && String(r.user_id) === String(id));
  const grants: StoredAccess["grants"] = [];
  for (const g of input.grants) {
    if ([g.to.group, g.to.user, g.to.admins].filter(Boolean).length !== 1) return { error: "Each grant names one group, one person or the admins" };
    if (g.to.admins) {
      grants.push({ to: { admins: true }, role: g.role, by, at: now });
    } else if (g.to.group) {
      const id = ctx.db.normalizeId("team_groups", g.to.group);
      const group: Doc<"team_groups"> | null = id ? await ctx.db.get(id) : null;
      if (!group || String(group.team_id) !== teamId) return { error: "That group is not in this secret's team: pick one from its Access list" };
      grants.push({ to: { group: group._id }, role: g.role, by, at: now });
    } else {
      const id = ctx.db.normalizeId("users", g.to.user!);
      if (!id || !members.has(String(id))) return { error: "Grant access only to people in this secret's team" };
      grants.push({ to: { user: id }, role: g.role, by, at: now });
    }
  }
  if (grants.length > MAX_GRANTS) return { error: `A secret holds at most ${MAX_GRANTS} grants: grant a group instead` };
  let access = normalizeAccess({ team: input.team, grants: grants as any }) as unknown as StoredAccess;
  if (keep && !atLeast(roleIn(access as any, String(keep), await groupIdsOf(ctx, teamId, keep), isAdmin(keep)), "manage")) {
    access = normalizeAccess({ team: access.team, grants: [...access.grants, { to: { user: keep }, role: "manage", by, at: now }] as any }) as unknown as StoredAccess;
  }
  // A fill never locks out the person who asked for it, while they are still in the team.
  if (keepUse && members.has(String(keepUse)) && !atLeast(roleIn(access as any, String(keepUse), await groupIdsOf(ctx, teamId, keepUse), isAdmin(keepUse)), "use")) {
    access = normalizeAccess({ team: access.team, grants: [...access.grants, { to: { user: keepUse }, role: "use", by, at: now }] as any }) as unknown as StoredAccess;
  }
  return { access };
}

/**
 * What a team secret that names nobody lands with: only the admins in a team
 * whose Vault is admins only, else nothing (open to the team).
 */
export async function defaultAccessFor(ctx: Ctx, teamId: Id<"teams"> | undefined): Promise<AccessInput | null> {
  return teamId && (await ctx.db.get(teamId))?.vault_admins_only ? adminsOnlyAccess() : null;
}

async function groupIdsOf(ctx: Ctx, teamId: string, userId: Id<"users">): Promise<Set<string>> {
  const id = ctx.db.normalizeId("teams", teamId);
  if (!id) return new Set();
  const rows: Doc<"team_group_members">[] = await ctx.db.query("team_group_members").withIndex("by_team_user", (q: any) => q.eq("team_id", id).eq("user_id", userId)).collect();
  return new Set(rows.map((r) => String(r.group_id)));
}

/** `viewer`: who reads the sentence, or null for one that is stored or has no reader (no address then). */
const nameOf = async (ctx: Ctx, id: Id<"users">, viewer: Id<"users"> | null) => viewer ? namerFor(ctx, viewer).name(await ctx.db.get(id)) : displayName(await ctx.db.get(id));

/** "Payments, Ana and Raj": who a restricted secret is open to, short. */
async function whoHas(ctx: Ctx, row: Pick<SecretRow, "access">, viewer: Id<"users"> | null): Promise<string> {
  const s = await accessSummary(ctx, row, (id) => nameOf(ctx, id, viewer));
  const names = s.grants.map((g) => g.name);
  if (s.team !== "none") names.unshift(`everyone in the team (${ROLE_LABEL[s.team].toLowerCase()})`);
  return listNames(names) || "nobody yet";
}

const listNames = (names: string[]) =>
  names.length <= 3 ? names.join(names.length === 2 ? " and " : ", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;

/** "Ana and Raj": who manages it, for the line that says whom to ask. */
export async function managerNames(ctx: Ctx, row: Pick<SecretRow, "workspace" | "access">, viewer: Id<"users"> | null): Promise<string> {
  const ids = await peopleWith(ctx, row, "manage");
  const names = await Promise.all((ids.length ? ids : await teamAdmins(ctx, row.workspace)).map((id) => nameOf(ctx, id, viewer)));
  return listNames(names) || "the team's admins";
}

/**
 * The sentence a caller below `need` gets: what the secret is open to, who
 * manages it, and the one command that asks (never a way around it).
 */
export async function accessRefusal(ctx: Ctx, row: Pick<SecretRow, "name" | "workspace" | "access">, role: VaultRole, need: VaultRole, viewer: Id<"users"> | null): Promise<string> {
  if (role === "none") {
    return `${row.name} is restricted to ${await whoHas(ctx, row, viewer)} (managed by ${await managerNames(ctx, row, viewer)}): if your task needs it, ask with cast vault request ${row.name} --why "<what for>"`;
  }
  return `${row.name} is managed by ${await managerNames(ctx, row, viewer)}: ask one of them to change it on the Vault page`;
}

/**
 * Once a restricted secret exists, only a person signed in changes its value,
 * name, env, sites or access, or deletes it: a token is what an agent holds,
 * and a teammate's message to that agent must not be able to swap, retarget,
 * delete or lock someone's crown jewel. Ask first holds a secret the same way.
 */
export const heldForPerson = (row: Pick<SecretRow, "name" | "ask_first" | "access">, person: boolean, change: string): string | null => {
  if (person) return null;
  if (row.ask_first) return `${row.name} is Ask first, so only a person ${change}: do it in its panel on the Vault page`;
  if (isRestricted(row.access as any)) return `${row.name} is restricted, so only a person ${change}: do it in its panel on the Vault page`;
  return null;
};

/**
 * What a value write needs on this row. An open request holds no value, so
 * anyone in the team fills it (null: no role needed); a renewal's fill and
 * every other write need what the caller asked for.
 */
export const fillNeed = (row: Pick<SecretRow, "status">, need: "use" | "manage"): "use" | "manage" | null => (row.status === "requested" ? null : need);

/** A stored access as a write's input, for carrying a request's proposal onto its fill. */
export const accessInputOf = (a: StoredAccess): AccessInput => ({
  team: a.team,
  grants: a.grants.map((g) => ({ to: grantTo(g.to), role: g.role })),
});

/** What one viewer may see of a row beyond its metadata: their role, who has access, the asks they may answer. */
export type RowView = { role: VaultRole; access?: AccessSummary; asks?: SecretMeta["access_asks"] };

const nameFrom = (ctx: any, names: Map<string, string>, viewer: Id<"users">) => async (id: Id<"users">) => names.get(String(id)) ?? namerFor(ctx, viewer).name(await ctx.db.get(id));

export async function viewOf(ctx: any, row: SecretRow, judge: VaultJudge, names: Map<string, string>): Promise<RowView> {
  const role = judge.roleOf(row);
  if (!isRestricted(row.access as any)) return { role };
  const access = await accessSummary(ctx, row, nameFrom(ctx, names, judge.userId));
  // An ask is its asker's and its answerers': the managers and the admins.
  const answers = role === "manage" || judge.isAdminOf(row);
  const open = (await ctx.db.query("secret_access_asks").withIndex("by_secret_user", (q: any) => q.eq("secret_id", row._id)).collect())
    .filter((a: Doc<"secret_access_asks">) => !a.declined_at && (answers || String(a.user_id) === String(judge.userId)));
  const asks = await Promise.all(open.map(async (a: Doc<"secret_access_asks">) => ({
    by: String(a.user_id), by_name: await nameFrom(ctx, names, judge.userId)(a.user_id), why: a.why, at: a.at, mine: String(a.user_id) === String(judge.userId),
    decision_id: a.decision_id ? String(a.decision_id) : undefined,
    // The asking session, by short id, so an answerer can open it before giving it the secret.
    session: a.conversation_id ? ((await ctx.db.get(a.conversation_id)) as Doc<"conversations"> | null)?.short_id ?? undefined : undefined,
  })));
  return { role, access, ...(asks.length ? { asks } : {}) };
}
