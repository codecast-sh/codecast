// Which turns ended in a pass, read the same by the thread (web lib/passRuns)
// and the settle classifier (convex idleSummary). Imported by path and kept out
// of the contracts barrel: it carries the cast command parser, which the CLI's
// boot must not load.
import { mayDraw } from "./cleanThreadRows";
import { isPassRow, noteBeforePass, saysNothingToPerson } from "./passReply";

/** One transcript row, as far as a passed turn's bounds depend on it. */
export type PassRow =
  /** Draws nothing and opens no turn: a tool result, noise. */
  | { kind: "quiet" }
  /** Whatever the agent owes an answer in words. */
  | { kind: "person" }
  /** A machine's message. `keep`: the person should see it whatever the agent says. */
  | { kind: "wake"; keep?: boolean }
  /** The agent: `says` words, `works` (its turn goes on), or puts a `card` in front of the person. */
  | { kind: "agent"; says: boolean; works: boolean; card?: boolean }
  | { kind: "pass" };

type StoredResult = { tool_use_id: string; content?: string };
type StoredToolCall = { id: string; name: string; input: string };

/** Each tool call's output by the call's id, from the rows that carry them. */
export function toolOutputsOf(rows: readonly { tool_results?: readonly unknown[] | null }[]): (id: string) => StoredResult | undefined {
  const byId = new Map<string, StoredResult>();
  for (const row of rows) for (const r of (row.tool_results ?? []) as StoredResult[]) byId.set(r.tool_use_id, r);
  return (id) => byId.get(id);
}

/** An assistant row, read the same by the thread and by the settle check. `text` is what the row says once its tags are off. */
export function agentPassRow(
  text: string,
  row: { tool_calls?: readonly unknown[] | null; images?: readonly unknown[] | null; thinking?: string | null },
  outputOf: (id: string) => StoredResult | undefined,
): PassRow {
  const calls = (row.tool_calls ?? []) as StoredToolCall[];
  if (isPassRow(text, row) || (noteBeforePass(text) && !calls.length && !row.images?.length)) return { kind: "pass" };
  if (!text && !calls.length && !row.images?.length && !row.thinking) return { kind: "quiet" };
  // A card that waits on the person (its output can be what draws it), or words or pictures sent to them.
  const card = !!row.images?.length || calls.some((tc) => mayDraw(tc, outputOf(tc.id)));
  return { kind: "agent", says: !!text && !saysNothingToPerson(text), works: !!calls.length, card };
}

export type PassedTurn = {
  /** The row of the `[pass]`. */
  pass: number;
  /** The machine messages the turn answers; none when nothing above the pass opened it. */
  wakes: number[];
  /** Every row of the turn but quiet ones, the wakes and the pass included. */
  rows: number[];
  /** Nothing in it is for the person. When false only the pass itself says nothing. */
  whole: boolean;
  /** Follows another whole passed turn with nothing between them. */
  joins: boolean;
};

/** The turns that ended in a pass, over rows oldest first. */
export function passedTurns(rows: readonly PassRow[]): PassedTurn[] {
  const out: PassedTurn[] = [];
  let turn: { rows: number[]; wakes: number[]; started: boolean; owed: boolean; spoke: boolean; seen: boolean } | null = null;
  let joins = false;
  // Whether the person still waits for the agent's words, or the agent for
  // its own work, when the next row comes. What it says then may be for them,
  // though a machine's message landed first.
  let open = false;

  rows.forEach((row, i) => {
    if (row.kind === "quiet") return;
    if (row.kind === "person") {
      turn = null;
      joins = false;
      open = true;
      return;
    }
    if (row.kind === "wake") {
      // Wakes that land together, or while the agent works on one, are one turn.
      if (!turn || (turn.started && !open)) {
        // The turn before this one was not passed on.
        if (turn) joins = false;
        turn = { rows: [], wakes: [], started: false, owed: open, spoke: false, seen: false };
      }
      turn.rows.push(i);
      turn.wakes.push(i);
      turn.seen ||= !!row.keep;
      return;
    }
    if (row.kind === "agent") {
      open = row.works || !row.says;
      if (!turn) { joins = false; return; }
      turn.started = true;
      turn.spoke ||= row.says;
      turn.seen ||= !!row.card;
      turn.rows.push(i);
      return;
    }
    const whole: boolean = !!turn && !turn.seen && !(turn.owed && turn.spoke);
    out.push({ pass: i, wakes: turn?.wakes ?? [], rows: [...(turn?.rows ?? []), i], whole, joins: whole && joins });
    joins = whole;
    turn = null;
    open = false;
  });
  return out;
}
