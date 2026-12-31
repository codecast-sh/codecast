// A Codex session codecast resumes in a new terminal can leave its old one running: a trigger run's terminal
// (`ct-codex-<trigger>`) carries no session id, so the resume does not find it and opens a second one. All Codex
// terminals of a machine share one background server, and each idle one keeps it scanning: two sessions open twice
// held it at four full cores for hours (Codecast Worker 3, 2026-12-29). So a run's terminal is stamped with its
// session once that is known, and a resume closes the session's other terminals.
import { parkTargetsBeyondAgent } from "./hibernation.js";
import type { ProcRow } from "./processTable.js";
import { isCodecastCreatedTmuxName } from "./resumeCommand.js";
import { argvSessionId } from "./sessionProcessMatcher.js";
import { runTmuxSession } from "./triggerRunFiles.js";

type Tmux = (args: string[]) => Promise<{ stdout: string }>;

/** Its own option, not @codecast_session_id: that one makes a terminal the session's place for messages. */
const RUN_SESSION = "@codecast_run_session_id";
/** How long after its terminal opens a run's session may start and still be that terminal's. */
const RUN_START_MS = 5 * 60_000;

/** When a Codex session began, from its id (UUIDv7: the first 48 bits are the time), or null. */
export function codexSessionStartMs(sessionId: string): number | null {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/i.test(sessionId) ? parseInt(sessionId.replaceAll("-", "").slice(0, 12), 16) : null;
}

/** Note on a trigger run's terminal which session runs in it. A trigger that fires again reuses the name, and an earlier
 *  run's transcript can sync late, so the session must have begun just after this terminal opened. */
export async function stampRunTerminal(taskId: string, sessionId: string, tmux: Tmux): Promise<void> {
  const target = `=${runTmuxSession("codex", taskId)}`;
  const opened = Number((await tmux(["list-panes", "-s", "-t", target, "-F", "#{session_created}"])).stdout.split("\n")[0]) * 1000;
  const began = codexSessionStartMs(sessionId);
  if (!opened || began === null || began < opened - 1000 || began > opened + RUN_START_MS) return;
  await tmux(["set-option", "-q", "-t", target.slice(1), RUN_SESSION, sessionId]);
}

type ClosePlan = { targets: ProcRow[]; complete: boolean; serverPid?: number; roots: number[]; sideSessions: readonly unknown[] };

export interface OldTerminalDeps<P extends ClosePlan = ClosePlan> {
  tmux: Tmux;
  /** Whether a trigger run is still going in this terminal: its scheduler would take the closing for the run's end. */
  runGoesOn: (terminal: string) => boolean;
  agentPid: (panePid: number) => Promise<number | null>;
  processes: () => Promise<ProcRow[]>;
  /** Everything closing the terminal would stop. */
  plan: (terminal: string) => Promise<P>;
  /** Why the screen says the agent is not idle, or null. */
  busy: (screen: string) => string | null;
  /** The text in the input box, or null when no box can be seen. */
  draft: (terminal: string) => Promise<string | null>;
  /** Runs `fn` while nothing else types into the terminal. */
  locked: (terminal: string, fn: () => Promise<void>) => Promise<void>;
  /** After the pane is closed: stop what the checked plan still names, and forget the terminal. */
  closed: (terminal: string, plan: P) => Promise<void>;
  log: (line: string) => void;
}

/** What makes a pane the one that was checked: a terminal opened since under the same name differs in one of these. */
const IDENTITY = ["#{pid}", "#{session_id}", "#{pane_id}", "#{pane_pid}", "#{@codecast_session_id}", `#{${RUN_SESSION}}`];
/** One pane, running, that nobody has open. */
const ALONE = ["#{==:#{session_attached},0}", "#{==:#{session_windows},1}", "#{==:#{window_panes},1}", "#{==:#{pane_dead},0}"];

