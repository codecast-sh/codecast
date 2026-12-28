import type { LoopFreezeSummary } from "./loopFreezeState.js";

// Rolling ledger of loop freezes so the heartbeat can report how much of the
// last minute the daemon was blocked. The web turns this into an "under load"
// state and the per-message delivery note reads it: a message that has not
// echoed while the loop was frozen 40s of the last 60s is delayed by the
// daemon, not lost by the session, and must not prompt a kill & restart.
// The attribution string travels through the heartbeat, the devices row and the
// web roster signature, which joins fields with "|" and rows with newlines. A
// stack summary carrying either character would corrupt that whole encoding, so
// the ledger is where they get stripped: one place, every consumer safe.
const FREEZE_TOP_MAX_CHARS = 120;
export class LoopFreezeLedger {
  private events: Array<{ at: number; ms: number; top: string }> = [];
  private bootTotalMs = 0;
  private bootTotalCount = 0;
  constructor(
    private readonly windowMs = 60_000,
    private readonly retentionMs = 60 * 60_000,
  ) {}
  record(ms: number, now = Date.now(), top = ""): void {
    this.events.push({ at: now, ms, top });
    this.bootTotalMs += ms;
    this.bootTotalCount += 1;
    this.prune(now);
  }
  /** Total ms the loop was blocked inside the trailing minute. */
  recentMs(now = Date.now()): number {
    this.prune(now);
    const cutoff = now - this.windowMs;
    return this.events.reduce((sum, e) => (e.at >= cutoff ? sum + e.ms : sum), 0);
  }
  summary(now = Date.now()): LoopFreezeSummary {
    this.prune(now);
    const minuteCutoff = now - this.windowMs;
    let recent = 0;
    let hourMs = 0;
    let hourMaxMs = 0;
    let worstTop = "";
    for (const e of this.events) {
      if (e.at >= minuteCutoff) recent += e.ms;
      hourMs += e.ms;
      // The worst freeze in the hour, not the newest: the biggest one is the
      // one worth acting on, and a newer 6s blip would otherwise hide it.
      if (e.ms >= hourMaxMs) {
        hourMaxMs = e.ms;
        worstTop = e.top;
      }
    }
    return {
      recentMs: recent,
      hourMs,
      hourCount: this.events.length,
      hourMaxMs,
      bootMs: this.bootTotalMs,
      bootCount: this.bootTotalCount,
      top: sanitizeFreezeTop(worstTop),
    };
  }
  private prune(now: number): void {
    const cutoff = now - this.retentionMs;
    while (this.events.length && this.events[0].at < cutoff) this.events.shift();
  }
}

function sanitizeFreezeTop(raw: string): string {
  return (raw || "")
    .replace(/[|\r\n]+/g, " ")
    .trim()
    .slice(0, FREEZE_TOP_MAX_CHARS);
}

// Aggregate JSC sampling-profiler traces into "the functions the loop spent its
// time in", so a freeze report can name the code that pinned it. Counts every
// frame on every stack (not just the leaf): the leaf is often a tiny helper,
// while the frame the reader can act on — the sync sweep driving it — appears
// mid-stack. Self-recursion is deduped per trace so a deep recursive walk
// doesn't count once per level. Exported for tests.
export function summarizeSamplingTraces(raw: unknown, top = 5): string {
  let parsed: any = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { return ""; }
  }
  const traces: any[] = Array.isArray(parsed?.traces) ? parsed.traces : [];
  if (traces.length === 0) return "";
  const counts = new Map<string, number>();
  for (const t of traces) {
    const seen = new Set<string>();
    for (const f of t?.frames ?? []) {
      const name = f?.name || "(anonymous)";
      const url = typeof f?.sourceURL === "string" ? f.sourceURL.split("/").slice(-1)[0] : "";
      const key = url ? `${name}@${url}:${f?.line ?? "?"}` : name;
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, top)
    .map(([key, n]) => `${key} ${Math.round((n / traces.length) * 100)}%`)
    .join(", ");
}
