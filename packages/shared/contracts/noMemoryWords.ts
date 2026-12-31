// What the No memory switch says (web composer, phone sheet) and what its mark on a session says. The facts are the daemon's own
// table (NO_MEMORY_COVERAGE), so the screen cannot drift from what a launch does. `t` is the caller's translator (useT on the
// web, useI18n on the phone). The table's own phrases are answered in the zh-CN `noMemory` catalog, keyed by the exact English
// phrase, and noMemoryWords.test.ts fails on a phrase that has none.
import { agentDisplayName, fromConvexAgentType } from "./agentClients";
import { NO_MEMORY_COVERAGE } from "./noMemoryLaunch";

export type NoMemoryTranslate = (message: string, vars?: Record<string, string | number>) => string;

export type NoMemoryWords = {
  /** The one line beside the switch while it is on: what is turned off for this agent, and that it is not a sandbox. */
  line: string;
  /** The full text, opened on demand: one sentence each, in the order read. */
  details: string[];
};

const plain = (phrase: string) => phrase.replace(/[.\u3002]$/, "");

/** The words for the agent a person picked (a conversation's agent_type, "claude_code" and the like). */
export function noMemoryWords(agentType: string | null | undefined, t: NoMemoryTranslate): NoMemoryWords {
  const agent = agentDisplayName(agentType);
  const row = NO_MEMORY_COVERAGE[fromConvexAgentType(agentType)];
  const line = row?.covers
    ? t("{agent} memory is off. Not a sandbox.", { agent })
    : t("{agent} keeps its own notes. Not a sandbox.", { agent });
  const covered = row?.covers
    ? t("Covered: {what}.", { what: plain(t(row.covers)) })
    : t("Covered: none. {agent} keeps its own notes.", { agent });
  const details = [
    t("This session reads no other session and leaves nothing for later ones."),
    covered,
    ...(row ? [t("Not covered: {what}.", { what: plain(t(row.notCovered)) })] : []),
    t("Not a sandbox: the agent can still open old transcripts and notes as files."),
  ];
  return { line, details };
}

/** A machine as the roster holds it: the heartbeat's settings say whether its daemon can start a session without memory. */
export type NoMemoryMachine = { device_id: string; display_name?: string | null; label?: string | null; settings?: { no_memory_launch?: boolean } | null };

/** The note before the start, when the machine the session will run on does not report it can start one without memory
 *  (the server refuses such a start: sessionLaunch noMemoryRefusal). Null when the machine does, or none is known. It says what
 *  the machine reports and promises nothing about what the server will answer. */
export function noMemoryMachineNote(machine: NoMemoryMachine | null | undefined, t: NoMemoryTranslate): string | null {
  if (!machine || machine.settings?.no_memory_launch === true) return null;
  const name = machine.display_name || machine.label || machine.device_id;
  return t("{machine} does not report support for this yet. Update Codecast there.", { machine: name });
}
