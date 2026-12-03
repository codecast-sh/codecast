// Live composer text by key: the session id, and the conversation id beside
// it. A composer seeds from whichever of its keys was written last. Reading
// the session key first brought back stale text: while session_id was
// briefly unset the composer typed under the conversation key alone, and when
// the id returned the remount restored the session key's older text, losing
// the words typed in between.
const sacredInputs = new Map<string, { text: string; seq: number }>();
let sacredSeq = 0;

export function writeSacred(keys: string[], text: string): void {
  const seq = ++sacredSeq;
  for (const key of keys) sacredInputs.set(key, { text, seq });
}

export function readSacred(keys: string[]): string | undefined {
  let best: { text: string; seq: number } | undefined;
  for (const key of keys) {
    const entry = sacredInputs.get(key);
    if (entry && (!best || entry.seq > best.seq)) best = entry;
  }
  return best?.text;
}

export function forgetSacred(key: string): void {
  sacredInputs.delete(key);
}
