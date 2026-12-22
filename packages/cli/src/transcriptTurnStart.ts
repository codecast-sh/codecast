import { isCompactionSummaryMessage, isLocalCommandLine, type AgentClientId } from "@codecast/shared/contracts";
import { classifyAntigravityTranscriptTail } from "./antigravityTranscript.js";
import type { TranscriptTurnState } from "./statusReconcile.js";
import { classifyCursorTranscriptTail, classifyGrokTranscriptTail, classifyMuseTranscriptTail, classifyOpencodeTranscriptTail, classifyPiTranscriptTail } from "./workers/ingestMetadata.js";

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

// Recognizes the synthetic control message Claude Code appends when the user
// interrupts a turn (ESC / Ctrl-C): "[Request interrupted ...]" or
// "[Request cancelled ...]". It is NOT a fresh prompt — the agent was stopped
// and is now parked at the prompt waiting on the user. Mirrors the web's
// isInterruptControlMessage and the server's isInterruptMsg so all three layers
// agree that an interrupt is not "the agent's move."
export function isInterruptControlMessage(text: string | null | undefined): boolean {
  const t = text?.trim();
  if (!t) return false;
  return t.startsWith("[Request interrupted") || t.startsWith("[Request cancelled");
}

// Classifies the most recent *real* message in a JSONL tail. `system`/meta lines
// (and any partially-written final line that won't parse) are skipped so we land
// on the last genuine user/assistant turn. The signal is structural:
//   - assistant + stop_reason end_turn/stop_sequence/max_tokens -> turn ended (idle)
//   - assistant + stop_reason tool_use                          -> mid-turn (active)
//   - user (fresh prompt or tool_result)                        -> agent's move (active)
//   - assistant with no/streaming stop_reason, or nothing real  -> unknown (defer)
// AskUserQuestion-blocked sessions read as `active` (their last assistant turn is a
// pending tool_use), so they are never mistaken for idle; the open-poll/needs-input
// path owns that case.
// `skipLocalCommands` passes over slash commands run at the prompt (/model,
// /exit), which start no turn: the turn claims ask whether the last TURN ended.
export function classifyTranscriptTail(tailContent: string, opts: { skipLocalCommands?: boolean } = {}): TranscriptTurnState {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string; stop_reason?: string | null; content?: unknown } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (e.g. mid-write tail) -> skip
    }
    const role = d.message?.role ?? (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "assistant") {
      const sr = d.message?.stop_reason;
      if (sr === "tool_use") return "active";
      if (sr === "end_turn" || sr === "stop_sequence" || sr === "max_tokens") return "idle";
      return "unknown"; // streaming / unrecognized stop_reason -> defer
    }
    if (role === "user") {
      // A [Request interrupted]/[Request cancelled] control message is not a fresh
      // prompt: the user stopped the agent mid-turn and it is now parked at the
      // prompt. Reading it as "active" (the agent's move) is exactly what kept
      // bare-terminal interrupted sessions latched in "working" — the reconcile
      // heartbeat re-derived "active" every cycle, so reconciledStatus flipped a
      // freshly-idle session back to working forever, and the server never saw an
      // idle status to route into needs-input. An interrupt is turn-ended (idle),
      // mirroring Codex's task_aborted. (tmux sessions self-heal via the pane
      // reconcile; bare-terminal ones have only this transcript signal.)
      const text = jsonlMessageText(d.message?.content);
      if (opts.skipLocalCommands && isLocalCommandLine(text.trimStart())) continue;
      if (isInterruptControlMessage(text)) return "idle";
      return "active";
    }
    // system/meta entry -> keep scanning for the last real message
  }
  return "unknown";
}

// True when the newest real message in a Claude JSONL tail is the synthetic
// "[Request interrupted ...]" control message — the user stopped the turn.
// Mirrors classifyTranscriptTail's line-scanning (which deliberately maps an
// interrupt to the same "idle" as a normal turn end, so it can't be used to
// tell the two apart).
export function transcriptTailEndsInterrupted(tailContent: string): boolean {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string; content?: unknown } };
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }
    const role = d.message?.role ?? (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "user") {
      const text = jsonlMessageText(d.message?.content);
      // A slash command run after the interrupt (/model, /exit) starts no
      // turn: the interrupt is still the last word.
      if (isLocalCommandLine(text.trimStart())) continue;
      return isInterruptControlMessage(text);
    }
    if (role === "assistant") return false;
  }
  return false;
}

