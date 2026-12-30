// Vault access (docs/architecture/vault.md, Access) as `cast vault` prints it:
// who may use a team secret, the line that says how to ask for a locked one,
// `--only`, which restricts a secret where its value first lands, and what a
// team admin closes from here (`restrict`, `admins-only`). Every other change of
// access is a person's job on the Vault page; a token never does it.
import { accessLabel, adminsOnlyAccess, ROLE_LABEL, type AccessInput, type AccessSummary, type SecretAccess } from "@codecast/shared/contracts/secretAccess";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { apiPost, type PublishDeps } from "../castApi.js";
import { fail } from "../externalDataCli.js";

type Grant = AccessSummary["grants"][number];

const grantName = (g: Grant) => (g.to.group ? `${g.name} (group, ${g.people ?? 0} ${g.people === 1 ? "person" : "people"})` : g.name);

const listNames = (names: string[]) =>
  names.length <= 3 ? names.join(names.length === 2 ? " and " : ", ") : `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;

/** The access chip a row with access carries, as the web says it (accessLabel): whom it is restricted to, or that everyone can use it. */
export function accessChip(access: AccessSummary): string {
  return access.team === "none" ? accessLabel(access) : "everyone can use";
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
  lines.push("", s.access ? "Only a person changes who can use it, on the Vault page." : `A team admin restricts it with cast vault restrict ${s.name}. Every other change is made by a person, on the Vault page.`);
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
  const found = pickPeople(spec, people, team, "--only");
  if (!Array.isArray(found)) return found;
  return { access: { team: "none", grants: found.map((p) => ({ to: { user: p._id }, role: "use" as const })) }, names: found.map(personLabel) };
}

const personLabel = (p: TeamPerson) => (p.is_you ? "you" : p.name);

/** The people a flag names, once each, or why a word names no one person. */
function pickPeople(spec: string, people: readonly TeamPerson[], team: string, flag: string): TeamPerson[] | { error: string } {
  const words = spec.split(",").map((w) => w.trim()).filter(Boolean);
  if (!words.length) return { error: `${flag} takes people: ${flag} @ana,@raj (cast teams members lists them)` };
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
  return [...picked.values()];
}

/** `cast vault restrict`: the team's admins manage it, and the people named use or manage it. Someone on both flags manages. */
export function restrictedAccess(o: { use?: string; manage?: string }, people: readonly TeamPerson[], team: string): { access: AccessInput; who: string } | { error: string } {
  const manage = o.manage === undefined ? [] : pickPeople(o.manage, people, team, "--manage");
  if (!Array.isArray(manage)) return manage;
  const named = o.use === undefined ? [] : pickPeople(o.use, people, team, "--use");
  if (!Array.isArray(named)) return named;
  const use = named.filter((p) => !manage.some((m) => m._id === p._id));
  const { grants } = adminsOnlyAccess();
  return {
    access: { team: "none", grants: [...grants, ...manage.map((p) => ({ to: { user: p._id }, role: "manage" as const })), ...use.map((p) => ({ to: { user: p._id }, role: "use" as const }))] },
    who: ["the team's admins (can manage)", ...manage.map((p) => `${personLabel(p)} (can manage)`), ...use.map((p) => `${personLabel(p)} (can use)`)].join(", "),
  };
}

export const teamPeople = async (deps: PublishDeps, team_id: string): Promise<TeamPerson[]> =>
  (await apiPost(deps, "/cli/chat/people", { team_id }, { read: true })).people;

/** What `/cli/vault/admins-only-preview` answers (convex vaultAccess.adminsOnlyPreview). */
export type AdminsOnlyPreview = {
  on: boolean; closing: { left: number; stopped: boolean } | null; shared: { short_id: string; name: string }[];
  open: number; asked: number; restricted: number; everyone: number; loses: string[]; stored: boolean;
};

const secretsN = (n: number) => `${n} ${n === 1 ? "secret" : "secrets"}`;

/**
 * `cast vault admins-only`: where the switch stands, or what turning it on would
 * do. `on` alone says whether it is on: a closing outlives a switch turned off,
 * while what already closed is settled, and `left` counts nothing then.
 */
export function formatAdminsOnly(p: AdminsOnlyPreview, team: string): string {
  const settling = !p.closing ? [] : [
    p.closing.stopped
      ? `Following up on the secrets that closed stopped before it finished${p.on ? ": run this again with --yes to resume" : ". An admin resumes it in Settings > Vault access"}`
      : "Still following up on the secrets that closed",
  ];
  if (p.on) {
    if (p.closing) {
      return [
        `Admins only is on in ${team}, and not finished`,
        `  still open to the team     ${secretsN(p.open)}`,
        ...(p.everyone ? [`  stays usable by everyone   ${secretsN(p.everyone)}`] : []),
        ...settling,
      ].join("\n");
    }
    return [`Admins only is on in ${team}`, ...(p.shared.length ? ["The whole team can still use:", ...p.shared.map((s) => `  ${s.short_id}  ${s.name}`)] : [])].join("\n");
  }
  return [
    `Admins only is off in ${team}. On, it does this:`,
    `  closes to the admins       ${secretsN(p.open)}`,
    ...(p.asked ? [`  keeps the one who asked    ${secretsN(p.asked)}`] : []),
    `  keeps the people it names  ${secretsN(p.restricted)}`,
    ...(p.everyone ? [`  stays usable by everyone   ${secretsN(p.everyone)}`] : []),
    `  loses use                  ${p.loses.join(", ") || "nobody"}`,
    ...(p.stored && p.loses.length ? ["Anyone who already copied a value still has it until it is rotated."] : []),
    ...settling,
  ].join("\n");
}

/** `--only` as the access a create or request sends, resolved against the team it lands in (onlyAccess). */
export async function onlyFor(deps: PublishDeps, spec: string, where: { body: { team_id: string } | { personal: true }; label: string }): Promise<Extract<ReturnType<typeof onlyAccess>, { access: unknown }>> {
  if (!("team_id" in where.body)) fail(`--only restricts a team secret; one in ${where.label} is already yours alone`);
  const res = onlyAccess(spec, await teamPeople(deps, where.body.team_id), where.label);
  if ("error" in res) fail(res.error);
  return res;
}

/** `cast vault access --json`: who can use a secret, and whether the viewer can. */
export function accessJson(meta: SecretMeta) {
  const { short_id, role, locked, access, exposed } = meta;
  return { short_id, name: meta.name, workspace: meta.workspace, restricted: !!access, locked: meta.status === "locked" || !!locked, role, access, exposed: !!exposed };
}
