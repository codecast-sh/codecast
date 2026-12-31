// What the store holds about a session without memory (docs/architecture/no-memory.md): the one field, `no_memory`, on the row the
// session is read from. A new-session stub carries it from the composer's switch (setStubNoMemory); a created one from the server's
// row, which sets it at birth and never turns it off, so a fork, a subagent or a spawned session shows it as well.
import { useInboxStore } from "../store/inboxStore";
import { machineLackingNoMemory, noMemoryMachineNote, noMemoryWords, type NoMemoryMachine, type NoMemoryWords } from "@codecast/shared/contracts/noMemoryWords";
import { useT } from "./useI18n";

/** The session's agent when it runs without memory, else null. Reads primitives, so a heartbeat on the row never wakes the reader. */
export function useNoMemoryAgent(id: string | null | undefined): { agentType: string } | null {
  const agentType = useInboxStore((s) => {
    const row = id ? ((s.sessions[id] as any) ?? (s.conversations[id] as any)) : null;
    const conv = id ? (s.conversations[id] as any) : null;
    return row?.no_memory === true || conv?.no_memory === true ? String(row?.agent_type ?? conv?.agent_type ?? "claude") : null;
  });
  return agentType === null ? null : { agentType };
}

/** The words for an agent, in the active language. */
export function useNoMemoryWords(agentType: string | null | undefined): NoMemoryWords {
  const t = useT();
  return noMemoryWords(agentType, t);
}

/** The note before the start for the machine a session will run on (web: the stub's target, phone: the sheet's), or null. One hook
 *  for both: nothing is said before the roster has been read live (a persisted roster is stale), nor for a machine it does not hold. */
export function useNoMemoryMachineNote(deviceId: string | null | undefined): string | null {
  const t = useT();
  const machine = useInboxStore((s) => machineLackingNoMemory(s.machineRoster as NoMemoryMachine[], s.machineRosterLive, deviceId));
  return noMemoryMachineNote(machine, t);
}
