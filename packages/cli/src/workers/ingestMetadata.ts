import fs from "node:fs";
import { stripPastedContent } from "@codecast/shared/contracts";
import { INGEST_MAX_BYTES } from "./ingestTypes.js";
import { parseSessionFile, type ParsedMessage } from "../parser.js";
import { classifyMirrorTranscriptTail } from "../cloudAgents/transcript.js";
type TranscriptTurnState = "idle" | "active" | "unknown";

export function recoverImagesFromBackup(
  messages: ParsedMessage[],
  bakPath: string,
  logFn: (msg: string) => void,
): ParsedMessage[] {
  const unavailableToolIds = new Set<string>();
  for (const msg of messages) {
    if (!msg.toolResults) continue;
    for (const tr of msg.toolResults) {
      if (tr.content === "[result unavailable]") {
        unavailableToolIds.add(tr.toolUseId);
      }
    }
  }
  if (unavailableToolIds.size === 0) return messages;

  let bakContent: string;
  try {
    const fd = fs.openSync(bakPath,"r");
    try {
      const size = fs.fstatSync(fd).size;
      if (size > INGEST_MAX_BYTES) { logFn("Backup image resource limit; primary transcript retained"); return messages; }
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const bytes = fs.readSync(fd,buffer,offset,Math.min(1024*1024,size-offset),offset);
        if (!bytes) throw Object.assign(new Error("Backup changed during read"),{code:"EIO"});
        offset += bytes;
      }
      bakContent = buffer.toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!["ENOENT","EACCES","EPERM","EIO"].includes(code ?? "")) throw error;
    logFn(`Backup image metadata: ${code}`);
    return messages;
  }

  const bakMessages = parseSessionFile(bakContent);
  const imageMap = new Map<string, { mediaType: string; data: string; toolUseId?: string }>();
  for (const bm of bakMessages) {
    if (!bm.images) continue;
    for (const img of bm.images) {
      if (img.data && img.toolUseId && unavailableToolIds.has(img.toolUseId)) {
        imageMap.set(img.toolUseId, {
          mediaType: img.mediaType,
          data: img.data,
          toolUseId: img.toolUseId,
        });
      }
    }
  }

  if (imageMap.size === 0) return messages;
  logFn(`Recovered ${imageMap.size} images from backup file`);

  for (const msg of messages) {
    if (!msg.toolResults) continue;
    const recovered: typeof msg.images = [];
    for (const tr of msg.toolResults) {
      const img = imageMap.get(tr.toolUseId);
      if (img) {
        recovered.push(img);
      }
    }
    if (recovered.length > 0) {
      msg.images = [...(msg.images || []), ...recovered];
    }
  }

  return messages;
}

export function classifyOpencodeTranscriptTail(tailContent: string): TranscriptTurnState {
  let parsed: any;
  try {
    parsed = JSON.parse(tailContent);
  } catch {
    return "unknown"; // partial/mid-write file -> defer
  }
  // Assembled snapshot: reduce to the newest message's info.
  const info = Array.isArray(parsed?.messages)
    ? parsed.messages[parsed.messages.length - 1]?.info
    : parsed;
  const role = info?.role;
  if (role === "assistant") {
    return info?.time?.completed ? "idle" : "active";
  }
  if (role === "user") return "active";
  return "unknown";
}

