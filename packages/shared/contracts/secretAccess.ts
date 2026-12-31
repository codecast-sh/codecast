// Vault access (docs/architecture/vault.md, Access): who may use and who may
// manage a team secret. A secret's `access` names a role for everyone in the
// team and grants to groups and people; a person's role is the highest that
// applies. Absent access is OPEN_ACCESS, which is how every secret behaved
// before access existed. Pure, so Convex judges, the web draws and the CLI
// prints with the same rules.

export const VAULT_ROLES = ["none", "use", "manage"] as const;
export type VaultRole = (typeof VAULT_ROLES)[number];
export type GrantRole = Exclude<VaultRole, "none">;

const RANK: Record<VaultRole, number> = { none: 0, use: 1, manage: 2 };

export const atLeast = (role: VaultRole, need: VaultRole) => RANK[role] >= RANK[need];
export const higher = (a: VaultRole, b: VaultRole): VaultRole => (RANK[a] >= RANK[b] ? a : b);

/** Who a grant is to: a group of the team, one member, or whoever is an admin of the team now. */
export type GrantTo = { group: string; user?: never; admins?: never } | { user: string; group?: never; admins?: never } | { admins: true; group?: never; user?: never };
export type AccessGrant = { to: GrantTo; role: GrantRole; by: string; at: number };

export type SecretAccess = {
  /** Everyone in the team. Anything but "manage" makes the secret restricted. */
  team: VaultRole;
  grants: AccessGrant[];
};

export const OPEN_ACCESS: SecretAccess = { team: "manage", grants: [] };

/** What the admins grant is called wherever grants are listed. */
export const ADMINS_NAME = "Team admins";
/** Only the team's admins, who manage it: what a team whose Vault is admins only gives a secret that names nobody (teams.vault_admins_only). */
export const adminsOnlyAccess = (): AccessInput => ({ team: "none", grants: [{ to: { admins: true }, role: "manage" }] });

export const accessOf = (row: { access?: SecretAccess }): SecretAccess => row.access ?? OPEN_ACCESS;

export const grantKey = (to: { group?: string; user?: string; admins?: boolean }) => (to.admins ? "admins" : to.group ? `group:${to.group}` : `user:${to.user}`);

/** A grant's subject alone, ids as strings: what a client sends back to name the same one. */
export const grantTo = (to: { group?: string; user?: string; admins?: boolean }): GrantTo => (to.admins ? { admins: true } : to.group ? { group: String(to.group) } : { user: String(to.user) });

/** Restricted: not everyone in the team manages it. Only a restricted secret has rules beyond today's. */
export const isRestricted = (access: SecretAccess | undefined) => !!access && access.team !== "manage";

/**
 * A person's role: the highest of the team's, their own grant and the grants
 * of the groups they are in, and the admins' while they are one. `groupIds`
 * are the caller's groups in this team.
 */
export function roleIn(access: SecretAccess | undefined, userId: string, groupIds: ReadonlySet<string>, isAdmin = false): VaultRole {
  const a = access ?? OPEN_ACCESS;
  let role: VaultRole = a.team;
  for (const g of a.grants) {
    if (role === "manage") break;
    if ((g.to.admins && isAdmin) || (g.to.user && g.to.user === userId) || (g.to.group && groupIds.has(g.to.group))) role = higher(role, g.role);
  }
  return role;
}

/**
 * Exposed: a narrowing took use from someone recorded as holding the current
 * value (`exposed_at`, set by the server). Only a different value clears the
 * mark; it matters only while the secret stays restricted.
 */
export const isExposed = (row: { access?: SecretAccess; exposed_at?: number }) => !!row.exposed_at && isRestricted(row.access);

/**
 * Whether someone can still manage the secret: everyone does, a person has a
 * manage grant, a group with at least one member does, or the admins do (a
 * team always has one). `groupSize` answers a group's member count.
 */
export function hasManager(access: SecretAccess, groupSize: (groupId: string) => number): boolean {
  if (access.team === "manage") return true;
  return access.grants.some((g) => g.role === "manage" && (g.to.admins || g.to.user || (g.to.group && groupSize(g.to.group) > 0)));
}

