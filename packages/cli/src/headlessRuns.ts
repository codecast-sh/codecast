// Headless agent runs (`codex exec`, `claude -p`) and the inbox.
//
// A headless run has no composer: nobody can type into it, and whatever
// started it reads its output. So it is never an inbox card, whether or not
// the daemon could name the session that started it (a detached run whose
// process is gone names nobody). ONE rule for every client's create path, and
// for the repair of the rows created before the rule existed.

import * as fs from "node:fs";
import * as path from "node:path";
import { extractCodexSessionMetadata, isCodexProgramLaunch } from "./codexSessionMeta.js";
import { headlessAgentOfCommand } from "./sessionProcessMatcher.js";
import { extractParentUuid } from "./parser.js";

/** The conversation a headless run inherited, from its `ps eww -o command=`
 *  line (the command, then the process's environment). A session's Bash passes
 *  CODECAST_CONVERSATION_ID to everything it starts, and the variable survives
 *  `nohup … &`, where the run's parent process becomes init and the ancestor
 *  walk finds nobody. Only a headless run is read: an interactive session the
 *  daemon launched carries its OWN conversation in that variable. The last
 *  match wins, because the environment follows the arguments and a prompt in
 *  the arguments can quote the variable's name. */
export function inheritedConversationOfHeadless(commandWithEnv: string): string | null {
  if (!headlessAgentOfCommand(commandWithEnv)) return null;
  const matches = [...commandWithEnv.matchAll(/(?:^|\s)CODECAST_CONVERSATION_ID=([A-Za-z0-9]+)(?=\s|$)/g)];
  return matches.length ? matches[matches.length - 1][1] : null;
}

/** Whether a fresh headless run is created outside the inbox (a subagent row,
 *  with or without a parent). A trigger's run keeps the placement its schedule
 *  gives it, and a fork, plan handoff or agent-team teammate keeps its own
 *  link: none of those is a loose run. */
export function headlessRunStaysOutOfInbox(run: {
  headless: boolean;
  triggerRun?: boolean;
  forkOrHandoff?: boolean;
  teammate?: boolean;
}): boolean {
  return run.headless && !run.triggerRun && !run.forkOrHandoff && !run.teammate;
}

const REPAIR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// A mark can fail for good (a session its owner deleted), so the repair stops
// asking after this many starts rather than repeating on every one.
const REPAIR_MAX_STARTS = 3;

function* transcriptsUnder(dir: string, since: number): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* transcriptsUnder(full, since);
    else if (entry.name.endsWith(".jsonl")) {
      try {
        if (fs.statSync(full).mtimeMs >= since) yield full;
      } catch {}
    }
  }
}

type RepairMarker = { done?: boolean; starts?: number; marked?: number; ts?: number };

function readRepairMarker(file: string): RepairMarker {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as RepairMarker;
  } catch {
    return {};
  }
}

/** Once per machine: mark the headless runs that became top-level inbox
 *  cards before the rule above covered them. `leakedRunId` names the session
 *  a transcript is for when it is such a run, and only runs this machine has a
 *  conversation for are marked. `mark` is the server's own create call, which
 *  on an existing row sets the subagent flag (clearing a fork point no stored
 *  message holds) and touches nothing else. A start where a mark failed runs
 *  again on the next start, up to REPAIR_MAX_STARTS. Returns how many rows it
 *  marked. */
export async function repairLeakedHeadlessRuns(opts: {
  sessionsDir: string;
  markerFile: string;
  conversations: Record<string, string>;
  leakedRunId: (file: string) => string | null | undefined;
  mark: (sessionId: string) => Promise<void>;
  now?: number;
}): Promise<number> {
  const before = readRepairMarker(opts.markerFile);
  if (before.done) return 0;
  const now = opts.now ?? Date.now();
  let marked = 0;
  let failed = 0;
  for (const file of transcriptsUnder(opts.sessionsDir, now - REPAIR_WINDOW_MS)) {
    // A yield per file: a boot-time walk must not starve the event loop.
    await new Promise((resolve) => setImmediate(resolve));
    let id: string | null | undefined;
    try {
      id = opts.leakedRunId(file);
    } catch {
      continue;
    }
    if (!id || !opts.conversations[id]) continue;
    try {
      await opts.mark(id);
      marked++;
    } catch {
      failed++;
    }
  }
  const starts = (before.starts ?? 0) + 1;
  try {
    fs.mkdirSync(path.dirname(opts.markerFile), { recursive: true });
    fs.writeFileSync(opts.markerFile, JSON.stringify({ done: failed === 0 || starts >= REPAIR_MAX_STARTS, starts, marked, ts: now } satisfies RepairMarker));
  } catch {}
  return marked;
}