// The single client -> transcript-tail classifier mapping. Claude, codex and
// opencode have a tail classifier; cursor/gemini return undefined, which every
// caller treats as "this client's transcript format isn't classified — defer" (the
// old `agentType !== "claude" && agentType !== "codex"` gate). A new client wires
// pi writes a JSONL tree; each line is a {type,id,parentId,...} entry. Turn state is
// carried on the assistant message's `stopReason`, mirroring claude's stop_reason:
//   - toolUse                       -> mid-turn (a tool call is pending) -> active
//   - stop/length/error/aborted     -> the turn ended                    -> idle
//   - a user or toolResult entry    -> the agent's move is next          -> active
//   - a streaming/unrecognized state -> defer                            -> unknown
// We read the tail back-to-front and decide on the first `message` entry, scanning
// past non-message entries (model_change / thinking_level_change / branch_summary /
// session header). NOTE: pi only flushes a turn's entries to disk once its assistant
// message completes (session-manager `_persist` buffers until the first assistant
// arrives), so an in-flight no-tool turn shows the PRIOR turn's end here — the pane
// readiness / status hooks cover that gap, exactly as for the other clients.
export function classifyPiTranscriptTail(tailContent: string): TranscriptTurnState {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string; stopReason?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    if (d.type !== "message") continue; // model_change / header / etc. -> keep scanning
    const role = d.message?.role;
    if (role === "assistant") {
      const sr = d.message?.stopReason;
      if (sr === "toolUse") return "active";
      if (sr === "stop" || sr === "length" || sr === "error" || sr === "aborted") return "idle";
      return "unknown"; // streaming / unrecognized stopReason -> defer
    }
    if (role === "user" || role === "toolResult") return "active";
    // any other role (extended message types) -> keep scanning for a real turn
  }
  return "unknown";
}

// Grok's updates.jsonl marks turn boundaries with the xAI `turn_completed` update
// — upstream calls it "the durable, replayable signal that a turn reached its
// terminal outcome" — instead of a per-message stop_reason. We read the tail back
// to front (mirroring classifyCodexTranscriptTail) and decide on the first
// meaningful update:
//   - turn_completed (ANY stop_reason: end_turn/cancelled/error/…)  -> idle
//   - pending_interaction with no later interaction_resolved        -> active
//     (the agent is parked on a question/permission — same convention as claude's
//     pending AskUserQuestion: never idle; the needs-input path owns surfacing it)
//   - user_message_chunk / tool_call / tool_call_update             -> active
//   - a streaming agent_message/thought chunk with no terminal mark -> unknown
//     (a crashed stream must defer, never read as active — claude convention)
// Housekeeping kinds appended AFTER turn_completed (last_turn_summary,
// session_summary_generated, session_recap, rewind_marker) and UI/meta kinds are
// scanned past. An unparsable line is the expected torn tail (buffered appends +
// healing) — skip it, never fail.
export function classifyGrokTranscriptTail(tailContent: string): TranscriptTurnState {
  const lines = tailContent.split("\n");
  // interaction_resolved lines sit AFTER the pending_interaction they answer, so
  // scanning backward we collect resolutions first and match them off by id
  // (falling back to a counter when the id fields are absent).
  const resolvedIds = new Set<string>();
  let resolvedAnon = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { params?: { update?: Record<string, unknown> }; update?: Record<string, unknown> };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // torn/partial line (mid-write tail) -> skip
    }
    const update = d.params?.update ?? d.update;
    const kind = update?.sessionUpdate;
    if (typeof kind !== "string") continue;
    switch (kind) {
      case "turn_completed":
        return "idle";
      case "interaction_resolved": {
        const key = update?.interaction_id ?? update?.id;
        if (typeof key === "string") resolvedIds.add(key);
        else resolvedAnon++;
        break; // keep scanning
      }
      case "pending_interaction": {
        const key = update?.interaction_id ?? update?.id;
        if (typeof key === "string" && resolvedIds.has(key)) break;
        if (typeof key !== "string" && resolvedAnon > 0) {
          resolvedAnon--;
          break;
        }
        return "active";
      }
      case "user_message_chunk":
      case "tool_call":
      case "tool_call_update":
        return "active";
      case "agent_message_chunk":
      case "agent_thought_chunk":
        return "unknown"; // streaming with no terminal marker -> defer
      default:
        break; // plan / meta / post-turn housekeeping -> keep scanning
    }
  }
  return "unknown";
}


