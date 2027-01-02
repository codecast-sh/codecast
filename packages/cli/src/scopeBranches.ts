// Which programs of one agent session to end when it stays above its soft
// memory limit, and how. The agent, and whatever it runs under, is never one.
import * as fs from "node:fs";
import * as path from "node:path";
import { isSharedCodexServer } from "./codexSharedServer.js";
import { parseProcess, readKernelFile } from "./memoryScope.js";
import { isClaudeCommand, killProcessTree, type ProcRow } from "./processTable.js";
import { isTmuxServerProcess } from "./tmuxServerProcess.js";

/** One process of a scope. `born` is its start in clock ticks since boot, and `memory` what ending it gives back, in bytes. `tmuxServer` is the server whose pane it was started in, read only where the scope holds a server. */
export type Member = ProcRow & { born: number; name: string; client: string | null; memory: number; stopped?: boolean; tmuxServer?: number };
export type Branch = { members: Member[]; memory: number };
export type Choice = { end: Branch } | { spare: "no agent" | "agent" | "small" };

/** Everything running in a scope. Arguments are read off the event loop: that read can wait for a slowed process. */
export async function scopeMembers(dir: string, proc = "/proc"): Promise<Member[]> {
  const read = (file: string) => fs.promises.readFile(file, "utf8").catch(() => "");
  const pids = (await read(dir + "/cgroup.procs")).split("\n").filter(Boolean).map(Number);
  const rows = await Promise.all(pids.map(async (pid): Promise<Member | null> => {
    const [stat, status, cmdline] = await Promise.all(["stat", "status", "cmdline"].map((file) => read(`${proc}/${pid}/${file}`)));
    const p = stat && parseProcess(stat, cmdline!);
    if (!p || p.state === "Z") return null;
    const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(status!)?.[1] ?? 0);
    const command = p.args.join(" ").trim() || p.name;
    return {
      pid, ppid: p.parent, pgid: p.pgid, tty: p.terminal ? "tty" : "?", command, name: p.name, born: p.born, stopped: p.state === "T" || p.state === "t",
      client: isSharedCodexServer(command) ? null : p.client ?? (isClaudeCommand(command) ? "claude" : null),
      memory: (kb("RssAnon") + kb("RssShmem")) * 1024,
      // killProcessTree compares these. Ticks tell two holders of one pid apart without its rule about the capture second.
      startedAt: new Date(p.born * 10).toISOString(), capturedAtMs: Infinity,
    };
  }));
  const members = rows.filter((row) => row !== null).sort((a, b) => a.born - b.born);
  if (members.some(isTmuxServerProcess)) await Promise.all(members.map(async (m) => {
    const tmux = (await read(`${proc}/${m.pid}/environ`)).split("\0").find((v) => v.startsWith("TMUX="));
    m.tmuxServer = Number(tmux?.split(",").at(-2)) || undefined;
  }));
  return members;
}

export const agentThere = async (dir: string) => (await scopeMembers(dir)).some((m) => m.client);

const sum = (members: Iterable<Member>) => [...members].reduce((total, m) => total + m.memory, 0);

/**
 * The agent with what it runs under, and everything else in branches: a child
 * of one of those with all below it, or a program whose parent has gone with
 * all below it. Programs one command left behind share its process group and
 * are one branch with it. Null when no agent can be told.
 *
 * Other sessions' panes can live in a tmux server the agent started, and Codex's
 * shared server runs other sessions' work. So neither is in a branch, nor is
 * anything under them or started in a pane there that has lost its parent.
 */
