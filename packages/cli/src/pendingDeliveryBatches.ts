type PendingRow = { conversation_id: string; human?: boolean; retry_count?: number; claimed_at?: number; delivery_disposition_reason?: string };

// An attempt that runs this long is waiting on its own session (a slow terminal, a large resume), so it finishes beside
// the queue and its slot goes to the next message. On a loaded machine eight such attempts held every slot for five
// minutes each, and messages to other sessions waited half an hour for a first try (2027-01-02).
const SLOW_DELIVERY_MS = 20_000;

// All three are on the server's row, so they outlive a daemon restart: a failed attempt counts up, one a restart cut off
// leaves its claim, and a hold (the terminal waits for an answer) leaves only its reason.
const wasTried = (row: PendingRow) => (row.retry_count ?? 0) > 0 || row.claimed_at !== undefined || row.delivery_disposition_reason !== undefined;

export function createPendingDeliveryBatches<T extends PendingRow>(
  deliver: (messages: T[]) => Promise<void>,
  isHuman: (message: T) => boolean = message => message.human === true,
  slowAfterMs = SLOW_DELIVERY_MS,
) {
  const active = new Set<string>();
  // The newest push for a conversation that was mid-delivery when it arrived.
  // The server pushes the next head as soon as the previous row leaves
  // "pending", before deliver() returns, and the query result does not change
  // again, so a dropped push waited for the 60s poll: a busy session drained
  // one message a minute and a person's message sat behind its worker reports.
  const deferred = new Map<string, T[]>();
  // Share the limit across scans. A busy session rejoins the queue after
  // each attempt so it cannot keep a slot through every subscription push.
  const limit = 8;
  type Lane = Map<string, Waiter>;
  type Waiter = { rows: T[]; start: (rows: T[]) => void };
  const direct: Lane = new Map();
  const background: Lane = new Map();
  // Messages tried before. After a restart the oldest come first, and those are the ones that got stuck: they wait
  // behind the untried and hold at most half the slots.
  const again: Lane = new Map();
  const lanes = [direct, background, again];
  const waiterOf = (id: string) => lanes.map(lane => lane.get(id)).find(waiter => waiter !== undefined);
  // A human send can arrive wrapped as a session message.
  const isDirect = (row: T) => row.human ?? isHuman(row);
  const laneFor = (rows: T[]) => !rows.some(row => row.human === true) && rows.some(wasTried) ? again : rows.some(isDirect) ? direct : background;
  type Slot = { lane: Lane; timer: ReturnType<typeof setTimeout>; overdue?: boolean };
  const slots = new Map<string, Slot>();
  // Attempts past slowAfterMs that gave their slot back, as many as there are slots. Past that they keep theirs.
  const slow = new Set<string>();
  // A ninth slot belongs exclusively to a server-stamped human message.
  let reserved: string | undefined;
  let consecutiveDirect = 0;
  let sinceAgain = 0;

  const start = (id: string, lane: Lane) => {
    const waiter = lane.get(id)!;
    lane.delete(id);
    const timer = setTimeout(() => {
      const slot = slots.get(id);
      if (!slot) return;
      slot.overdue = true;
      handOverSlow();
    }, slowAfterMs);
    timer.unref?.();
    slots.set(id, { lane, timer });
    waiter.start(waiter.rows);
  };
  const nextLane = (): Lane | undefined => {
    const againHeld = [...slots.values()].filter(slot => slot.lane === again).length;
    const untried = direct.size + background.size;
    // One turn in eight goes to a retry, and one in eight to triggers and reports, under continuous input.
    if (again.size && againHeld < limit / 2 && (!untried || sinceAgain >= limit - 1)) return again;
    if (!untried) return undefined;
    return direct.size && (!background.size || consecutiveDirect < limit - 1) ? direct : background;
  };
  const fill = () => {
    while (slots.size - (reserved === undefined ? 0 : 1) < limit) {
      const lane = nextLane();
      if (!lane) break;
      if (lane === again) sinceAgain = 0;
      else {
        sinceAgain = again.size ? sinceAgain + 1 : 0;
        consecutiveDirect = lane === direct && background.size ? consecutiveDirect + 1 : 0;
      }
      start(lane.keys().next().value!, lane);
    }
    if (reserved !== undefined || slots.size < limit) return;
    for (const [id, waiter] of direct) {
      if (!waiter.rows.some(row => row.human === true)) continue;
      reserved = id;
      consecutiveDirect++;
      start(id, direct);
      break;
    }
  };
  const leaveSlot = (id: string) => {
    clearTimeout(slots.get(id)?.timer);
    slots.delete(id);
    if (reserved === id) reserved = undefined;
  };
  const handOverSlow = () => {
    for (const [id, slot] of slots) {
      if (slow.size >= limit) break;
      if (!slot.overdue) continue;
      leaveSlot(id);
      slow.add(id);
    }
    fill();
  };
  const takeSlot = (id: string, rows: T[]) => new Promise<T[]>(begin => {
    laneFor(rows).set(id, { rows, start: begin });
    fill();
  });
  const releaseSlot = (id: string) => {
    slow.delete(id);
    leaveSlot(id);
    handOverSlow();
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
      const waiting = waiterOf(id);
      if (waiting) {
        waiting.rows = rows;
        const lane = laneFor(rows);
        if (!lane.has(id)) {
          for (const other of lanes) other.delete(id);
          lane.set(id, waiting);
        }
        fill();
      } else deferred.set(id, rows);
      return false;
    });
    const rank = (rows: T[]) => lanes.indexOf(laneFor(rows));
    groups.sort((a, b) => rank(a[1]) - rank(b[1]));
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
            releaseSlot(id);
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
