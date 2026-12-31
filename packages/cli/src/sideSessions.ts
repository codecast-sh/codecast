// The tmux sessions an agent opened for its own long programs: a dev server, a
// worker, a soak. They are the session's, not the agent process's, so what a
// stop does to them depends on whether the session goes on afterwards.
//
// A side session is known by the agent's session id, which tmux copied into its
// environment when the agent's client created it (ensureTmuxCarriesSessionIds).
// A stop that spares one also marks it with the conversation: the session can
// come back under another session id (a rebuild, another agent), or never come
// back at all, and ending it later still has to find what it left.
import { SESSION_ENV_KEYS, tmuxEnvNamesSession } from "./processEnv.js";
import { isCodecastCreatedTmuxName } from "./resumeCommand.js";

/**
 * What a stop means for the session. `continues`: the same session runs again
 * (an account switch, a restart, a resume, a rebuilt pane, a move to another
 * machine), so its side sessions stay up here. `ends`: it is over, and they go
 * with it.
 */
export type SessionFate = "continues" | "ends";

/** Why the server sends a kill_session ahead of the resume or start that continues the same conversation. */
export const CONTINUING_KILL_CAUSES: ReadonlySet<string> = new Set([
  "kill_and_resume", "restart", "repair", "context-recovery", "pane_refused_input",
  "switch_agent", "folder_move", "switch_project", "web:switchProject",
]);

/** Whether a kill_session command ends its session. An unknown cause does, as every kill once did. */
export function fateOfKill(args: { cause?: unknown; switch_agent?: unknown }): SessionFate {
  return args.switch_agent === true || (typeof args.cause === "string" && CONTINUING_KILL_CAUSES.has(args.cause)) ? "continues" : "ends";
}

/** The conversation (or, without one, the session) a spared side session belongs to. */
export const SIDE_OF_OPTION = "@codecast_side_of";

export type SideSession = {
  name: string;
  /** The tmux flags that reach its server: a session name alone finds only the shared one. */
  server: string[];
  /** Each pane's pid and terminal device. */
  panes: Array<{ pid: number; tty?: string }>;
  marked: boolean;
  /** What its programs' TMUX names it by (tmuxSessionKeyOf). */
  key?: string;
};

export type SideOwner = { sessionId?: string | null; conversationId?: string | null };

type Tmux = (args: string[]) => Promise<{ stdout: string }>;

const LIST_FORMAT = `#{socket_path}|#{${SIDE_OF_OPTION}}|#{session_id}|#{session_name}`;

/**
 * Whether the session's own agent created it. tmux copies the id into a session's environment only once the server is
 * told to, so the session an agent started the server with has none: that one is the server's first, and the server's
 * global environment is the agent's.
 */
async function openedBy(sessionId: string, server: string[], name: string, id: string | undefined, tmux: Tmux): Promise<boolean> {
  const own = (await tmux([...server, "show-environment", "-t", `=${name}`])).stdout;
  if (tmuxEnvNamesSession(own, sessionId)) return true;
  if (id !== "$0" || SESSION_ENV_KEYS.some((key) => new RegExp(`^-?${key}\\b`, "m").test(own))) return false;
  return tmuxEnvNamesSession((await tmux([...server, "show-environment", "-g"])).stdout, sessionId);
}

/**
 * The side sessions of `owner` among what `list` returns. `hosts` answers which
 * pids carry another live agent: a tmux session holding one is that agent's
 * home now, and is left out.
 */
export async function findSideSessions(owner: SideOwner, io: {
  tmux: Tmux;
  list: (args: string[]) => Promise<{ stdout: string }>;
  hosts: () => Promise<Set<number>>;
  log?: (message: string) => void;
}): Promise<SideSession[]> {
  const ids = [owner.sessionId, owner.conversationId].filter((id): id is string => !!id);
  if (!ids.length) return [];
  const listing = await io.list(["list-sessions", "-F", LIST_FORMAT]).catch(() => ({ stdout: "" }));
  const out: SideSession[] = [];
  let hosts: Set<number> | undefined;
  for (const line of new Set(listing.stdout.split("\n"))) {
    const [socket, mark, id, ...rest] = line.split("|");
    const name = rest.join("|");
    // A session codecast made is some session's home, never what an agent opened.
    if (!name || isCodecastCreatedTmuxName(name)) continue;
    const server = socket ? ["-S", socket] : [];
    try {
      if (mark ? !ids.includes(mark) : !owner.sessionId || !(await openedBy(owner.sessionId, server, name, id, io.tmux))) continue;
      const panes = (await io.tmux([...server, "list-panes", "-s", "-t", `=${name}:`, "-F", "#{pane_pid} #{pane_tty} #{pid},#{session_id}"])).stdout
        .split("\n").map((row) => row.trim().split(/\s+/)).filter(([pid]) => Number(pid) > 1).map(([pid, tty, key]) => ({ pid: Number(pid), tty, key: key?.replace("$", "") }));
      hosts ??= await io.hosts();
      if (panes.some((p) => hosts!.has(p.pid))) {
        io.log?.(`[SIDE] left tmux session ${name} open: another live session runs in it`);
        continue;
      }
      out.push({ name, server, panes: panes.map(({ pid, tty }) => ({ pid, tty })), marked: !!mark, key: panes[0]?.key });
    } catch { /* gone meanwhile */ }
  }
  return out;
}

/** Record whose a spared side session is, so the end of that conversation finds it. */
export async function markSideSession(side: SideSession, owner: SideOwner, tmux: Tmux): Promise<void> {
  const mark = owner.conversationId || owner.sessionId;
  if (!side.marked && mark) await tmux([...side.server, "set-option", "-t", `=${side.name}:`, SIDE_OF_OPTION, mark]);
}

export async function closeSideSession(side: SideSession, tmux: Tmux): Promise<void> {
  await tmux([...side.server, "kill-session", "-t", `=${side.name}`]);
}

/** For the log: the tmux session and the programs' pids. */
export const describeSide = (side: SideSession): string => `${side.name} (pid ${side.panes.map((p) => p.pid).join(", ") || "none"})`;
