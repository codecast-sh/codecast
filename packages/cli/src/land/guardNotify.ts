// Tell the roles that guard paths about every commit a ship lands on them (`[[ship.notify]]` in
// .codecast/workspace.toml). Both ways a ship reaches the default branch call it: the checkout sweep
// (`cast ship checkout`, shipCheckout.ts runPlan) once it pushed, and the change flow's Land (mergeStation.ts) once
// the change landed. The ship never waits on it: a rule that cannot be read or a role that cannot be reached is a
// warning in the log, and the commit stays landed.
//
// The rules are read from the manifest as the landed commit holds it, so a change cannot silence its own notice by
// editing the manifest in the same commit, and a repository's guarded list can live in its own code: a rule's
// `command` prints paths, one per line, from the repository root.

import { execFileAsync } from "../proc.js";
import { git, gitTry } from "../wipSnapshot.js";
import { MANIFEST_REL_PATH, parseManifestText } from "../workspace/manifest.js";
import type { ShipNotifyRule } from "../workspace/types.js";
import type { CheckoutAt, DirectoryRule } from "../directoryTeam.js";
import type { Exec } from "../lineMerge.js";
import type { FrozenChange } from "../workflow/flowChangeFile.js";
import { SESSION_TRAILER_KEY } from "@codecast/shared/blame";
import { globMatch, type Log, type ShipOutcome, type ShipPlan } from "./shipCheckout.js";

export type LandedCommit = { sha: string; subject: string; files: string[]; sessions: string[] };
export type GuardNotice = { role: string; sha: string; subject: string; files: string[]; sessions: string[] };
export type Post = (route: string, body: Record<string, unknown>) => Promise<any>;

