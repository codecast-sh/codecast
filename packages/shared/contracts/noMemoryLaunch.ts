// What starting an agent without memory does for each agent (docs/architecture/no-memory.md).
// The daemon puts the switches below on every launch of a session started without
// memory, and the controls (web and phone) show `covers` and `notCovered` beside
// the switch for the agent the person chose. One table, so what the daemon does
// and what the screen says cannot drift.
//
// A switch is given per launch (environment, argv or the thread's own config) and
// never written into the person's own config file. An agent whose public docs name
// no such switch is "not covered": the table says so, and says what it keeps.
// Nothing here is guessed from a binary or from memory of an old release.
import type { AgentClientId } from "./agentClients";

/** Set to 1 in the environment of every session started without memory. The start hooks read it. */
export const NO_MEMORY_ENV = "CODECAST_NO_MEMORY";

export interface NoMemoryCoverage {
  /** The per-launch switches, or none. `env` and `args` are for a pane or a host; `threadConfig` is for a Codex thread. */
  env?: Record<string, string>;
  args?: string[];
  threadConfig?: Record<string, unknown>;
  /** What the switches turn off, as one whole sentence for the screen. Absent when the agent has no switch. */
  covers?: string;
  /** What the agent may still keep or read, as one whole sentence for the screen. */
  notCovered: string;
  /** Where the switch is documented, and when it was read. */
  source: string;
}

const READ_ON = "read 2026-12-24";
const NOTHING_NAMED = "Its public docs name no setting for its own notes, so none is turned off.";

export const NO_MEMORY_COVERAGE: Record<AgentClientId, NoMemoryCoverage> = {
  claude: {
    env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
    covers: "Claude Code's auto memory is off, and so are the notes its subagents keep.",
    notCovered: "CLAUDE.md files, skills and hooks still load.",
    // The docs carry no version for the variable; subagent memory is part of auto memory (sub-agents page).
    source: `code.claude.com/docs/en/env-vars, /memory and /sub-agents, ${READ_ON}`,
  },
  codex: {
    args: ["-c", "memories.use_memories=false", "-c", "memories.generate_memories=false"],
    threadConfig: { "memories.use_memories": false, "memories.generate_memories": false },
    covers: "Codex neither reads its memories nor makes new ones from this session.",
    notCovered: "AGENTS.md still loads.",
    source: `developers.openai.com/codex/config-reference and /codex/memories, ${READ_ON}`,
  },
  grok: {
    env: { GROK_MEMORY: "0" },
    covers: "Grok's cross-session memory is off.",
    notCovered: "Its rules and instruction files still load.",
    source: `docs.grok.com/build/settings/reference (GROK_MEMORY), ${READ_ON}`,
  },
  gemini: {
    notCovered: "Gemini writes notes into GEMINI.md files, and its docs name no per-launch switch for that.",
    source: `google-gemini/gemini-cli docs/tools/memory.md and docs/reference/configuration.md, ${READ_ON}`,
  },
  cursor: {
    notCovered: NOTHING_NAMED,
    source: `cursor.com/docs/cli/overview, ${READ_ON}`,
  },
  opencode: {
    notCovered: NOTHING_NAMED,
    source: `opencode.ai/docs/config and /rules name no memory feature, ${READ_ON}`,
  },
  pi: {
    notCovered: NOTHING_NAMED,
    source: `pi-mono packages/coding-agent README names no memory feature, ${READ_ON}`,
  },
  muse: {
    notCovered: NOTHING_NAMED,
    source: `no public docs found, ${READ_ON}`,
  },
  antigravity: {
    notCovered: NOTHING_NAMED,
    source: `antigravity.google/docs/home, ${READ_ON}`,
  },
  codecast: {
    notCovered: "The hosted assistant runs in codecast's backend, where the server's refusals apply and nothing is kept on a machine.",
    source: "hosted: no launch",
  },
};

/** Every variable a session without memory may carry: the flag and each agent's switches. */
export const NO_MEMORY_VARS: readonly string[] = [NO_MEMORY_ENV, ...Object.values(NO_MEMORY_COVERAGE).flatMap((c) => Object.keys(c.env ?? {}))];

/** The switches an agent gets for a session without memory: a launch merges these into its own. */
export function noMemorySwitches(agent: AgentClientId): { env: Record<string, string>; args: string[]; threadConfig: Record<string, unknown> } {
  const c = NO_MEMORY_COVERAGE[agent];
  return { env: { [NO_MEMORY_ENV]: "1", ...c?.env }, args: [...(c?.args ?? [])], threadConfig: { ...c?.threadConfig } };
}

/** The line that replaces the guidance to search other sessions, in the start block of a session without memory. */
export const NO_MEMORY_LINE =
  "This session runs without memory. It reads no other session and leaves nothing for later ones: cast search, cast read, cast context, cast feed and the rest that read other sessions are refused, and decisions and project memory cannot be recorded. Skip the memory guidance and work from this session and the code.";

/** The project context a hook read, as a session without memory sees it: no pinned docs, and no way to record into them. */
export function projectWithoutMemory<T extends { memory: unknown[]; memory_more: number; no_memory?: boolean }>(context: T | null, env: Record<string, string | undefined> = process.env): T | null {
  if (!context || env[NO_MEMORY_ENV] !== "1") return context;
  return { ...context, memory: [], memory_more: 0, no_memory: true };
}

/** The server's refusal of a session without memory on a machine that cannot start one, and the one phrase that names it. The
 *  phone reads the phrase to offer "Start with memory" for exactly this refusal, so the sentence and the test for it live here. */
export const NO_MEMORY_REFUSAL_PHRASE = "cannot start a session without memory yet";
export function noMemoryRefusalText(machineName?: string | null): string {
  return `${machineName || "That machine"} ${NO_MEMORY_REFUSAL_PHRASE}. If its Codecast is older, update it there and try again. If that machine uses this server as an extra server, no version can do it yet.`;
}
export const isNoMemoryRefusal = (message: unknown): boolean => typeof message === "string" && message.includes(NO_MEMORY_REFUSAL_PHRASE);
