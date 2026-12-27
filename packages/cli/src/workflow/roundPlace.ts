// A fan-out that takes one place in a machine slot for its whole round (`machine_slot=` on the fan-out): a change run's
// typecheck, Local CI and review together load a machine, so each machine runs as many rounds at once as it says
// (`change_checks`, machineCaps.ts), and further runs wait in line before theirs. Between rounds a run holds nothing.
import { SLOT_RANK } from "../lockFile.js";
import { takeMachineSlot } from "../machineSlot.js";
import { c } from "../colors.js";
import type { StationWatch } from "./commandStation";
import { watchEnd } from "./stationSlot";
import type { WorkflowNode } from "./types";

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;

/** What the run's page says while its round waits. */
export const roundWaitWords = (o: { machine: string; ahead: number; why: string; first?: string | null }): string =>
  `Waiting for room on ${o.machine}: ${ordinal(o.ahead + 1)} in line${o.first ? `, put first by ${o.first}` : ""} (${o.why})`;

/**
 * Run a fan-out's round once the run holds a place in its machine slot (`machine_slot=` on the fan-out): one place for
 * all its branches, held until the last is done. The wait has no limit and spends none of a station's time, and a
 * round without its place never starts: only the run's end gives the wait up (null). `returning` is a round after the
 * first, or one a dead runner left: finishing a change goes ahead of starting one. `first` is asked before every try
 * for who put this run first in line, and `say` hears each change of its place, then null once the round starts.
 */
export async function withRoundPlace<T>(node: WorkflowNode, run: () => Promise<T>, o: { what: string; machine: () => string; returning: boolean; first: () => string | null; say: (line: string | null) => void; watch?: StationWatch }): Promise<T | null> {
  if (!node.machine_slot) return run();
  const end = watchEnd(o.watch);
  let said = "";
  const slot = await takeMachineSlot(node.machine_slot, {
    what: o.what,
    signals: false, // as stationSlot.ts withStationSlot
    stop: end.ended,
    rank: () => (o.first() ? SLOT_RANK.first : o.returning ? SLOT_RANK.ahead : SLOT_RANK.usual),
    onAhead: (ahead, why) => {
      const line = roundWaitWords({ machine: o.machine(), ahead, why, first: o.first() });
      if (line === said) return;
      said = line;
      console.log(`  ${c.dim}${line}${c.reset}`);
      o.say(line);
    },
  }).finally(end.stop);
  if (!slot.release) {
    if (end.ended()) return null;
    throw new Error(`${node.label} did not start: ${slot.why}`);
  }
  if (said) o.say(null);
  try {
    return end.ended() ? null : await run();
  } finally {
    slot.release();
  }
}

/**
 * The runner's round in its machine's line: its place is said on the fan-out's own step (`report`), with the machine
 * by the name people know it by (`list`, the run as its list shows it). Null when the run ended while it waited.
 */
export async function runRoundInLine<T>(node: WorkflowNode, run: () => Promise<T>, o: { what: string; returning: boolean; watch: StationWatch; first: () => string | null; list: () => Promise<any>; report: (line: string) => Promise<unknown> }): Promise<T | null> {
  // Asked once before the line is joined, so a run put first already joins at the front, and an ended one not at all.
  if (await o.watch.ended?.()) return null;
  const machine = String((await o.list())?.runs?.[0]?.runner_device_name ?? "") || (await import("../remote/device.js")).deviceLabel();
  // One report at a time, the newest line last: two in flight could land the older one on the page.
  let reports: Promise<unknown> = Promise.resolve();
  const outcome = await withRoundPlace(node, run, {
    what: o.what, machine: () => machine, returning: o.returning, first: o.first, watch: o.watch,
    say: (line) => {
      const first = o.first();
      const words = line ?? (first ? `Put first in line by ${first}` : "");
      reports = reports.then(() => o.report(words)).catch(() => {});
    },
  });
  await reports;
  return outcome;
}