export function scopeBranches(members: Member[]): { agent: Set<Member>; branches: Branch[] } | null {
  const byPid = new Map(members.map((m) => [m.pid, m]));
  const above = (m: Member) => {
    const out: Member[] = [];
    for (let p = byPid.get(m.ppid); p && !out.includes(p) && p !== m; p = byPid.get(p.ppid)) out.push(p);
    return out;
  };
  const tops = members.filter((m) => m.client && !above(m).some((p) => p.client));
  // The first process of a scope is the shell or host the agent was started in.
  const first = members.reduce<Member | undefined>((a, b) => (a && a.born <= b.born ? a : b), undefined);
  const started = tops.filter((m) => m === first || above(m).includes(first!));
  const agent = new Set<Member>();
  for (const top of started.length ? started : tops) for (const m of [top, ...above(top)]) agent.add(m);
  if (!agent.size) return null;
  // A client can be a launcher with the real program under it.
  for (let grew = true; grew; ) {
    grew = false;
    for (const m of members) {
      const parent = byPid.get(m.ppid);
      if (!agent.has(m) && m.client && parent && agent.has(parent) && parent.client === m.client) { agent.add(m); grew = true; }
    }
  }
  const agentGroups = new Set([...agent].map((m) => m.pgid));
  const byRoot = new Map<Member, Member[]>();
  for (const m of members) {
    const line = [m, ...above(m)];
    if (agent.has(m) || byPid.has(m.tmuxServer ?? 0) || line.some((p) => isTmuxServerProcess(p) || isSharedCodexServer(p.command))) continue;
    const end = line.findIndex((p) => agent.has(p));
    const root = line[(end < 0 ? line.length : end) - 1]!;
    byRoot.set(root, [...(byRoot.get(root) ?? []), m]);
  }
  const branches: Member[][] = [];
  const orphaned = (root: Member) => !byPid.has(root.ppid);
  for (const [root, rows] of [...byRoot].sort(([a], [b]) => Number(orphaned(a)) - Number(orphaned(b)))) {
    const kin = orphaned(root) && !agentGroups.has(root.pgid) ? branches.find((b) => b.some((m) => m.pgid === root.pgid)) : undefined;
    if (kin) kin.push(...rows); else branches.push([...rows]);
  }
  const depth = (m: Member) => above(m).length;
  return { agent, branches: branches.map((rows) => ({ members: rows.sort((a, b) => depth(a) - depth(b)), memory: sum(rows) })).sort((a, b) => b.memory - a.memory) };
}

/** The branch to end at this limit, or why none. Ending one under a tenth of the limit would cost the agent a helper and change nothing. */
export function chooseBranch(members: Member[], soft: number): Choice {
  const found = scopeBranches(members);
  if (!found) return { spare: "no agent" };
  if (sum(found.agent) > sum(members) / 2) return { spare: "agent" };
  const [heaviest] = found.branches;
  return heaviest && heaviest.memory >= soft / 10 ? { end: heaviest } : { spare: "small" };
}

/** Whether `m` is still the process that was read, and still in this scope. */
export function stillThere(m: Member, dir: string, proc = "/proc"): boolean {
  const stat = readKernelFile(`${proc}/${m.pid}/stat`);
  return !!stat && parseProcess(stat, "").born === m.born && readKernelFile(`${proc}/${m.pid}/cgroup`).endsWith("/" + path.basename(dir));
}

const holdMs = 5_000;

/** Ends a whole branch and returns what was ended. It is stopped from its root down first, so a loop in it cannot start more meanwhile. */
export async function endBranch(branch: Branch, dir: string, graceMs?: number, look = scopeMembers): Promise<Member[]> {
  const signal = (m: Member | undefined, name: NodeJS.Signals) => {
    if (m && stillThere(m, dir)) try { process.kill(m.pid, name); } catch {}
  };
  const held = new Map<number, Member>();
  const same = (m: Member) => held.get(m.pid)?.born === m.born;
  // A program can finish starting another before the stop reaches it, later still when it is slowed. So look until
  // all stood still at one look and the next, which saw everything they had started, found nothing new.
  const hold = async (fresh: Member[]) => {
    for (let still = false, until = Date.now() + holdMs; ; ) {
      for (const m of fresh) { held.set(m.pid, m); signal(m, "SIGSTOP"); }
      const now = await look(dir);
      const ours = (scopeBranches(now)?.branches ?? []).filter((b) => b.members.some(same)).flatMap((b) => b.members);
      fresh = ours.filter((m) => !same(m));
      if ((still && !fresh.length) || Date.now() > until) return;
      still = !fresh.length && now.filter(same).every((m) => m.stopped);
      if (!still) await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  await hold(branch.members);
  const asked = [...held.values()];
  await killProcessTree(asked, graceMs, {
    // Read once, for what ignored SIGTERM. Such a loop went on starting programs, so stop it again before it is killed.
    readTable: async () => { await hold(asked); return look(dir); },
    sendSignal: (pid, name) => {
      signal(held.get(pid), name);
      if (name === "SIGTERM") signal(held.get(pid), "SIGCONT"); // a stopped program takes it only once it goes on
    },
  });
  await killProcessTree([...held.values()].filter((m) => !asked.includes(m)), 0, { readTable: () => look(dir), sendSignal: (pid, name) => signal(held.get(pid), name) });
  return [...held.values()];
}

const plain = (name: string) => name.replace(/[^\w. +_-]/g, "?");

/** What was ended, in words. Names only: arguments can hold secrets. */
export function describeEnded(ended: Member[]): string {
  const byName = new Map<string, number>();
  for (const m of ended) byName.set(m.name, (byName.get(m.name) ?? 0) + m.memory);
  const name = plain([...byName].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "?");
  const used = (sum(ended) / 1024 ** 3).toFixed(2) + " GiB";
  return ended.length === 1 ? `Codecast ended ${name}, which used ${used}` : `Codecast ended ${ended.length} programs that used ${used} together, most of it ${name}`;
}
