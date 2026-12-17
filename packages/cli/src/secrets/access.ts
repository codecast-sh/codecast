// Vault access (docs/architecture/vault.md, Access) as `cast vault` prints it:
// who may use a team secret, the line that says how to ask for a locked one,
// and `--only`, which restricts a secret where its value first lands. Changing
// access afterwards is a person's job on the Vault page; a token never does it.
import { ROLE_LABEL, type AccessSummary, type SecretAccess } from "@codecast/shared/contracts/secretAccess";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { apiPost, type PublishDeps } from "../castApi.js";
import { fail } from "../externalDataCli.js";

type Grant = AccessSummary["grants"][number];

const grantName = (g: Grant) => (g.to.group ? `${g.name} (group, ${g.people ?? 0} ${g.people === 1 ? "person" : "people"})` : g.name);

const listNames = (names: string[]) =>
  names.length <= 3 ? names.join(names.length === 2 ? " and " : ", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;

/** The access chip a restricted row carries: the first grant's name, "+N" for the rest. */
export function accessChip(access: AccessSummary): string {
  const [first, ...rest] = access.grants;
  if (!first) return access.team === "use" ? "everyone can use" : "nobody yet";
  return `${first.name}${rest.length ? ` +${rest.length}` : ""}`;
}

/** Everyone in the team and each grant with its role, as one line: "everyone in Acme: no access; Payments (group, 4 people): can manage; Ana: can use". */
export function accessText(access: AccessSummary | undefined, team: string): string {
  if (!access) return `everyone in ${team}: can manage`;
  return [`everyone in ${team}: ${ROLE_LABEL[access.team].toLowerCase()}`, ...access.grants.map((g) => `${grantName(g)}: ${ROLE_LABEL[g.role].toLowerCase()}`)].join("; ");
}

/**
 * The refusal a read of a locked secret gets, worded as the server words it
 * (convex lib/secretAccess.ts accessRefusal): who has it, who manages it, and
 * the one command that asks.
 */
export function lockedLine(name: string, access: AccessSummary | undefined): string {
  const who = access ? access.grants.map((g) => g.name) : [];
  if (access && access.team !== "none") who.unshift(`everyone in the team (${ROLE_LABEL[access.team].toLowerCase()})`);
  const managers = access?.grants.filter((g) => g.role === "manage").map((g) => g.name) ?? [];
  return `${name} is restricted to ${listNames(who) || "nobody yet"} (managed by ${listNames(managers) || "the team's admins"}): if your task needs it, ask with cast vault request ${name} --why "<what for>"`;
}

/** `cast vault access`: the viewer's role, everyone in the team, each grant; a locked secret adds how to ask. */
export function formatAccess(s: Pick<SecretMeta, "name" | "short_id" | "workspace" | "status" | "role" | "access">, team: string): string {
  if (!s.workspace.startsWith("team:")) return `${s.short_id}  ${s.name}  personal: only you can use it`;
  const row = (who: string, role: string, extra = "") => `  ${who.padEnd(28)} ${role}${extra ? `  ${extra}` : ""}`;
  const access = s.access ?? { team: "manage" as const, grants: [] };
  const lines = [
    `${s.short_id}  ${s.name}  ${s.access ? (s.status === "locked" ? "locked" : "restricted") : "open to the team"}`,
    row(`everyone in ${team}`, ROLE_LABEL[access.team]),
    ...access.grants.map((g) => row(g.name, ROLE_LABEL[g.role], g.to.group ? `group, ${g.people ?? 0} ${g.people === 1 ? "person" : "people"}` : "")),
    row("you", ROLE_LABEL[s.role ?? (s.status === "locked" ? "none" : "manage")]),
  ];
  if (s.status === "locked") lines.push("", lockedLine(s.name, s.access));
  lines.push("", "Only a person changes who can use it, on the Vault page.");
  return lines.join("\n");
}

/** One team member as `/cli/chat/people` lists them (`cast teams members`). */
export type TeamPerson = { _id: string; name: string; handle?: string | null; is_you?: boolean };

/**
 * `--only <who>[,<who>…]` as the access a create or request sends: nobody in
 * the team but the people named, each with use (the server keeps the author
 * as manager). A person is an @handle or a name, as `cast teams members` lists
 * them. Groups are not listed to a token, so a word that names no person is
 * refused with where groups are set.
 */
export function onlyAccess(spec: string, people: readonly TeamPerson[], team: string): { access: Pick<SecretAccess, "team"> & { grants: { to: { user: string }; role: "use" }[] }; names: string[] } | { error: string } {
  const words = spec.split(",").map((w) => w.trim()).filter(Boolean);
  if (!words.length) return { error: "--only takes people: --only @ana,@raj (cast teams members lists them)" };
  const picked = new Map<string, TeamPerson>();
  for (const word of words) {
    const bare = word.replace(/^@/, "").toLowerCase();
    const byHandle = people.filter((p) => p.handle?.toLowerCase() === bare);
    const byName = byHandle.length ? byHandle : people.filter((p) => p.name.toLowerCase() === word.toLowerCase());
    if (byName.length > 1) return { error: `"${word}" is ${byName.length} people in ${team}: name them by @handle (cast teams members lists them)` };
    const hit = byName[0];
    if (!hit) {
      const how = word.includes("@") && !word.startsWith("@") ? "Name people by @handle or name, not email" : `No one in ${team} is "${word}"`;
      return { error: `${how}: cast teams members lists them. A group is given access on the Vault page` };
    }
    picked.set(hit._id, hit);
  }
  const chosen = [...picked.values()];
  return { access: { team: "none", grants: chosen.map((p) => ({ to: { user: p._id }, role: "use" as const })) }, names: chosen.map((p) => (p.is_you ? "you" : p.name)) };
}

/** `--only` as the access a create or request sends, resolved against the team it lands in (onlyAccess). */
export async function onlyFor(deps: PublishDeps, spec: string, where: { body: { team_id: string } | { personal: true }; label: string }): Promise<Extract<ReturnType<typeof onlyAccess>, { access: unknown }>> {
  if (!("team_id" in where.body)) fail(`--only restricts a team secret; one in ${where.label} is already yours alone`);
  const { people }: { people: TeamPerson[] } = await apiPost(deps, "/cli/chat/people", { team_id: where.body.team_id }, { read: true });
  const res = onlyAccess(spec, people, where.label);
  if ("error" in res) fail(res.error);
  return res;
}

/** `cast vault access --json`: who can use a secret, and whether the viewer can. */
export function accessJson(meta: SecretMeta) {
  const { short_id, role, locked, access, exposed } = meta;
  return { short_id, name: meta.name, workspace: meta.workspace, restricted: !!access, locked: meta.status === "locked" || !!locked, role, access, exposed: !!exposed };
}
