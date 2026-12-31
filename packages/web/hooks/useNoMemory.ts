// What the store holds about a session without memory (docs/architecture/no-memory.md): the one field, `no_memory`, on the row the
// session is read from. A new-session stub carries it from the composer's switch (setStubNoMemory); a created one from the server's
// row, which sets it at birth and never turns it off, so a fork, a subagent or a spawned session shows it as well.
import { useInboxStore } from "../store/inboxStore";
import { noMemoryMachineNote, noMemoryWords, type NoMemoryWords } from "@codecast/shared/contracts/noMemoryWords";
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

/** The note before the start for the machine a new-session stub will run on (its roster row says nothing of support), or null:
 *  nothing is claimed before the roster has been read live, nor for a machine the roster does not hold. */
export function useNoMemoryMachineNote(stubId: string): string | null {
  const t = useT();
  const name = useInboxStore((s) => {
    if (!s.machineRosterLive) return null;
    const target = (s.sessions[stubId] as any)?.target_device_id as string | undefined;
    const machine = target ? (s.machineRoster as any[]).find((d) => d.device_id === target) : null;
    return machine && machine.settings?.no_memory_launch !== true ? String(machine.display_name || machine.label || machine.device_id) : null;
  });
  return name === null ? null : noMemoryMachineNote({ device_id: name, display_name: name }, t);
}
