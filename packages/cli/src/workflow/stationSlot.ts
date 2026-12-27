// A command station that takes a place in one of this machine's named slots before its script runs (machine_slot=,
// machineSlot.ts), and a fan-out that takes one for its whole round (withRoundPlace). Every Ship runs on the asking machine's daemon, and two Local CI runs side by side already fill a
// laptop: a third, or one started while the machine is short of memory, waits outside the station. Its timeout is the
// longest it waits, and its clock starts only once it holds a place, so the wait spends none of the script's time. No
// place by then is the outcome `no_slot`, which goes where the station's no_slot= says (Codecast's change flow sends it
// on to the pull request, where CI judges the change), and stops the run without one (runner.ts).
import { SLOT_RANK } from "../lockFile.js";
import { takeMachineSlot } from "../machineSlot.js";
import { c } from "../colors.js";
import { stationNotRun } from "./commandStation";
import type { StationWatch } from "./commandStation";
import type { NodeOutcome, WorkflowNode } from "./types";

export const NO_SLOT = "no_slot";

const span = (ms: number) => (ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`);

/** Asks, while a station waits for its place, whether the run ended, so a cancelled run gives the wait up. */
function watchEnd(watch: StationWatch | undefined): { ended: () => boolean; stop: () => void } {
  let ended = false;
  let looking = false;
  const ask = watch?.ended;
  const tick = ask ? setInterval(() => {
    if (looking || ended) return;
    looking = true;
    ask().then((e) => { ended ||= e; }, () => {}).finally(() => { looking = false; });
  }, watch?.everyMs ?? 30_000) : undefined;
  return { ended: () => ended, stop: () => clearInterval(tick) };
}

/**
 * Run `run` once `node` holds a place in its machine slot; a node without one runs at once. `what` names the holder in
 * listings; `watch.ended` is asked while it waits, so a run cancelled meanwhile never starts the station.
 */
export async function withStationSlot(node: WorkflowNode, context: Record<string, string>, run: () => Promise<NodeOutcome>, o: { what?: string; watch?: StationWatch } = {}): Promise<NodeOutcome> {
  if (!node.machine_slot) return run();
  const waitMs = (node.timeout ?? 120) * 1000;
  const end = watchEnd(o.watch);
  const slot = await takeMachineSlot(node.machine_slot, {
    waitMs,
    what: o.what ?? node.label,
    // The runner's own handlers record a Ctrl-C and exit; the place goes with the exit (lockFile.ts acquireFileLock).
    signals: false,
    stop: end.ended,
    onWait: (why) => console.log(`  ${c.dim}waiting to run ${node.label}: ${why}; the station's clock starts when it runs (up to ${span(waitMs)})${c.reset}`),
  }).finally(end.stop);
  if (end.ended()) {
    slot.release?.();
    // As a station the run's end stopped mid-script: the runner stops on the end it was told of (runner.ts stopIfEnded).
    return stationNotRun(node, context, `${node.label} did not run: the run ended while it waited for a ${node.machine_slot} place.`);
  }
  if (!slot.release) {
    stationNotRun(node, context, `${node.label} did not run: ${slot.why} for ${span(waitMs)} (${NO_SLOT}).`);
    return NO_SLOT;
  }
  try {
    return await run();
  } finally {
    slot.release();
  }
}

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
    signals: false, // as withStationSlot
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
