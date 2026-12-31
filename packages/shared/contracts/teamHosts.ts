/**
 * Team machines (docs/architecture/team-machines.md), the facts the server,
 * the daemon and the web share: member states, the join steps, the box's
 * marker format, and how a member's Linux user is named. Pure data.
 */

export const TEAM_HOST_MEMBER_STATUSES = ["joining", "ready", "failed", "removing"] as const;
export type TeamHostMemberStatus = (typeof TEAM_HOST_MEMBER_STATUSES)[number];

/**
 * The steps of a join, in order, as the admin daemon reports them. The last
 * one ends when the member's own daemon beats from the box.
 */
export const TEAM_HOST_JOIN_STEPS = ["queued", "user", "tools", "login", "daemon"] as const;
export type TeamHostJoinStep = (typeof TEAM_HOST_JOIN_STEPS)[number];

export const TEAM_HOST_JOIN_STEP_LABELS: Record<TeamHostJoinStep, string> = {
  queued: "Waiting for the machine",
  user: "Creating your user",
  tools: "Installing your tools",
  login: "Signing you in",
  daemon: "Starting your daemon",
};

/** A join the admin daemon has not finished in this long has stalled (a dead daemon, a hung install). */
export const TEAM_HOST_JOIN_STALE_MS = 30 * 60_000;

/** An admin daemon silent this long is down, and its admin is told: joins and removals wait for it. */
export const TEAM_HOST_ADMIN_DOWN_MS = 60 * 60_000;

/** Whether `name` is safe as a Linux login and a systemd instance name. */
export function isLinuxUserName(name: string): boolean {
  return /^[a-z][a-z0-9_-]{0,31}$/.test(name);
}

/** Names a member never gets: system accounts and the images' default logins. */
const RESERVED_LINUX_USERS = new Set([
  "root", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp", "proxy",
  "www-data", "backup", "list", "irc", "gnats", "nobody", "syslog", "sshd", "messagebus", "uuidd",
  "tcpdump", "landscape", "pollinate", "fwupd-refresh", "polkitd", "dnsmasq", "usbmux", "ubuntu",
  "ec2-user", "admin", "codecast", "tss", "lxd", "dhcpcd", "chrony", "ssm-user",
]);

/** A Linux login made from free text: lowercase, letters and digits, starting with a letter. */
function slugLinuxUser(raw: string | undefined | null): string | null {
  const slug = (raw ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "").replace(/^[^a-z]+/, "").slice(0, 24);
  return slug && isLinuxUserName(slug) ? slug : null;
}

// A display name that is an address (the sign-in fills it in) is no name for a person who hides theirs.
const nameOf = (person: { name?: string | null; hide_email?: boolean | null }) =>
  person.hide_email && /[^\s@]+@[^\s@]+/.test(person.name ?? "") ? undefined : person.name;

/**
 * The Linux user a person gets on a machine: the one they asked for when it
 * is valid and free, else their GitHub login, else the name part of their
 * email (never one they hide), else the first word of their name, else "member", with a number appended until it is free. `taken`
 * holds every Linux user already claimed on the machine.
 */
export function pickLinuxUser(
  person: { requested?: string | null; github?: string | null; email?: string | null; name?: string | null; hide_email?: boolean | null },
  taken: Iterable<string>,
): string {
  const used = new Set(taken);
  const free = (n: string) => !used.has(n) && !RESERVED_LINUX_USERS.has(n);
  const requested = person.requested?.trim();
  if (requested && isLinuxUserName(requested) && free(requested)) return requested;
  const base = slugLinuxUser(person.github) ?? slugLinuxUser(person.hide_email ? null : person.email?.split("@")[0]) ?? slugLinuxUser(nameOf(person)?.split(/\s+/)[0]) ?? "member";
  if (free(base)) return base;
  for (let i = 2; ; i++) if (free(`${base}${i}`)) return `${base}${i}`;
}

/**
 * The box's marker (/etc/codecast/shared-host): `key=value` lines. An empty
 * marker is a shared host no team has registered; `key` makes it a team
 * machine, `admin` names the Linux user that is its only sudoer.
 */
export type TeamHostMarker = { key?: string; admin?: string; team?: string };

export function parseTeamHostMarker(text: string): TeamHostMarker {
  const out: TeamHostMarker = {};
  for (const line of text.split("\n")) {
    const m = /^(key|admin|team)=([A-Za-z0-9_.-]{1,128})$/.exec(line.trim());
    if (m) out[m[1] as keyof TeamHostMarker] = m[2];
  }
  return out;
}

export function formatTeamHostMarker(m: Required<TeamHostMarker>): string {
  return `key=${m.key}\nadmin=${m.admin}\nteam=${m.team}\n`;
}

/**
 * The name and email a member commits under on a team machine. A person who
 * hides their address commits as their name, else their GitHub login, else a
 * neutral name, and under GitHub's no-reply address when a login is known,
 * else under the fallback address the box setup already uses for a person with
 * none (cli cloud/hostGit's placeholder): never the address, never the part
 * before the @. Name and email are always both set, so the daemon's identity
 * step runs.
 */
export const TEAM_MACHINE_FALLBACK_EMAIL = "codecast@local";
export function teamMachineGitIdentity(
  person: { name?: string | null; github?: string | null; github_id?: string | null; email?: string | null; hide_email?: boolean | null },
): { name?: string; email?: string } {
  const name = nameOf(person)?.trim() || undefined;
  const github = person.github?.trim() || undefined;
  // GitHub links a commit to an account made after July 2017 by `<id>+<login>@users.noreply.github.com`; the bare form only links an older one.
  const id = person.github_id?.trim();
  if (person.hide_email) return { name: name ?? github ?? "Teammate", email: github ? `${id ? `${id}+` : ""}${github}@users.noreply.github.com` : TEAM_MACHINE_FALLBACK_EMAIL };
  const email = person.email ?? undefined;
  return { name: name ?? github ?? email?.split("@")[0] ?? undefined, email };
}
