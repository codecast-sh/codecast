// An agent files and raises tasks at medium unless it can say why more
// (PRIORITIES_CONTEXT): high when a person said the work comes first, urgent
// when people are broken in production now. The why is the person's words or
// who is broken, and it rides on the task as a note so anyone can check it.

const RANK: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3, urgent: 4 };

/** The note the task carries for a high or urgent an agent set, or null when none is needed (or no priority is set). */
export function agentPriorityNote(
  write: { agent: boolean; from?: string; to?: string; reason?: string },
): string | null {
  if (!write.to || !write.agent || (RANK[write.to] ?? 0) < RANK.high) return null;
  if (write.from !== undefined && (RANK[write.from] ?? 0) >= (RANK[write.to] ?? 0)) return null;
  const reason = write.reason?.trim();
  if (!reason) {
    throw new Error(
      `An agent sets ${write.to} only with a reason: high when a person said this work comes first, urgent when people are broken in production now. ` +
        `Pass --because "<their words>" or --because "<who is broken>", or leave it at medium: the priorities pass raises a task when one of the person's priorities needs it.`,
    );
  }
  return `Priority ${write.to} because: ${reason}`;
}