/** Each subject's role under an access: the team, and every grant by key. */
function roles(a: SecretAccess): Map<string, VaultRole> {
  const out = new Map<string, VaultRole>([["team", a.team]]);
  for (const g of a.grants) out.set(grantKey(g.to), higher(out.get(grantKey(g.to)) ?? "none", g.role));
  return out;
}

/**
 * What a change does: a widening raises some subject (the team, a group or a
 * person) above what it had; a narrowing lowers one. A change can do both.
 */
export function accessChange(before: SecretAccess, after: SecretAccess): { widens: boolean; narrows: boolean } {
  const b = roles(before);
  const a = roles(after);
  let widens = false;
  let narrows = false;
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    const was = RANK[b.get(key) ?? "none"];
    const now = RANK[a.get(key) ?? "none"];
    if (now > was) widens = true;
    if (now < was) narrows = true;
  }
  return { widens, narrows };
}

/** The access a write sets, cleaned: one grant per subject (the highest), none at or below the team's role, at most MAX_GRANTS. */
export const MAX_GRANTS = 50;
export function normalizeAccess(a: SecretAccess): SecretAccess {
  const best = new Map<string, AccessGrant>();
  for (const g of a.grants) {
    const key = grantKey(g.to);
    const had = best.get(key);
    if (!had || RANK[g.role] > RANK[had.role]) best.set(key, g);
  }
  const grants = [...best.values()].filter((g) => RANK[g.role] > RANK[a.team]);
  return { team: a.team, grants };
}

/** What a viewer without use sees of a restricted secret's access: who to ask. */
export type AccessSummary = {
  team: VaultRole;
  grants: { to: GrantTo; role: GrantRole; name: string; people?: number }[];
};

export const ROLE_LABEL: Record<VaultRole, string> = { none: "No access", use: "Can use", manage: "Can manage" };

/** The options on an access ask's card (convex lib/secretAccessAsks.ts), in order. A permanent grant is not on the
 *  card: it is a widening, made in the secret's Access section through the confirm (GIVE_ALWAYS names that press). */
export const GIVE_FOR_SESSION = "Give for this session";
export const GIVE_ALWAYS = "Give always";
export const DECLINE_ACCESS = "Decline";
export const ACCESS_ASK_OPTIONS = [GIVE_FOR_SESSION, DECLINE_ACCESS] as const;

/** A declined ask holds the same person's asks for that secret this long. */
export const ACCESS_DECLINE_HOLD_MS = 24 * 60 * 60 * 1000;

/** Access as a client sends it to create, request, fulfill and setAccess: grants by group or user id. */
export type AccessInput = { team: VaultRole; grants: { to: { group?: string; user?: string; admins?: true }; role: GrantRole }[] };

/** A summary's access as the input that would set it again (the Access section edits from what it shows). */
export const inputOfSummary = (s: AccessSummary): AccessInput => ({ team: s.team, grants: s.grants.map((g) => ({ to: grantTo(g.to), role: g.role })) });

/**
 * Who a restricted secret is open to, in the fewest words: the team, its admins,
 * a group's name, one person, or how many people, with "+N" for the rest. The web's chip,
 * scope column and panel header, and the phone, say it the same way.
 */
export function accessLabel(a: AccessSummary): string {
  if (a.team !== "none") return "Everyone";
  const groups = a.grants.filter((g) => g.to.group);
  const people = a.grants.filter((g) => g.to.user);
  const admins = a.grants.find((g) => g.to.admins);
  if (admins) return a.grants.length > 1 ? `${admins.name} +${a.grants.length - 1}` : admins.name;
  if (groups.length) return groups.length - 1 + people.length > 0 ? `${groups[0].name} +${groups.length - 1 + people.length}` : groups[0].name;
  // A person's name says whom to ask; "+N" counts the rest.
  return people.length ? (people.length === 1 ? people[0].name : `${people[0].name} +${people.length - 1}`) : "Only managers";
}
