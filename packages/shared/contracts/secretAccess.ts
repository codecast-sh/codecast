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

/** Who a grant is to: a group of the team, or one member. */
export type GrantTo = { group: string; user?: never } | { user: string; group?: never };
export type AccessGrant = { to: GrantTo; role: GrantRole; by: string; at: number };

export type SecretAccess = {
  /** Everyone in the team. Anything but "manage" makes the secret restricted. */
  team: VaultRole;
  grants: AccessGrant[];
  /** When a change last took someone's use away: a value written before it is still out with them. */
  restricted_at?: number;
};

export const OPEN_ACCESS: SecretAccess = { team: "manage", grants: [] };

export const accessOf = (row: { access?: SecretAccess }): SecretAccess => row.access ?? OPEN_ACCESS;

export const grantKey = (to: GrantTo) => (to.group ? `group:${to.group}` : `user:${to.user}`);

/** Restricted: not everyone in the team manages it. Only a restricted secret has rules beyond today's. */
export const isRestricted = (access: SecretAccess | undefined) => !!access && access.team !== "manage";

/**
 * A person's role: the highest of the team's, their own grant and the grants
 * of the groups they are in. `groupIds` are the caller's groups in this team.
 */
export function roleIn(access: SecretAccess | undefined, userId: string, groupIds: ReadonlySet<string>): VaultRole {
  const a = access ?? OPEN_ACCESS;
  let role: VaultRole = a.team;
  for (const g of a.grants) {
    if (role === "manage") break;
    if ((g.to.user && g.to.user === userId) || (g.to.group && groupIds.has(g.to.group))) role = higher(role, g.role);
  }
  return role;
}

/**
 * Exposed: restricted after its current value was written, so people who lost
 * use may still hold that value (their daemons loaded every team value). It
 * clears when a new value is written.
 */
export function isExposed(row: { access?: SecretAccess; status?: string; value_updated_at?: number; updated_at?: number }): boolean {
  const at = row.access?.restricted_at;
  if (!at || row.status === "requested" || !isRestricted(row.access)) return false;
  return (row.value_updated_at ?? row.updated_at ?? 0) < at;
}

/**
 * Whether someone can still manage the secret: everyone does, a person has a
 * manage grant, or a group with at least one member does. `groupSize` answers
 * a group's member count.
 */
export function hasManager(access: SecretAccess, groupSize: (groupId: string) => number): boolean {
  if (access.team === "manage") return true;
  return access.grants.some((g) => g.role === "manage" && (g.to.user || (g.to.group && groupSize(g.to.group) > 0)));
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
  return { team: a.team, grants, ...(a.restricted_at ? { restricted_at: a.restricted_at } : {}) };
}

/** What a viewer without use sees of a restricted secret's access: who to ask. */
export type AccessSummary = {
  team: VaultRole;
  grants: { to: GrantTo; role: GrantRole; name: string; people?: number }[];
};

export const ROLE_LABEL: Record<VaultRole, string> = { none: "No access", use: "Can use", manage: "Can manage" };
