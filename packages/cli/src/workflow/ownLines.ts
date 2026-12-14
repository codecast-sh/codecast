// A session's own lines in a file another session also changed (flows.md FL4).
//
// Attribution is per file (land/attribute.ts), so a file two sessions edited
// in a shared checkout holds both of their lines, and freezing it whole puts
// the other session's lines in this session's change. The session's own
// version is rebuilt from the file at the freeze's base by replaying, in
// order, its Edit and MultiEdit calls on that file. Each writer replays from
// the widest of the file's last few commits it can (replayWriter): another
// session's change landing on the file moves its last commit past edits that
// are still uncommitted, and a window of only the last commit lost them.
//
// The cut is used when every one of the session's own lines is in the frozen
// file, and the frozen file is accounted for: the session's version merged
// with each other writer's that replays reproduces it exactly, or, when a
// writer that wrote it recently does not replay (a Write, a shell command, a
// Codex session), whatever the replays leave is taken as that writer's and
// stays in the checkout for its own change. A line nobody's replay explains
// while every writer replays (a formatter's, a person's) keeps the whole file,
// so it is never dropped from both changes; so do lines two sessions both
// changed, and a session's own write of the file no replay can follow.
import { spawnSync } from "../proc.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { relIn, SHELL_TOOLS, shellWrites, type SessionEdits } from "../land/attribute.js";
import { getAllSyncRecords } from "../syncLedger.js";

type Replace = { old_string: string; new_string: string; replace_all?: boolean };
export type WriteOp = { at: number; edits: Replace[] } | { at: number; other: string };
export type OwnCut = { ok: true; content: string } | { ok: false; why: string };