// Codex's rollout JSONL marks turn boundaries with `event_msg` records instead of
// a per-message stop_reason. A turn ends with `task_complete` (and `turn_aborted`/
// `task_aborted` for interrupted ones); a turn is in flight after `task_started`
// or a fresh `user_message`. Everything else (`agent_message`, `token_count`,
// `response_item` deltas) is intra-turn noise we scan past. We read the tail back
// to front and decide on the first boundary event, mirroring classifyTranscriptTail
// so reconciledStatus can treat both agent types identically.
export function classifyCodexTranscriptTail(tailContent: string): TranscriptTurnState {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; payload?: { type?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    if (d.type !== "event_msg") continue;
    const t = d.payload?.type;
    if (t === "task_complete" || t === "turn_complete" || t === "task_aborted" || t === "turn_aborted") return "idle";
    if (t === "task_started" || t === "user_message") return "active";
    // token_count / agent_message / reasoning etc. -> intra-turn, keep scanning
  }
  return "unknown";
}

// The single client -> transcript-tail classifier mapping. claude, codex, pi, grok
// and muse have a tail classifier; cursor/gemini return undefined, which every caller treats as
// "this client's transcript format isn't classified — defer" (the old
// `agentType !== "claude" && agentType !== "codex"` gate). A new jsonl client wires
// its classifier in here rather than adding another branch at each reconcile site.
// Kept daemon-side (not on the shared descriptor) so shared stays free of daemon
// types. Mirrors the parser.ts parseTranscriptFor dispatch.
const CLASSIFY_TRANSCRIPT_TAIL_BY_CLIENT: Partial<
  Record<AgentClientId, (tailContent: string) => TranscriptTurnState>
> = {
  claude: classifyTranscriptTail,
  codex: classifyCodexTranscriptTail,
  opencode: classifyOpencodeTranscriptTail,
  pi: classifyPiTranscriptTail,
  grok: classifyGrokTranscriptTail,
  muse: classifyMuseTranscriptTail,
  cursor: classifyCursorTranscriptTail,
  antigravity: classifyAntigravityTranscriptTail,
};

export function classifyTranscriptTailFor(
  agentType: AgentClientId,
): ((tailContent: string) => TranscriptTurnState) | undefined {
  return CLASSIFY_TRANSCRIPT_TAIL_BY_CLIENT[agentType];
}

// The role of the most recent *real* (non-system/meta) message in a Claude JSONL
// tail, or null if none parses. Mirrors classifyTranscriptTail's role logic so the
// two stay consistent. Used to recover a stuck permission_blocked: an answered
// prompt's tail ends in a USER turn (the AskUserQuestion answer / a permissioned
// tool's tool_result is a type:"user" entry appended after the blocking assistant
// tool_use), while a still-pending prompt ends in the assistant tool_use.
export function transcriptTailLastRealRole(tailContent: string): "user" | "assistant" | null {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    const role = d.message?.role ?? (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "user" || role === "assistant") return role;
    // system/meta entry -> keep scanning for the last real message
  }
  return null;
}

// The wall-clock timestamp of the most recent *real* message in a Claude JSONL
// tail (epoch ms), or null when none parses or carries one. Same scan as
// transcriptTailLastRealRole, reading the `timestamp` field real turns carry and
// meta lines don't.
//
// This is the honest "when did anything actually happen" clock, and file mtime is
// NOT: metadata touches rewrite mtime with no new content (2026-08-03 — two
// transcripts whose last real message was 13 days old carried an mtime from that
// morning). Any gate measured in days must use this, not fs.statSync.
export function transcriptTailLastRealTimestamp(tailContent: string): number | null {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; timestamp?: unknown; message?: { role?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    const role = d.message?.role ?? (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role !== "user" && role !== "assistant") continue; // system/meta -> keep scanning
    if (typeof d.timestamp !== "string") return null;
    const ms = Date.parse(d.timestamp);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}
