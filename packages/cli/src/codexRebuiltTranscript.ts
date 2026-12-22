// Transcripts codecast rebuilt for Codex (generateCodexJsonl), made ready to
// resume on this machine. Older casts named them `remote-*` or `cc-import-*`,
// which `codex resume` never finds, and always wrote the openai provider, which
// Codex resumes on whatever the machine is set to: the session opened on a
// Bedrock machine and never answered (ct-116387).

import * as fs from "node:fs";
import * as path from "node:path";
import { codexProviderIn } from "./codexDefaultModel.js";
import { REBUILT_CODEX_INSTRUCTIONS } from "./jsonlGenerator.js";
import { getPosition, setPosition } from "./positionTracker.js";

// A rebuilt session_meta line is under 1 KB; Codex's own, with its whole system prompt, runs past 20 KB.
const MAX_REBUILT_HEAD_BYTES = 16 * 1024;

/** The session_meta line of a transcript codecast rebuilt, or null for one Codex wrote. */
function rebuiltHead(filePath: string): { line: string; meta: { payload: { model_provider?: string } } } | null {
  const fd = fs.openSync(filePath, "r");
  let line: string;
  try {
    const buf = Buffer.alloc(MAX_REBUILT_HEAD_BYTES);
    const read = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0));
    const end = read.indexOf(0x0a);
    if (end < 0) return null;
    line = read.subarray(0, end).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  try {
    const meta = JSON.parse(line);
    return meta.type === "session_meta" && meta.payload?.base_instructions?.text === REBUILT_CODEX_INSTRUCTIONS ? { line, meta } : null;
  } catch {
    return null;
  }
}

/** Give a rebuilt transcript the name and provider it resumes with; returns the path to use. Codex's own are untouched. */
export async function resumableCodexTranscript(filePath: string): Promise<string> {
  const next = path.join(path.dirname(filePath), path.basename(filePath).replace(/^(?:remote|cc-import)-(?=\d{4}-)/, "rollout-"));
  if (next !== filePath && fs.existsSync(next)) return resumableCodexTranscript(next);
  const head = rebuiltHead(filePath);
  const provider = await codexProviderIn(filePath.split(`${path.sep}sessions${path.sep}`)[0]);
  const line = head && head.meta.payload.model_provider !== provider
    ? JSON.stringify({ ...head.meta, payload: { ...head.meta.payload, model_provider: provider } })
    : null;
  if (line === null && next === filePath) return filePath;
  // The upload position moves with the bytes, and before the file appears, so its history is not uploaded again.
  const was = head ? Buffer.byteLength(head.line) : 0;
  const position = getPosition(filePath);
  setPosition(next, position && line !== null ? position + Buffer.byteLength(line) - was : position);
  if (line === null) {
    fs.renameSync(filePath, next);
    return next;
  }
  const part = `${next}.part`;
  fs.writeFileSync(part, Buffer.concat([Buffer.from(line), fs.readFileSync(filePath).subarray(was)]));
  fs.renameSync(part, next);
  if (next !== filePath) fs.unlinkSync(filePath);
  return next;
}