/** A file's lines, read a chunk at a time: a long session's transcript runs to hundreds of MB. */
function* linesOf(file: string): Generator<string> {
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { return; }
  try {
    const buf = Buffer.alloc(8 * 1024 * 1024);
    const text = new StringDecoder("utf-8");
    let rest = "";
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) {
      const parts = (rest + text.write(buf.subarray(0, n))).split("\n");
      rest = parts.pop() ?? "";
      yield* parts;
    }
    rest += text.end();
    if (rest) yield rest;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Every write the transcripts show to `rel` after `since`, oldest first, with calls whose result was an error left
 * out; and the time of the newest write call to it, failed ones included, which is what attribution counts.
 */
export function writesTo(transcripts: string[], root: string, rel: string, since: number): { ops: WriteOp[]; lastSeen: number } {
  const ops: Array<WriteOp & { id: string }> = [];
  const failed = new Set<string>();
  const name = path.basename(rel);
  let lastSeen = 0;
  for (const file of transcripts) {
    let cwd = root;
    for (const line of linesOf(file)) {
      const isError = line.includes("\"is_error\":true");
      if (!isError && !(line.includes("\"tool_use\"") && line.includes(name))) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      if (typeof obj?.cwd === "string") cwd = obj.cwd;
      const at = Date.parse(obj?.timestamp) || 0;
      for (const block of Array.isArray(obj?.message?.content) ? obj.message.content : []) {
        if (block?.type === "tool_result" && block.is_error) failed.add(String(block.tool_use_id));
        if (block?.type !== "tool_use" || at <= since) continue;
        const input = block.input ?? {};
        const id = String(block.id);
        let op: WriteOp | null = null;
        if (block.name === "Edit" || block.name === "MultiEdit" || block.name === "Write" || block.name === "NotebookEdit") {
          const p = input.file_path ?? input.notebook_path;
          if (typeof p !== "string" || relIn(root, path.resolve(cwd, p), cwd) !== rel) continue;
          if (block.name === "Edit") op = { at, edits: [input] };
          else if (block.name === "MultiEdit" && Array.isArray(input.edits)) op = { at, edits: input.edits };
          else op = { at, other: `a ${block.name} call` };
        } else if (SHELL_TOOLS.has(block.name) && typeof input.command === "string" && shellWrites(input.command, cwd, root).includes(rel)) {
          op = { at, other: "a shell command" };
        }
        if (!op) continue;
        ops.push({ ...op, id });
        if (at > lastSeen) lastSeen = at;
      }
    }
  }
  return { ops: ops.filter((op) => !failed.has(op.id)).sort((x, y) => x.at - y.at).map(({ id: _id, ...op }) => op as WriteOp), lastSeen };
}

/** `base` with the session's edits applied in order, or why they cannot be. */
export function replayEdits(base: string, ops: WriteOp[]): OwnCut {
  let content = base;
  for (const op of ops) {
    if ("other" in op) return { ok: false, why: `${op.other} wrote it` };
    for (const e of op.edits) {
      if (typeof e?.old_string !== "string" || typeof e?.new_string !== "string" || !e.old_string) return { ok: false, why: "an edit without a string to replace" };
      const n = content.split(e.old_string).length - 1;
      if (n === 0 || (n > 1 && !e.replace_all)) return { ok: false, why: "an edit no longer lands on one place in the committed file" };
      content = e.replace_all ? content.split(e.old_string).join(e.new_string) : content.replace(e.old_string, () => e.new_string);
    }
  }
  return { ok: true, content };
}

/** `ours` and `theirs`, two versions of `base`, merged three ways; null when their changes touch the same lines. */
export function merge3(ours: string, base: string, theirs: string): string | null {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-own-lines-"));
  try {
    const [a, b, c] = ["ours", "base", "theirs"].map((n) => path.join(dir, n));
    fs.writeFileSync(a, ours);
    fs.writeFileSync(b, base);
    fs.writeFileSync(c, theirs);
    const r = spawnSync("git", ["merge-file", "-p", a, b, c], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every transcript of the session's conversation, its workers' included. */
export function sessionTranscripts(s: Pick<SessionEdits, "sessionId" | "conversationId" | "transcript">): string[] {
  const out = new Set<string>(s.transcript ? [s.transcript] : []);
  const ids = new Set([s.sessionId]);
  for (const [file, record] of Object.entries(getAllSyncRecords())) {
    const id = record.sourceGeneration?.sessionId ?? path.basename(file).replace(/\.jsonl$/, "");
    if ((s.conversationId && record.conversationId === s.conversationId) || id === s.sessionId) {
      out.add(file);
      ids.add(id);
    }
  }
  for (const file of [...out]) {
    for (const id of ids) {
      const sub = path.join(path.dirname(file), id, "subagents");
      const walk = (dir: string) => {
        let entries: fs.Dirent[] = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const f = path.join(dir, e.name);
          if (e.isDirectory()) walk(f);
          else if (e.name.endsWith(".jsonl")) out.add(f);
        }
      };
      walk(sub);
    }
  }
  return [...out];
}

/** A session that wrote the file: its transcripts, its newest write (attribution's), and its client. */
/** `recent`: it wrote the file since the file's last commit. */
export type Writer = { id: string; transcripts: string[]; lastWrite: number; client: string; recent: boolean };

/**
 * `base` with only `w`'s edits, or why they cannot be replayed. `windows` are commit times of the file, oldest first:
 * the edits after the oldest are replayed, and when they do not land (some of them are in a later commit), those after
 * the next, and so on. A window with no edits after it ends the search.
 */
function replayWriter(root: string, rel: string, base: string, windows: number[], w: Writer): OwnCut {
  if (w.client !== "claude") return { ok: false, why: `${w.id} is a ${w.client} session, whose edits are not replayed` };
  const { ops, lastSeen } = writesTo(w.transcripts, root, rel, windows[0] ?? 0);
  if (!ops.length || lastSeen < w.lastWrite) return { ok: false, why: `${w.id} wrote it in a way its transcripts do not show` };
  let failed: OwnCut = { ok: false, why: `${w.id} wrote it in a way its transcripts do not show` };
  for (const since of windows.length ? windows : [0]) {
    const from = ops.filter((op) => op.at > since);
    if (!from.length) break;
    const cut = replayEdits(base, from);
    if (cut.ok) return cut;
    failed = { ok: false, why: `${w.id}'s edits do not replay: ${cut.why}` };
  }
  return failed;
}

/** Every change `ours` makes to `base` is already in `frozen`. */
const holds = (frozen: string, base: string, ours: string) => merge3(frozen, base, ours) === frozen;

/**
 * The session's own version of `rel` (see the header) and the writers whose lines stay out of it (`also`), or why it
 * cannot be cut. `windows` are the file's last commit times, oldest first. A writer in `others` counts only when its
 * replay leaves something uncommitted, or, not replaying, when it wrote the file since its last commit (`recent`).
 */
export function ownVersion(input: { root: string; rel: string; base: string | null; frozen: string | null; windows: number[]; mine: Writer; others: Writer[] }): (OwnCut & { ok: false }) | { ok: true; content: string; also: string[] } {
  const { root, rel, base, frozen, windows } = input;
  if (base === null) return { ok: false, why: "the file is new" };
  if (frozen === null) return { ok: false, why: "the file is deleted" };
  const own = replayWriter(root, rel, base, windows, input.mine);
  if (!own.ok) return own;
  if (!holds(frozen, base, own.content)) return { ok: false, why: `${input.mine.id}'s lines were changed again since` };
  let all = own.content;
  const also: string[] = [];
  let opaque = false;
  for (const w of input.others) {
    const theirs = replayWriter(root, rel, base, windows, w);
    if (!theirs.ok) {
      if (w.recent) {
        opaque = true;
        also.push(w.id);
      }
      continue;
    }
    if (theirs.content === base) continue;
    const merged = merge3(all, base, theirs.content);
    if (merged === null) return { ok: false, why: `${w.id}'s lines touch this session's` };
    all = merged;
    also.push(w.id);
  }
  if (all !== frozen && !opaque) return { ok: false, why: "it holds lines no session's edits account for" };
  return { ok: true, content: own.content, also };
}
