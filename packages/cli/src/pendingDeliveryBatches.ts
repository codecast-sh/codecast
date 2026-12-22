export function createPendingDeliveryBatches<T extends { conversation_id: string; human?: boolean }>(deliver: (messages: T[]) => Promise<void>, isHuman: (message: T) => boolean = message => message.human === true) {
  const active = new Set<string>();
  // The newest push for a conversation that was mid-delivery when it arrived.
  // The server pushes the next head as soon as the previous row leaves
  // "pending", before deliver() returns, and the query result does not change
  // again, so a dropped push waited for the 60s poll: a busy session drained
  // one message a minute and a person's message sat behind its worker reports.
  const deferred = new Map<string, T[]>();
  let running = 0;
  // Share the limit across scans. A busy session rejoins the queue after
  // each attempt so it cannot keep a slot through every subscription push.
  const limit = 8;
  type Waiter = { rows: T[]; start: (rows: T[]) => void };
  const direct = new Map<string, Waiter>();
  const background = new Map<string, Waiter>();
  const lane = (rows: T[]) => rows.some(isHuman) ? direct : background;
  let consecutiveDirect = 0;
  const takeSlot = async (id: string, rows: T[]) => {
    if (running < limit) {
      running++;
      return rows;
    }
    return new Promise<T[]>(start => lane(rows).set(id, { rows, start }));
  };
  const releaseSlot = () => {
    // Reserve one turn in eight for triggers and reports under continuous input.
    const queue = direct.size && (!background.size || consecutiveDirect < limit - 1) ? direct : background;
    const next = queue.entries().next();
    if (next.done) {
      running--;
      consecutiveDirect = 0;
      return;
    }
    const [id, waiter] = next.value;
    queue.delete(id);
    consecutiveDirect = queue === direct && background.size ? consecutiveDirect + 1 : 0;
    waiter.start(waiter.rows);
  };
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
      // Before a slot opens we can replace a stale head outright. Once
      // delivery starts, only the next attempt may use the new head.
      const waiting = direct.get(id) ?? background.get(id);
      if (waiting) {
        waiting.rows = rows;
        const queue = lane(rows);
        if (!queue.has(id)) {
          (queue === direct ? background : direct).delete(id);
          queue.set(id, waiting);
        }
      } else deferred.set(id, rows);
      return false;
    });
    groups.sort((a, b) => Number(b[1].some(isHuman)) - Number(a[1].some(isHuman)));
    for (const [id] of groups) active.add(id);
    const results = await Promise.all(groups.map(async ([id, first]) => {
      try {
        let result: { ok: true } | { ok: false; error: unknown } = { ok: true };
        for (let rows: T[] | undefined = first; rows; rows = takeDeferred(id)) {
          const current = await takeSlot(id, rows);
          try {
            await deliver(current);
            result = { ok: true };
          } catch (error) {
            result = { ok: false, error };
          } finally {
            releaseSlot();
          }
        }
        return result;
      } finally {
        active.delete(id);
      }
    }));
    const errors = results.flatMap(result => result.ok ? [] : [result.error]);
    if (errors.length) throw new AggregateError(errors, "Pending delivery batches failed");
  };
}