/** Whether a guard entry covers a repo path: a trailing slash guards a directory, a glob its matches, else the path itself (or what lies under it). */
export function guardMatches(entry: string, file: string): boolean {
  if (entry.endsWith("/")) return file.startsWith(entry);
  if (/[*?[{]/.test(entry)) return globMatch(entry, file);
  return file === entry || file.startsWith(`${entry}/`);
}

/** One notice per commit and role, naming only the files that role guards; commits that touch none say nothing. */
export function guardNotices(rules: ReadonlyArray<{ role: string; paths: string[] }>, commits: ReadonlyArray<LandedCommit>): GuardNotice[] {
  const notices: GuardNotice[] = [];
  for (const c of commits) {
    const byRole = new Map<string, Set<string>>();
    for (const rule of rules) {
      const hit = c.files.filter((f) => rule.paths.some((p) => guardMatches(p, f)));
      if (!hit.length) continue;
      const set = byRole.get(rule.role) ?? new Set<string>();
      for (const f of hit) set.add(f);
      byRole.set(rule.role, set);
    }
    for (const [role, files] of byRole) notices.push({ role, sha: c.sha, subject: c.subject, files: [...files].sort(), sessions: c.sessions });
  }
  return notices;
}

/** What the role reads: which commit, where it went, the files it guards, and whose edits they were. */
export function noticeText(n: GuardNotice, where: { repository: string | null; via: string; into: string; pr?: string }): string {
  const repo = where.repository ?? "this repository";
  const landed = where.pr ? `went into pull request ${where.pr}` : `landed on ${where.into}`;
  const link = where.repository && !where.pr ? `https://github.com/${where.repository}/commit/${n.sha}` : null;
  return [
    `Commit ${n.sha.slice(0, 10)} in ${repo} ${landed} through ${where.via} and changes files you guard:`,
    ...n.files.map((f) => `- ${f}`),
    `Subject: ${n.subject}`,
    `Edits by: ${n.sessions.length ? n.sessions.join(", ") : "no session the ship could name"}`,
    `Read it with: git show ${n.sha}${link ? ` (${link})` : ""}`,
  ].join("\n");
}

/** The [[ship.notify]] rules as `commit` holds the manifest. A manifest that is absent has none; one that does not parse is an error. */
export async function notifyRulesAt(cwd: string, commit: string): Promise<{ rules: ShipNotifyRule[]; error?: string }> {
  const text = await gitTry(cwd, ["show", `${commit}:${MANIFEST_REL_PATH}`]);
  if (text === null) return { rules: [] };
  try {
    return { rules: parseManifestText(text, MANIFEST_REL_PATH).ship?.notify ?? [] };
  } catch (err) {
    return { rules: [], error: `${MANIFEST_REL_PATH} at ${commit.slice(0, 10)} does not parse: ${(err as Error).message}` };
  }
}

/** A rule's paths with what its command prints (stdout only; blank lines and # comments skipped). */
export async function rulePaths(rule: ShipNotifyRule, root: string): Promise<{ paths: string[]; error?: string }> {
  if (!rule.command) return { paths: rule.paths };
  try {
    const { stdout } = await execFileAsync("/bin/bash", ["-c", rule.command], { cwd: root, encoding: "utf-8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
    const printed = String(stdout).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    return { paths: [...rule.paths, ...printed] };
  } catch (err) {
    return { paths: rule.paths, error: `@${rule.role}'s paths command failed (${rule.command}): ${String((err as { stderr?: string })?.stderr || (err as Error)?.message || err).trim().slice(-300)}` };
  }
}

/** The commits in from..to, oldest first, each with the files it changed against its parent and the sessions `sessionsOf` names. */
export async function landedCommits(cwd: string, from: string, to: string, sessionsOf: (sha: string, files: string[]) => string[]): Promise<LandedCommit[]> {
  const listed = (await git(cwd, ["log", "--reverse", "--format=%H%x09%s", `${from}..${to}`])).split("\n").filter(Boolean);
  const out: LandedCommit[] = [];
  for (const line of listed) {
    const sha = line.slice(0, 40);
    const files = (await git(cwd, ["diff-tree", "-r", "--root", "--name-only", "--no-commit-id", "--no-renames", sha])).split("\n").filter(Boolean);
    out.push({ sha, subject: line.slice(41), files, sessions: sessionsOf(sha, files) });
  }
  return out;
}

/**
 * The workspace the checkout belongs to, as the server stamps a session there: the folder rule that covers its path
 * or names its repository (so a clone on another machine reads the same team), else what the directory reads as at
 * session start. Never the active team.
 */
export async function checkoutWorkspaceArgs(post: Post, cwd: string, location?: (cwd: string) => Promise<CheckoutAt>): Promise<{ team_id?: string }> {
  const [{ directoryWorkspace, checkoutLocation }, { matchDirectoryMapping }, { workspaceArgs }] = await Promise.all([
    import("../directoryTeam.js"), import("@codecast/shared/team/directoryRules"), import("../resolveWorkspace.js"),
  ]);
  const locate = location ?? checkoutLocation;
  const [at, listing] = await Promise.all([locate(cwd).catch(() => null), post("/cli/teams/projects", { limit: 30 }).catch(() => null)]);
  const rules: DirectoryRule[] = Array.isArray(listing?.mappings) ? listing.mappings : [];
  const rule = at ? matchDirectoryMapping(rules, at.root ?? cwd, at.repository) : null;
  if (rule) return !rule.private && rule.team_id ? { team_id: rule.team_id } : {};
  const read = await directoryWorkspace({ post, session: undefined, cwd, active: async () => ({ kind: "personal" }), location: () => locate(cwd) });
  return workspaceArgs(read.ws);
}

export type NotifyOptions = {
  /** Where git and the rules' commands run: a tree holding `rulesAt` and the commits. */
  root: string;
  /** The checkout whose folder decides the workspace the roles are found in (default root). */
  checkout?: string;
  /** The commit whose manifest names the rules: the landed tip. */
  rulesAt: string;
  commits: LandedCommit[];
  post: Post;
  log: Log;
  repository: string | null;
  /** How the commits landed, as the message says it ("the checkout sweep (cast ship checkout)"). */
  via: string;
  into: string;
  pr?: string;
};

/** Send each guarding role one message per landed commit that touches its paths. Returns what was sent; never throws. */
export async function notifyGuarded(o: NotifyOptions): Promise<GuardNotice[]> {
  const sent: GuardNotice[] = [];
  try {
    const read = await notifyRulesAt(o.root, o.rulesAt);
    if (read.error) o.log(`warning: guarded paths not checked: ${read.error}`);
    if (!read.rules.length || !o.commits.length) return sent;
    const rules = await Promise.all(read.rules.map(async (rule) => {
      const r = await rulePaths(rule, o.root);
      if (r.error) o.log(`warning: ${r.error}; checking its listed paths only`);
      return { role: rule.role, paths: r.paths };
    }));
    const notices = guardNotices(rules, o.commits);
    if (!notices.length) return sent;
    const roles = await o.post("/cli/org/roles", await checkoutWorkspaceArgs(o.post, o.checkout ?? o.root));
    const { matchOrgTarget } = await import("../orgTarget.js");
    for (const n of notices) {
      const target = matchOrgTarget(roles, n.role);
      if (target?.kind !== "role") {
        o.log(`warning: ${n.sha.slice(0, 10)} changes paths @${n.role} guards (${n.files.join(", ")}), but no role @${n.role} is in this checkout's workspace, so nobody was told`);
        continue;
      }
      try {
        await o.post("/cli/role/wake", { role_id: target.role_id, message: noticeText(n, o) });
        sent.push(n);
        o.log(`told @${n.role} about ${n.sha.slice(0, 10)}: ${n.files.length} guarded file(s)`);
      } catch (err) {
        o.log(`warning: could not tell @${n.role} about ${n.sha.slice(0, 10)} (${n.files.join(", ")}): ${(err as Error)?.message ?? err}`);
      }
    }
  } catch (err) {
    o.log(`warning: guarded paths were not checked: ${(err as Error)?.message ?? err}`);
  }
  return sent;
}

/**
 * The checkout sweep's call, once it pushed `from..tip` (or opened its pull request): a swept commit's edits are its
 * group's session's; any other commit (the checkout's own, replayed) names the session its trailer does. Only with the
 * CLI's call, and only when the ship pushed; never fails the ship, and hands back the outcome it was given.
 */
export async function notifySwept(o: { root: string; plan: ShipPlan; out: ShipOutcome; from: string; tip: string; upstream: string; post?: Post; log: Log }): Promise<ShipOutcome> {
  const { root, plan, out, from, tip, post, log } = o;
  if (!post || !out.pushed) return out;
  const groupOf = new Map(out.commits.map((c) => [c.sha, plan.groups.find((g) => g.id === c.group)] as const));
  const trailers = new Map<string, string[]>();
  for (const line of ((await gitTry(root, ["log", `--format=%H%x09%(trailers:key=${SESSION_TRAILER_KEY},valueonly,separator=%x20)`, `${from}..${tip}`])) ?? "").split("\n")) {
    const [sha, value] = line.split("\t");
    if (sha && value?.trim()) trailers.set(sha, value.trim().split(/\s+/));
  }
  const sessionsOf = (sha: string): string[] => {
    if (!groupOf.has(sha)) return trailers.get(sha) ?? [];
    const s = groupOf.get(sha)?.session;
    const id = s?.id ?? s?.conversation_id?.slice(0, 7);
    return id ? [`${id}${s?.title ? ` (${s.title})` : ""}`] : [];
  };
  let repository: string | null = null;
  try { repository = (await import("../prCommand.js")).readLocalGitContext(root).repository; } catch {}
  const commits = await landedCommits(root, from, tip, sessionsOf).catch((err) => { log(`warning: guarded paths not checked: ${(err as Error).message}`); return []; });
  await notifyGuarded({ root, rulesAt: tip, commits, post, log, repository, via: "the checkout sweep (cast ship checkout)", into: o.upstream.split("/").slice(1).join("/"), ...(out.pr ? { pr: out.pr } : {}) });
  return out;
}

/**
 * The change flow's Land's call, once `from..sha` is on the default branch in the tree at `at`: the edits are the
 * run's change's, each file's writer when a checkout's change names one. Never fails the landing.
 */
export async function notifyLanded(o: { at: string; from: string; sha: string; change: FrozenChange | null; exec: Exec; post: Post; log: Log; repository: string | null; runId: string; into: string; checkout: string }): Promise<void> {
  const sessionsOf = (_sha: string, files: string[]): string[] => {
    const named = new Set<string>();
    for (const f of files) { const w = o.change?.writers?.[f]?.session; if (w) named.add(w); }
    if (!named.size && o.change?.session) named.add(o.change.session);
    return [...named];
  };
  // A pull request's squash commit was made on GitHub: the tree has it only once it fetches the default branch.
  if (o.exec("git", ["cat-file", "-e", `${o.sha}^{commit}`], o.at).status !== 0) o.exec("git", ["fetch", "-q", "origin", o.into], o.at);
  const commits = await landedCommits(o.at, o.from, o.sha, sessionsOf).catch((err) => { o.log(`warning: guarded paths not checked: ${(err as Error).message}`); return []; });
  await notifyGuarded({ root: o.at, checkout: o.checkout, rulesAt: o.sha, commits, post: o.post, log: o.log, repository: o.repository, via: `the change flow's Land (run ${o.runId})`, into: o.into });
}