/** The `codex exec` runs, from each rollout's head. */
export function repairLeakedHeadlessCodexRuns(opts: {
  sessionsDir: string;
  markerFile: string;
  conversations: Record<string, string>;
  readHead: (file: string) => string;
  mark: (sessionId: string) => Promise<void>;
  now?: number;
}): Promise<number> {
  const { readHead, ...rest } = opts;
  return repairLeakedHeadlessRuns({
    ...rest,
    leakedRunId: (file) => {
      const metadata = extractCodexSessionMetadata(readHead(file));
      return metadata?.id && isCodexProgramLaunch(metadata) ? metadata.id : null;
    },
  });
}

/** The session a Claude transcript is for when it is a loose `claude -p` run
 *  nobody ever spoke in: a fresh session (no lineage out of the file), every
 *  turn sent by a program (sdk-cli; a person's reply resumes it at a terminal,
 *  entrypoint cli), and no agent-team or subagent stamp. Daemons before
 *  ct-106659 read the SessionStart hook's attachment as these runs' fork point
 *  and made each an inbox card. */
export function leakedHeadlessClaudeRun(content: string): string | null {
  let sessionId: string | null = null;
  let sawPrompt = false;
  for (const line of content.split("\n")) {
    if (!line.includes('"type":"user"')) continue;
    let entry: { type?: string; entrypoint?: string; sessionId?: string; isSidechain?: boolean; teamName?: string };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== "user") continue;
    if (entry.entrypoint !== "sdk-cli" || entry.isSidechain || entry.teamName) return null;
    if (!sawPrompt) sessionId = entry.sessionId ?? null;
    sawPrompt = true;
  }
  if (!sawPrompt || !sessionId || extractParentUuid(content)) return null;
  return sessionId;
}

/** The daemon's start: both repairs, in the background, each logging what it
 *  marked. A Claude run past 1 MB did real work and is left as it is. */
export function repairLeakedHeadlessRunsOnStart(opts: {
  home: string;
  repairsDir: string;
  conversations: Record<string, string>;
  readCodexHead: (file: string) => string;
  mark: (sessionId: string, agentType: "codex" | "claude_code") => Promise<void>;
  log: (line: string) => void;
}): void {
  const report = (name: string) => (run: Promise<number>) => run.then(
    (marked) => { if (marked) opts.log(`Marked ${marked} headless ${name} run(s) that had surfaced as inbox cards`); },
    (err) => opts.log(`Failed to repair headless ${name} runs: ${err instanceof Error ? err.message : String(err)}`),
  );
  report("Codex")(repairLeakedHeadlessCodexRuns({
    sessionsDir: path.join(opts.home, ".codex", "sessions"),
    markerFile: path.join(opts.repairsDir, "headless-codex-runs.json"),
    conversations: opts.conversations,
    readHead: opts.readCodexHead,
    mark: (id) => opts.mark(id, "codex"),
  }));
  report("Claude")(repairLeakedHeadlessRuns({
    sessionsDir: path.join(opts.home, ".claude", "projects"),
    markerFile: path.join(opts.repairsDir, "headless-claude-runs.json"),
    conversations: opts.conversations,
    // A transcript is named for its session: one this machine never synced
    // is skipped before any read.
    leakedRunId: (file) => {
      if (!opts.conversations[path.basename(file, ".jsonl")]) return null;
      return fs.statSync(file).size <= 1024 * 1024 ? leakedHeadlessClaudeRun(fs.readFileSync(file, "utf8")) : null;
    },
    mark: (id) => opts.mark(id, "claude_code"),
  }));
}
