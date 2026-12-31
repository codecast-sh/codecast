/**
 * The three numbers a daemon's beat carries about machines kept for their records (cli remote/recordsCounts.ts), passed
 * on as one event tied to no person. Nothing is stored here. A beat waits for the event a moment at most, and neither
 * an event that fails nor a service that never answers changes its answer.
 */
import type { captureServerEvent } from "../analytics";

export type RecordsCopies = { renewed: number; refused: number; unread: number };

/** The most one beat may report of each: the CLI stops counting there (recordsCounts.ts). */
const MOST = 10_000;
export const EVENT_WAIT_MS = 1_000;

const whole = (n: unknown): number => (typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MOST ? n : 0);

/** The three known fields, each a whole number up to MOST; anything else counts as 0. Null when nothing is left. */
export function readRecordsCopies(raw: unknown): RecordsCopies | null {
  if (!raw || typeof raw !== "object") return null;
  const { renewed, refused, unread } = raw as Record<string, unknown>;
  const counts = { renewed: whole(renewed), refused: whole(refused), unread: whole(unread) };
  return counts.renewed || counts.refused || counts.unread ? counts : null;
}

/** Loaded only for a beat with something to report: http.ts runs its static imports on every request (lib/lazyHttp.ts). */
const capture: typeof captureServerEvent = async (event, properties) => (await import("../analytics")).captureServerEvent(event, properties);

/** Sends the beat's numbers, unless its person turned telemetry off. Never throws, and settles within `waitMs`. */
export async function reportRecordsCopies(raw: unknown, optedOut: boolean, send: typeof captureServerEvent = capture, waitMs = EVENT_WAIT_MS): Promise<void> {
  const counts = optedOut ? null : readRecordsCopies(raw);
  if (!counts) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); });
  // Off this turn, so a send that throws at once rejects like any other.
  const sent = Promise.resolve().then(() => send("records_machine_copies", counts)).catch(() => {});
  await Promise.race([sent, waited]);
  clearTimeout(timer);
}
