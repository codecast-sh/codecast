// What one server may see of this machine.
//
// A server learns about a machine from what the daemon reports: its resource
// snapshot, its sync backlog, the folders and repositories it works in. With
// one server that is all the machine's work. With several, each server gets
// the machine's own facts (CPU, memory, version) and only its own sessions'
// work, decided by the ledger (ledger.ts): a row about a session pinned to
// another server is left out, and so is anything else that names a folder or
// a repository without a session to settle whose it is.
//
// Pure functions over plain values, so each rule has a test that names it.

import type { MachineResourceSnapshot, ResourceGroup, ResourceProcess } from "@codecast/shared/contracts";
import { DEFAULT_SERVER } from "./rules.js";

/** The server a session id (or a conversation id) is pinned to. */
export type OwnerOf = (id: string) => string;

/**
 * The resource snapshot as `server` may see it: the machine's sample whole,
 * the processes of its own sessions (and, on the default server, the machine's
 * unattributed ones, as before), the groups counted again from those, and the
 * waiting typecheck asks of its own conversations.
 */
export function filterResourceSnapshot(snapshot: MachineResourceSnapshot, ownerOf: OwnerOf, server: string): MachineResourceSnapshot {
  const processes: ResourceProcess[] = [];
  for (const p of snapshot.processes) {
    if (p.sessionId === undefined) {
      if (server === DEFAULT_SERVER) processes.push(p);
      continue;
    }
    if (ownerOf(p.sessionId) !== server) continue;
    const shared = p.sharedSessionIds?.filter((id) => ownerOf(id) === server);
    const { sharedSessionIds: _drop, ...rest } = p;
    processes.push(shared && shared.length > 0 ? { ...rest, sharedSessionIds: shared } : rest);
  }
  const groups = new Map<ResourceGroup["kind"], ResourceGroup>();
  for (const p of processes) {
    const g = groups.get(p.kind) ?? { kind: p.kind, cpu: 0, rss: 0, processCount: 0 };
    g.cpu += p.cpu;
    g.rss += p.rss;
    g.processCount += 1;
    groups.set(p.kind, g);
  }
  const waitingJobs = snapshot.waitingJobs?.filter((j) => (j.conversationId ? ownerOf(j.conversationId) : DEFAULT_SERVER) === server);
  const { waitingJobs: _jobs, ...bare } = snapshot;
  return {
    ...bare,
    processes,
    groups: [...groups.values()],
    omittedProcessCount: server === DEFAULT_SERVER ? snapshot.omittedProcessCount : 0,
    ...(waitingJobs && waitingJobs.length > 0 ? { waitingJobs } : {}),
  };
}

type ResourceAnswer = { accepted?: boolean; background_sessions?: string[]; unattended_sessions?: string[]; ranks?: Record<string, number>; idle_park_requested_at?: number } | undefined;

/** The answers of every server joined as one: the machine acts on what any server asked of it. The default's answer comes first. */
export function mergeResourceAnswers(answers: ReadonlyArray<ResourceAnswer>): ResourceAnswer {
  const real = answers.filter((a): a is NonNullable<ResourceAnswer> => !!a);
  if (real.length === 0) return undefined;
  const union = (pick: (a: NonNullable<ResourceAnswer>) => string[] | undefined) => [...new Set(real.flatMap((a) => pick(a) ?? []))];
  const out: NonNullable<ResourceAnswer> = { accepted: real.some((a) => a.accepted) };
  const background = union((a) => a.background_sessions);
  const unattended = union((a) => a.unattended_sessions);
  if (background.length > 0 || real.some((a) => a.background_sessions)) out.background_sessions = background;
  if (unattended.length > 0 || real.some((a) => a.unattended_sessions)) out.unattended_sessions = unattended;
  const ranks = Object.assign({}, ...real.map((a) => a.ranks ?? {})) as Record<string, number>;
  if (real.some((a) => a.ranks)) out.ranks = ranks;
  const parked = real.map((a) => a.idle_park_requested_at).filter((n): n is number => typeof n === "number");
  if (parked.length > 0) out.idle_park_requested_at = Math.max(...parked);
  return out;
}

/** A list of path-keyed items (a repository's state, a project root) as `server` may see it: those whose folder its rules, or the default, put there. */
export function foldersOf<T>(items: readonly T[], folderOf: (item: T) => string | undefined, serverOfFolder: (folder: string) => string, server: string): T[] {
  return items.filter((item) => {
    const folder = folderOf(item);
    return folder !== undefined && serverOfFolder(folder) === server;
  });
}
