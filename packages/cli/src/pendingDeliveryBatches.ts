import { mapLimit } from "@codecast/shared/async";

export function createPendingDeliveryBatches<T extends { conversation_id: string; human?: boolean }>(deliver: (messages: T[]) => Promise<void>, isHuman: (message: T) => boolean = message => message.human === true) {
  const active = new Set<string>();
  // The newest rows pushed for a conversation while it was mid-delivery. The
  // daemon's own "injected" write causes that push, so the result does not
  // change again when the delivery ends and no further push comes: the rows
  // are delivered here when it ends, or they wait for the 60s fallback poll
  // (ct-104077). The newest push supersedes older ones; the deliverer claims
  // each message, so a row already delivered is skipped.
  const followUps = new Map<string, T[]>();
  let running = 0;
  const waiting: Array<() => void> = [];
  return async (messages: T[]) => {
    if (!Array.isArray(messages)) return;
    const grouped = new Map<string, T[]>();
    for (const message of messages) {
      const group = grouped.get(message.conversation_id) ?? [];
      group.push(message);
      grouped.set(message.conversation_id, group);
    }
    for (const [id, rows] of grouped) if (active.has(id)) followUps.set(id, rows);
    const groups = [...grouped.entries()].filter(([id]) => !active.has(id));
    groups.sort((a, b) => Number(b[1].some(isHuman)) - Number(a[1].some(isHuman)));
    for (const [id] of groups) active.add(id);
    const results = await mapLimit(groups, 8, async ([id, rows]) => {
      if (running >= 8) await new Promise<void>(resolve => waiting.push(resolve));
      else running++;
      const errors: unknown[] = [];
      try {
        for (let next: T[] | undefined = rows; next; next = followUps.get(id)) {
          followUps.delete(id);
          const batch = next;
          await Promise.resolve().then(() => deliver(batch)).catch(error => { errors.push(error); });
        }
      } finally {
        active.delete(id);
        const next = waiting.shift();
        if (next) next();
        else running--;
      }
      return errors;
    });
    const errors = results.flat();
    if (errors.length) throw new AggregateError(errors, "Pending delivery batches failed");
  };
}
