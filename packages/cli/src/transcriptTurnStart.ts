import { isCompactionSummaryMessage } from "@codecast/shared/contracts";

// Leading surface text of a JSONL message's `content`, which is either a raw
// string or an array of content blocks (text / tool_use / tool_result …).
// Returns the first text block's text (or the string itself); "" when there is
// no surface text.
export function jsonlMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
        return String((block as { text?: unknown }).text ?? "");
      }
    }
  }
  return "";
}

type TurnStartScan = { latest: number | null; oldest: number | null };

function scanTurnStart(tailContent: string, currentSessionId?: string): TurnStartScan {
  let latest: number | null = null;
  let oldest: number | null = null;
  for (const rawLine of tailContent.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let d: { type?: string; sessionId?: string; timestamp?: string; isCompactSummary?: boolean; message?: { role?: string; content?: unknown } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail, or the cut first line) -> skip
    }
    if (currentSessionId && d.sessionId && d.sessionId !== currentSessionId) continue;
    const ts = d.timestamp ? Date.parse(d.timestamp) : NaN;
    if (isNaN(ts)) continue;
    if (oldest === null || ts < oldest) oldest = ts;
    if (d.type !== "user" || d.message?.role !== "user") continue;
    const content = d.message?.content;
    if (Array.isArray(content) && content.some((b) => (b as { type?: string })?.type === "tool_result")) continue;
    // A compaction's summary starts no turn (latestTurnStartTs).
    if (d.isCompactSummary || isCompactionSummaryMessage(jsonlMessageText(content))) continue;
    if (latest === null || ts > latest) latest = ts;
  }
  return { latest, oldest };
}

// The newest turn-STARTING user message in a Claude JSONL tail: a user turn
// that is not a tool_result reply (those ride inside a turn), scoped to
// `currentSessionId` when given (a resumed file replays prior runs' history
// verbatim). The raw-line twin of latestTurnStartTs, for callers that hold a
// file tail rather than a parsed batch.
//
// This is what lets declaredSettleVerdict survive a daemon restart: the
// in-memory turn mark dies with the process, and the old DAEMON_BOOTED_AT
// stand-in read every pre-boot `cast state dormant|done` stamp as untrusted —
// so a restart's boot reconcile republished "idle" over every parked session's
// declared verdict (17 live sessions demoted in one restart, 2026-08-31). The
// transcript is the durable record of delivered input; a stamp newer than the
// last user turn is the CURRENT turn's declaration, whatever the daemon's age.
//
// When the window holds no turn start, the turn began before every line it
// holds, so its oldest timestamp is a safe stand-in: a stamp at or after it was
// written inside the current turn, and an older stamp stays untrusted (a 1.7 MB
// turn, 2026-11-13).
export function transcriptTailTurnStartTs(tailContent: string, currentSessionId?: string): number | null {
  const scan = scanTurnStart(tailContent, currentSessionId);
  return scan.latest ?? scan.oldest;
}

export const WIDE_TURN_START_BYTES = 4 * 1024 * 1024;

// transcriptTailTurnStartTs over the file, reading further back when the
// 64 KB tail holds no turn start. The stand-in is the window's oldest line, and
// a window that holds only an idle compaction's output dates the turn to the
// compaction: the pin written in the real turn, before it, then read as an
// older turn's and the session filed Needs You under its own dormant pin
// (jx7ej8v, 2026-12-15, after a restart had dropped the turn mark). The wider
// read finds the real turn start; the stand-in stays for a turn longer still.
//
// The wide read runs off the loop and only when it can change the verdict: a
// declared pin (`pinAt`) older than the window's oldest line. The settle that
// needs it starts it and answers with the stand-in; the read's answer serves
// every later settle, starting with the one `onLanded` asks for. It stays right
// while the window holds no turn start: a new turn start lands in the window
// first, which drops the kept answer.
const wideTurnStarts = new Map<string, number | null>();
const wideReads = new Set<string>();

export function transcriptTurnStartTs(
  filePath: string,
  tailContent: string,
  currentSessionId: string | undefined,
  pinAt: number | null,
  readTail: (filePath: string, maxBytes: number) => Promise<string>,
  onLanded: () => void,
): number | null {
  const key = `${filePath}\0${currentSessionId ?? ""}`;
  const near = scanTurnStart(tailContent, currentSessionId);
  if (near.latest !== null) {
    wideTurnStarts.delete(key);
    return near.latest;
  }
  if (pinAt === null || near.oldest === null || pinAt >= near.oldest) return near.oldest;
  if (wideTurnStarts.has(key)) return wideTurnStarts.get(key) ?? near.oldest;
  if (!wideReads.has(key)) {
    wideReads.add(key);
    const keep = (ts: number | null) => {
      if (wideTurnStarts.size >= 1000) wideTurnStarts.clear();
      wideTurnStarts.set(key, ts);
    };
    readTail(filePath, WIDE_TURN_START_BYTES)
      .then((wide) => {
        const far = scanTurnStart(wide, currentSessionId);
        keep(far.latest ?? far.oldest);
        onLanded();
      }, () => keep(null))
      .finally(() => wideReads.delete(key));
  }
  return near.oldest;
}