// Muse's session.jsonl marks turn boundaries with the run `terminal` event —
// the durable signal that a turn reached its outcome — instead of a
// per-message stop reason. We read the tail back to front and decide on the
// first meaningful record:
//   - run/terminal                                            -> idle
//   - approval_wait.effect/started with no later terminal    -> active
//     (parked on an approval nobody can answer in a managed pane — same
//     convention as pending interactions elsewhere: never idle)
//   - run/started, assistant_message_committed,
//     reasoning_summary_committed, assistant_tool_calls_committed,
//     tool_result_batch_committed, model_completed,
//     model_response_created                                -> active
//   - streaming deltas / task / reminder / housekeeping        -> scan past
// An unparsable line is the expected torn tail — skip it, never fail.
export function classifyMuseTranscriptTail(tailContent: string): TranscriptTurnState {
  const lines = tailContent.split("\n");
  let approvalResolved = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { payload_type?: string; payload?: { kind?: string; event?: { kind?: string } } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // torn/partial line (mid-write tail) -> skip
    }
    // payload_type carries the effect phase as a suffix
    // (approval_wait.effect.started / .terminal).
    if (d.payload_type === "approval_wait.effect.terminal") {
      approvalResolved = true;
      continue;
    }
    if (d.payload_type === "approval_wait.effect.started") {
      if (!approvalResolved) return "active";
      continue;
    }
    const payload = d.payload;
    if (!payload || typeof payload !== "object") continue;
    if (payload.kind !== "run") continue;
    const kind = payload.event?.kind;
    if (typeof kind !== "string") continue;
    switch (kind) {
      case "terminal":
        return "idle";
      case "started":
      case "assistant_message_committed":
      case "reasoning_summary_committed":
      case "reasoning_committed":
      case "assistant_tool_calls_committed":
      case "tool_result_batch_committed":
      case "model_completed":
      case "model_response_created":
        return "active";
      default:
        break; // task/reminder/streaming/housekeeping -> keep scanning
    }
  }
  return "unknown";
}

export function generateTitleFromMessage(content: string): string {
  // A pasted brief is the person's own words in a wrapper: unwrap it before
  // tag pairs are dropped below, or a message that is all paste loses its
  // text and the title falls back to the raw wrapper.
  const trimmed = stripPastedContent(content).trim();
  if (!trimmed) {
    return "";
  }

  const cmdNameMatch = trimmed.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmdNameMatch) return `/${cmdNameMatch[1].replace(/^\//, "")}`;

  const cmdMsgMatch = trimmed.match(/<command-message>([^<]*)<\/command-message>/);
  if (cmdMsgMatch) return `/${cmdMsgMatch[1].replace(/^\//, "")}`;

  const cleaned = trimmed
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();

  const result = cleaned || trimmed;
  if (result.length <= 50) {
    return result;
  }

  return result.slice(0, 50) + "...";
}

/** cursor-agent's JSONL is the mirror format, so it settles by the mirror's tail rule. */
export const classifyCursorTranscriptTail = classifyMirrorTranscriptTail;

const CWD_FIELD = /"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/g;

/** Every working directory the lines of a transcript record for the session itself, in order: a line's own `cwd`, or a
 *  Codex record's. One inside a tool's input or result is not the session's. Lines that name no new one are not parsed.
 *  `folders` holds those found so far, for a transcript that comes in pieces. */
export function recordedFolders(content: string, folders = new Map<string, string>()): string[] {
  for (const line of content.split("\n")) {
    if (![...line.matchAll(CWD_FIELD)].some(([, written]) => !folders.has(written!))) continue;
    try {
      const entry = JSON.parse(line);
      const cwd = entry?.cwd ?? entry?.payload?.cwd;
      if (typeof cwd === "string" && cwd) folders.set(JSON.stringify(cwd).slice(1, -1), cwd);
    } catch {} // a line cut off at either end
  }
  return [...folders.values()];
}
