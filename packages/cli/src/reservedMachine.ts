// What a start says when the machine it goes to is kept for one job (devices.reserved_for), and the reason that lets it.

/** Why a run may go to a machine reserved for one job. An environment variable, so a script can carry it before every machine has a cast that asks. */
export const RESERVED_WHY = "CAST_RUN_RESERVED";

/** The reason given for this command, or undefined: a blank one is none. */
export const reservedReason = (): string | undefined => process.env[RESERVED_WHY]?.trim() || undefined;

/**
 * What `cast flow run` says before a run starts on `machine`, or null when it is open to any work. It refuses nothing:
 * scheduled starts that name such a machine carry no reason yet.
 */
export function flowReservedNote(machine: { name: string; reserved_for?: string | null }, why = reservedReason()): string | null {
  const job = machine.reserved_for?.trim();
  if (!job) return null;
  if (why) return `note: ${machine.name} is reserved for one job (${job}); this run goes there because: ${why}`;
  return `note: ${machine.name} is reserved for one job (${job}). Unless this run is part of it, place it on another machine with --device. If it is, say why: ${RESERVED_WHY}="<why>" cast flow run …`;
}