/** Close this terminal of the session, or say why it has to stay: only codecast's own, idle and empty, is closed. */
async function closeOrKeep<P extends ClosePlan>(terminal: string, sessionId: string, deps: OldTerminalDeps<P>): Promise<string | null> {
  if (deps.runGoesOn(terminal)) return "its trigger run goes on";
  const target = `=${terminal}:`;
  const rows = (await deps.tmux(["list-panes", "-s", "-t", `=${terminal}`, "-F", ["#{session_attached}", "#{pane_dead}", ...IDENTITY].join("|")])).stdout.trim().split("\n");
  if (rows.length !== 1) return "it has more than one pane";
  const [attached, dead, ...identity] = rows[0].split("|");
  const [, , pane, pid, session, run] = identity;
  const panePid = Number(pid);
  if (attached !== "0") return "somebody has it open";
  if (dead !== "0" || !(panePid > 1) || !/^%\d+$/.test(pane)) return "its pane cannot be read";
  if ((session || run) !== sessionId) return "another terminal has its name now";
  const agentPid = await deps.agentPid(panePid);
  if (!agentPid) return "no agent was found in it";
  const plan = await deps.plan(terminal);
  const procs = await deps.processes();
  const agent = procs.find((p) => p.pid === agentPid);
  if (!agent || !plan.complete) return "its processes cannot be read";
  const named = argvSessionId(agent.command);
  if (named && named !== sessionId) return "it runs another session";
  // The run's launch script sits between the pane's shell and the agent.
  const launchers = new Set<number>();
  for (let p = procs.find((r) => r.pid === agent.ppid); p && p.pid !== panePid && launchers.size < 5; p = procs.find((r) => r.pid === p!.ppid)) launchers.add(p.pid);
  const server = plan.serverPid ? { pid: plan.serverPid, panes: plan.roots.filter((root) => root !== plan.serverPid) } : undefined;
  // A command of the agent's that ended since the plan was read is nothing else running.
  const running = plan.targets.filter((t) => procs.some((p) => p.pid === t.pid));
  if (plan.sideSessions.length || parkTargetsBeyondAgent(running, procs, { panePid, agentPid, server }).some((p) => !launchers.has(p.pid))) return "something else runs in it";
  const busy = deps.busy((await deps.tmux(["capture-pane", "-p", "-J", "-t", target, "-S", "-25"])).stdout);
  if (busy) return `it is not idle (${busy})`;
  const draft = await deps.draft(terminal);
  if (draft !== "") return draft === null ? "its input cannot be read" : "it holds unsent text";
  if (deps.runGoesOn(terminal)) return "its trigger run goes on";
  // tmux asks and closes in one step, so nobody can open the terminal, add a pane or take its name in between.
  const same = [...ALONE, ...IDENTITY.map((format, i) => `#{==:${format},${identity[i]}}`)].reduce((a, b) => `#{&&:${a},${b}}`);
  const { stdout } = await deps.tmux(["if-shell", "-F", "-t", target, same, `display-message -p closed ; kill-pane -t ${pane}`, "display-message -p changed"]);
  if (stdout.trim() !== "closed") return "it changed while it was checked";
  await deps.closed(terminal, plan);
  return null;
}

/**
 * Close the terminals `sessionId` ran in before codecast resumed it in `current`. Called once the new one is ready and
 * before the message goes in: both show the session's turns, so after that the old one would read as working. Any doubt
 * leaves a terminal open, and no failure here reaches the resume.
 */
export async function closeOldCodexTerminals<P extends ClosePlan>(sessionId: string, current: string, deps: OldTerminalDeps<P>): Promise<void> {
  try {
    const { stdout } = await deps.tmux(["list-sessions", "-F", `#{session_name}|#{@codecast_session_id}|#{${RUN_SESSION}}`]);
    for (const line of stdout.split("\n")) {
      const [terminal, session, run] = line.split("|");
      if (terminal === current || (session || run) !== sessionId || !isCodecastCreatedTmuxName(terminal)) continue;
      await deps.locked(terminal, async () => {
        const keep = await closeOrKeep(terminal, sessionId, deps);
        deps.log(keep ? `Codex session ${sessionId} also stays open in ${terminal}: ${keep}` : `Closed ${terminal}: Codex session ${sessionId} runs in ${current} now`);
      }).catch((err) => deps.log(`Could not close ${terminal}: ${err instanceof Error ? err.message : String(err)}`));
    }
  } catch (err) {
    deps.log(`Could not look for old terminals of Codex session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
