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
  /** Whether the launch turns the agent's own notes off, as the table knows it. */
  notesOff: boolean;
};

/** The words for the agent a person picked (a conversation's agent_type, "claude_code" and the like). Only what the table knows:
 *  an agent with no switch is said to have its own notes "not turned off", never to keep any. The table's phrases are whole
 *  sentences, so they read the same in every row and carry no label that could stack a colon or a capital after one. */
export function noMemoryWords(agentType: string | null | undefined, t: NoMemoryTranslate): NoMemoryWords {
  const agent = agentDisplayName(agentType);
  const row = NO_MEMORY_COVERAGE[fromConvexAgentType(agentType)];
  const line = row?.covers
    ? t("{agent}'s own notes are off. Not a sandbox.", { agent })
    : t("{agent}'s own notes are not turned off. Not a sandbox.", { agent });
  const details = [
    t("Codecast shows this session no other session, and shows it to no later one."),
    row?.covers ? t(row.covers) : t("{agent}'s own notes are not turned off.", { agent }),
    ...(row ? [t(row.notCovered)] : []),
    t("This is not a sandbox. The agent can still open old transcripts and notes as files."),
  ];
  return { line, details, notesOff: !!row?.covers };
}

/** A machine as the roster holds it: the heartbeat's settings say whether its daemon can start a session without memory. */
export type NoMemoryMachine = { device_id: string; display_name?: string | null; label?: string | null; settings?: { no_memory_launch?: boolean } | null };

/** The machine a session without memory would be refused on: the roster's row for `deviceId` when the roster has been read live
 *  (a persisted roster is stale and may veto a machine that has since updated) and the row does not report it. Null for any
 *  other case, so nothing is claimed before the roster is live or for a machine it does not hold. One selector for web and phone. */
export function machineLackingNoMemory(roster: readonly NoMemoryMachine[], live: boolean, deviceId: string | null | undefined): NoMemoryMachine | null {
  if (!live || !deviceId) return null;
  const machine = roster.find((d) => d.device_id === deviceId);
  return machine && machine.settings?.no_memory_launch !== true ? machine : null;
}

/** The note before the start, when the machine the session will run on does not report it can start one without memory
 *  (the server refuses such a start: sessionLaunch noMemoryRefusal). Null when the machine does, or none is known. It says what
 *  the machine reports and promises nothing about what the server will answer. A machine with no name is "That machine", never
 *  its raw id. */
export function noMemoryMachineNote(machine: NoMemoryMachine | null | undefined, t: NoMemoryTranslate): string | null {
  if (!machine || machine.settings?.no_memory_launch === true) return null;
  return t("{machine} does not report support for this yet. Update Codecast there.", { machine: machine.display_name || machine.label || t("That machine") });
}
