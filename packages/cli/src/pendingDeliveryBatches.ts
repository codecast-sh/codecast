import { mapLimit } from "@codecast/shared/async";

export function createPendingDeliveryBatches<T extends { conversation_id: string; human?: boolean }>(deliver: (messages: T[]) => Promise<void>, isHuman: (message: T) => boolean = message => message.human === true) {
  const active = new Set<string>();
  // The newest push for a conversation that was mid-delivery when it arrived.
  // The server pushes the next head as soon as the previous row leaves
  // "pending", before deliver() returns, and the query result does not change
  // again, so a dropped push waited for the 60s poll: a busy session drained
  // one message a minute and a person's message sat behind its worker reports.
  const deferred = new Map<string, T[]>();
  let running = 0;
  const waiting: Array<() => void> = [];
  const takeDeferred = (id: string) => {
    const rows = deferred.get(id);
    deferred.delete(id);
    return rows;
  };
  return async (messages: T[]) => {
    if (!Array.isArray(messages)) return;
    const grouped = new Map<string, T[]>();
    for (const message of messages) {
      const group = grouped.get(message.conversation_id) ?? [];
      group.push(message);
      grouped.set(message.conversation_id, group);
    }
    const groups = [...grouped.entries()].filter(([id, rows]) => {
      if (!active.has(id)) return true;
      deferred.set(id, rows);
      return false;
    });
    groups.sort((a, b) => Number(b[1].some(isHuman)) - Number(a[1].some(isHuman)));
    for (const [id] of groups) active.add(id);
    const results = await mapLimit(groups, 8, async ([id, first]) => {
      if (running >= 8) await new Promise<void>(resolve => waiting.push(resolve));
      else running++;
      try {
        let result: { ok: true } | { ok: false; error: unknown } = { ok: true };
        for (let rows: T[] | undefined = first; rows; rows = takeDeferred(id)) {
          result = await Promise.resolve().then(() => deliver(rows!)).then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
        }
        return result;
      } finally {
        active.delete(id);
        const next = waiting.shift();
        if (next) next();
        else running--;
      }
    });
    const errors = results.flatMap(result => result.ok ? [] : [result.error]);
    if (errors.length) throw new AggregateError(errors, "Pending delivery batches failed");
  };
}
