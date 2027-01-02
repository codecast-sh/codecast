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
import * as path from "node:path";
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

type ResourceAnswer = { accepted?: boolean; background_sessions?: string[]; unattended_sessions?: string[]; ranks?: Record<string, number>; idle_park_requested_at?: number; push_checks?: boolean } | undefined;

/** One server's answer to the resource report, with who gave it and whether that server may drive this machine (rules.ts drivesMachine). */
export type ServerResourceAnswer = { server: string; held: boolean; answer: ResourceAnswer };

/**
 * The answers of every server joined as one, each acting only on what is its own.
 * The daemon parks, reprioritises and backgrounds sessions on what this answer names, so a
 * server's word counts for the sessions the ledger pins to it and for nothing else:
 * - a held (sync-only) server's answer keeps `accepted` and nothing more, since parking or
 *   reprioritising a session is a command it may not give;
 * - an extra server's lists and ranks keep the ids it owns, and its park request is dropped,
 *   because that sweeps every idle session on the machine, not only its own;
 * - the default's park request is the machine's, and its lists keep the ids that no other
 *   server owns.
 * The default's answer comes first.
 */
export function mergeResourceAnswers(answers: ReadonlyArray<ServerResourceAnswer>, ownerOf: OwnerOf): ResourceAnswer {
  const real = answers.filter((a): a is ServerResourceAnswer & { answer: NonNullable<ResourceAnswer> } => !!a.answer);
  if (real.length === 0) return undefined;
  const live = real.filter((a) => !a.held);
  const mine = (a: { server: string }, ids: string[] | undefined) => (ids ?? []).filter((id) => ownerOf(id) === a.server);
  const out: NonNullable<ResourceAnswer> = { accepted: real.some((a) => a.answer.accepted) };
  const background = [...new Set(live.flatMap((a) => mine(a, a.answer.background_sessions)))];
  const unattended = [...new Set(live.flatMap((a) => mine(a, a.answer.unattended_sessions)))];
  if (live.some((a) => a.answer.background_sessions)) out.background_sessions = background;
  if (live.some((a) => a.answer.unattended_sessions)) out.unattended_sessions = unattended;
  if (live.some((a) => a.answer.ranks)) {
    out.ranks = Object.assign({}, ...live.map((a) => Object.fromEntries(Object.entries(a.answer.ranks ?? {}).filter(([id]) => ownerOf(id) === a.server)))) as Record<string, number>;
  }
  const parked = live.filter((a) => a.server === DEFAULT_SERVER).map((a) => a.answer.idle_park_requested_at);
  if (typeof parked[0] === "number") out.idle_park_requested_at = parked[0];
  // Every server that knows the machine must allow it: one that keeps it for its records does not.
  if (real.every((a) => a.answer.push_checks)) out.push_checks = true;
  return out;
}

/** A list of path-keyed items (a repository's state, a project root) as `server` may see it: those whose folder its rules, or the default, put there. */
export function foldersOf<T>(items: readonly T[], folderOf: (item: T) => string | undefined, serverOfFolder: (folder: string) => string, server: string): T[] {
  return items.filter((item) => {
    const folder = folderOf(item);
    return folder !== undefined && serverOfFolder(folder) === server;
  });
}

/** What this machine itself holds about a conversation that a held server's row also claims. */
export type LocalRecord = {
  /** The profile this machine launched the conversation with (or last heard), per client: null for none, undefined for nothing known. */
  profile(client: "claude" | "codex" | "opencode"): { id: string; model?: string } | null | undefined;
  /** Whether a folder is one this machine put on the held server (the ledger's folder for the session, or a rule of the person's that names it). */
  folderIsTheirs(folder: string): boolean;
};

/**
 * A held (sync-only) server's project row as the daemon may read it. The row steers
 * things the daemon does on this machine on its own (a crash revive, the person's own
 * resume): which git remote a checkout's origin is set to and its working tree is
 * pushed to, which repository is cloned, which account and model a process starts
 * on, and which folder it starts in. A server that may not drive this machine names
 * none of them, so:
 * - the remote is never named, so nothing is added, repointed, cloned or pushed;
 * - the profiles and their models are what this machine launched the conversation with
 *   (a Codex thread lives in its profile's home, so they cannot simply go). Where it holds
 *   no record the client is named in `profile_unknown`, which the launch reads as a row that
 *   cannot say (profileShared.ts), so the resume refuses instead of starting on the machine's
 *   login; a record of none stays none;
 * - the folder is kept only when this machine put the session there, and the git root
 *   only when it holds that folder.
 * What stays is the row's effort (a flag word the session's own CLI takes, with no account, model or folder in it) and its execution protocol state.
 */
export function heldProjectInfo<T extends Record<string, any>>(answer: T | null | undefined, local: LocalRecord): T | null | undefined {
  if (!answer) return answer;
  const { cc_account_auto: _auto, ...rest } = answer;
  const claude = local.profile("claude");
  const codex = local.profile("codex");
  const opencode = local.profile("opencode");
  const folder = typeof answer.project_path === "string" && local.folderIsTheirs(answer.project_path) ? answer.project_path : null;
  const root = folder && typeof answer.git_root === "string" && (path.resolve(folder) === path.resolve(answer.git_root) || path.resolve(folder).startsWith(path.resolve(answer.git_root) + path.sep)) ? answer.git_root : null;
  const unknown = (["claude", "codex", "opencode"] as const).filter((client) => local.profile(client) === undefined);
  return {
    ...rest,
    ...(unknown.length > 0 ? { profile_unknown: unknown } : {}),
    cc_account: null,
    git_remote_url: null,
    project_path: folder,
    git_root: root,
    claude_profile: claude?.id ?? null,
    claude_profile_model: claude?.model ?? null,
    codex_profile: codex?.id ?? null,
    codex_profile_model: codex?.model ?? null,
    opencode_profile: opencode?.id ?? null,
    opencode_profile_model: opencode?.model ?? null,
  } as unknown as T;
}
