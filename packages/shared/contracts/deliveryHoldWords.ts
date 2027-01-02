// What a held message says to a person, and what would let it go. The daemon
// writes its hold reason as free text (pending_messages.delivery_disposition_reason)
// and older daemons keep writing the old sentences, so every surface reads the
// reason through describeHold: the message bubble, the inbox's machine line and
// the phone say the same words and offer the same fix.
import { agentDisplayName } from "./agentClients";
import { unreachableTerminalOf } from "./deliveryHold";

/** What lets a held message go: run the session on an agent the machine has,
 *  put it on another machine, answer what it asks, start it again, or see to the
 *  machine. Null: it goes by itself. */
export type HoldFix = "switch_agent" | "move" | "answer" | "restart" | "machine" | null;

export type HoldWords = {
  /** A short phrase naming the cause, without the machine's name. */
  label: string;
  /** Said with `label` where the surface has not named the machine: "Antigravity isn't installed" + "on Mac Mini". */
  onMachine: boolean;
  fix: HoldFix;
};

const words = (label: string, fix: HoldFix, onMachine = false): HoldWords => ({ label, fix, onMachine });

const TERMINAL_HOLD = /input confirmation/i;
/** The daemon typed the message and its terminal has not taken it. */
export const isTerminalHold = (reason: string | null | undefined): boolean => !!reason && TERMINAL_HOLD.test(reason);

const RULES: Array<[RegExp, (m: RegExpMatchArray) => HoldWords]> = [
  [/^(\S+) is not installed on this machine/i, (m) => words(`${agentDisplayName(m[1].toLowerCase())} isn't installed`, "switch_agent", true)],
  [/^its folder .+ is not on this machine/i, () => words("Its folder is missing", "move", true)],
  [/^(\S+) is signed out on this machine/i, (m) => words(`${m[1]} is signed out`, "machine", true)],
  [/disk is full/i, () => words("Disk is full", "machine", true)],
  [/ran out of memory/i, () => words("Out of memory", "machine", true)],
  [/^a program or folder (\S+) needs is missing/i, (m) => words(`${m[1]} is missing a file it needs`, "machine", true)],
  [/does not let (\S+) open a file/i, (m) => words(`${m[1]} can't open a file it needs`, "machine", true)],
  [/run limit/i, () => words("Its host is about to restart", null)],
  [/turn to end|finish the running turn/i, () => words("Waits for the turn to end", null)],
  [/backend is switching|under way|copied session|parent to stop/i, () => words("Its session is still starting", null)],
  // The daemon typed the message and has not seen it taken: a busy agent or a slow machine. It tries again by itself,
  // until the hold has outlasted that (machineWait terminalHoldStallsAt).
  [TERMINAL_HOLD, () => words("Its terminal hasn't taken it yet", null)],
  [/runs only in its worktree/i, () => words("Its worktree is missing", "restart", true)],
  [/human answer|dialog|first-run|screen Codecast can't read/i, () => words("Its terminal is waiting for an answer", "answer")],
  [/keeps failing|stops while it is starting|did not come up|session to resume on this machine/i, () => words("Its session won't start", "restart")],
];

/** The words and the fix for a hold reason. A reason no rule knows is said as the daemon wrote it, up to its first clause.
 *  `stalled`: the agent is settled and still has not taken it, so no retry will help and a restart does. */
export function describeHold(reason: string, stalled = false): HoldWords {
  if (stalled && isTerminalHold(reason)) return { ...describeHold(reason), fix: "restart" };
  const terminal = unreachableTerminalOf(reason);
  if (terminal) return words(`Codecast can't type into ${terminal}`, null);
  for (const [pattern, say] of RULES) {
    const match = reason.match(pattern);
    if (match) return say(match);
  }
  const clause = reason.split(";")[0].trim();
  return words(clause.charAt(0).toUpperCase() + clause.slice(1), null);
}
