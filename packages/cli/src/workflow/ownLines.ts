// A session's own lines in a file another session also changed (flows.md FL4).
//
// Attribution is per file (land/attribute.ts), so a file two sessions edited
// in a shared checkout holds both of their lines, and freezing it whole puts
// the other session's lines in this session's change. The session's own
// version is rebuilt from the file at the freeze's base by replaying, in
// order, its Edit and MultiEdit calls on that file. Each writer replays from
// the widest window that fits (replayWriter): all its edits, else those after
// each of the file's last few commits. Another session's change landing on the
// file moves its last commit past edits that are still uncommitted, and a
// window of only the last commit lost them; a window is used only when the
// frozen file holds every change its replay makes, so an edit a commit already
// carries is never applied twice.
//
// The cut is used when the frozen file is accounted for: the session's version
// merged with each other writer's reproduces it exactly, or a writer that wrote
// it since its last commit cannot be replayed (a Write, a shell command, a
// Codex session) and whatever the replays leave is taken as that writer's,
// staying in the checkout for its own change. The second holds only when every
// write of the session's that its window leaves out looks committed, so none
// of its own lines can be among what is left. Otherwise the whole file goes
// in: a line nobody's replay explains while every writer replays (a
// formatter's, a person's), lines two sessions both changed, and a session's
// own write of the file no replay can follow.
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

/** A writer's writes to one file: its calls, oldest first, failed ones left out; and its newest write call's time, failed ones included, which is what attribution counts. */
export type Writes = { ops: WriteOp[]; lastSeen: number };

/** Every write the transcripts show to each of `rels`, read in one pass over them. */
export function writesTo(transcripts: string[], root: string, rels: readonly string[]): Map<string, Writes> {
  const ops = new Map<string, Array<WriteOp & { id: string }>>();
  const lastSeen = new Map<string, number>();
  const wanted = new Set(rels);
  const names = [...new Set(rels.map((rel) => path.basename(rel)))];
  const failed = new Set<string>();
  const add = (rel: string, op: WriteOp, id: string) => {
    if (!wanted.has(rel)) return;
    if (!ops.has(rel)) ops.set(rel, []);
    ops.get(rel)!.push({ ...op, id });
    if (op.at > (lastSeen.get(rel) ?? 0)) lastSeen.set(rel, op.at);
  };
  for (const file of transcripts) {
    let cwd = root;
    for (const line of linesOf(file)) {
      const isError = line.includes("\"is_error\":true");
      if (!isError && !(line.includes("\"tool_use\"") && names.some((name) => line.includes(name)))) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      if (typeof obj?.cwd === "string") cwd = obj.cwd;
      const at = Date.parse(obj?.timestamp) || 0;
      for (const block of Array.isArray(obj?.message?.content) ? obj.message.content : []) {
        if (block?.type === "tool_result" && block.is_error) failed.add(String(block.tool_use_id));
        if (block?.type !== "tool_use") continue;
        const input = block.input ?? {};
        const id = String(block.id);
        if (block.name === "Edit" || block.name === "MultiEdit" || block.name === "Write" || block.name === "NotebookEdit") {
          const p = input.file_path ?? input.notebook_path;
          if (typeof p !== "string") continue;
          const rel = relIn(root, path.resolve(cwd, p), cwd);
          if (!rel) continue;
          if (block.name === "Edit") add(rel, { at, edits: [input] }, id);
          else if (block.name === "MultiEdit" && Array.isArray(input.edits)) add(rel, { at, edits: input.edits }, id);
          else add(rel, { at, other: `a ${block.name} call` }, id);
        } else if (SHELL_TOOLS.has(block.name) && typeof input.command === "string") {
          for (const rel of shellWrites(input.command, cwd, root)) add(rel, { at, other: "a shell command" }, id);
        }
      }
    }
  }
  return new Map(rels.map((rel) => [rel, {
    ops: (ops.get(rel) ?? []).filter((op) => !failed.has(op.id)).sort((x, y) => x.at - y.at).map(({ id: _id, ...op }) => op as WriteOp),
    lastSeen: lastSeen.get(rel) ?? 0,
  }]));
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

/**
 * A session that wrote the file: its writes of it (writesTo), its newest write (attribution's), its client, and
 * whether it wrote the file since the file's last commit (`recent`).
 */
export type Writer = { id: string; writes: Writes; lastWrite: number; client: string; recent: boolean };

/** Every change `ours` makes to `base` is already in `frozen`. */
const holds = (frozen: string, base: string, ours: string) => merge3(frozen, base, ours) === frozen;

/**
 * A write that looks committed: every edit is an insertion beside its anchor (its new text keeps the old) whose new
 * text the committed file holds. A replacement or deletion proves nothing by text: its old text can be missing from the
 * committed file because it held another session's uncommitted line, not because the edit was committed.
 */
const looksCommitted = (base: string) => (op: WriteOp) =>
  !("other" in op) && op.edits.every((e) => typeof e?.new_string === "string" && typeof e?.old_string === "string" &&
    !!e.old_string && e.new_string.includes(e.old_string) && base.includes(e.new_string));

/**
 * `clean`: every write the used window leaves out looks committed. `opaque`: the writer wrote the file in a way no
 * replay follows (another client, writes its transcripts do not show, a Write or shell command since its last commit).
 */
type Replay = { ok: true; content: string; clean: boolean } | { ok: false; why: string; opaque: boolean };

/**
 * `base` with only `w`'s edits, or why they cannot be replayed. Every edit is replayed first, then those after each of
 * the file's last commit times in turn (`windows`, oldest first), and the first that lands and whose every change the
 * frozen file holds is used: a later window leaves out edits a commit already carries, which replay onto `base`
 * twice (an inserted line doubled) or not at all. `clean`: every write the used window leaves out looks committed, so
 * none of `w`'s uncommitted lines are missing from the result.
 */
function replayWriter(base: string, frozen: string, windows: number[], w: Writer): Replay {
  if (w.client !== "claude") return { ok: false, why: `${w.id} is a ${w.client} session, whose edits are not replayed`, opaque: true };
  const { ops, lastSeen } = w.writes;
  if (!ops.length || lastSeen < w.lastWrite) return { ok: false, why: `${w.id} wrote it in a way its transcripts do not show`, opaque: true };
  const opaque = ops.some((op) => "other" in op && op.at > (windows.at(-1) ?? 0));
  let failed: Replay = { ok: false, why: `${w.id} wrote it in a way its transcripts do not show`, opaque: true };
  for (const since of [0, ...windows]) {
    const from = ops.filter((op) => op.at > since);
    if (!from.length) break;
    const cut = replayEdits(base, from);
    if (!cut.ok) failed = { ok: false, why: `${w.id}'s edits do not replay: ${cut.why}`, opaque };
    else if (!holds(frozen, base, cut.content)) failed = { ok: false, why: `${w.id}'s lines were changed again since`, opaque };
    else return { ok: true, content: cut.content, clean: ops.filter((op) => op.at <= since).every(looksCommitted(base)) };
  }
  return failed;
}

/**
 * The session's own version of `rel` (see the header) and the writers whose lines stay out of it (`also`), or why it
 * cannot be cut. `windows` are the file's last commit times, oldest first. A writer in `others` counts only when its
 * replay leaves something uncommitted, or, not replaying, when it wrote the file since its last commit (`recent`).
 */
export function ownVersion(input: { base: string | null; frozen: string | null; windows: number[]; mine: Writer; others: Writer[] }): (OwnCut & { ok: false }) | { ok: true; content: string; also: string[] } {
  const { base, frozen, windows } = input;
  if (base === null) return { ok: false, why: "the file is new" };
  if (frozen === null) return { ok: false, why: "the file is deleted" };
  const own = replayWriter(base, frozen, windows, input.mine);
  if (!own.ok) return own;
  let all = own.content;
  const also: string[] = [];
  let opaque = false;
  for (const w of input.others) {
    const theirs = replayWriter(base, frozen, windows, w);
    if (!theirs.ok) {
      if (!w.recent) continue;
      // A writer whose edits replay but do not fit the file leaves lines nobody can place: the file goes in whole.
      if (!theirs.opaque) return theirs;
      opaque = true;
      also.push(w.id);
      continue;
    }
    if (theirs.content === base) continue;
    const merged = merge3(all, base, theirs.content);
    if (merged === null) return { ok: false, why: `${w.id}'s lines touch this session's` };
    all = merged;
    also.push(w.id);
  }
  if (all !== frozen && !opaque) return { ok: false, why: "it holds lines no session's edits account for" };
  // What the replays leave is taken as the opaque writer's only when none of it can be this session's.
  if (all !== frozen && !own.clean) return { ok: false, why: `${input.mine.id} wrote it earlier in a way no replay follows` };
  return { ok: true, content: own.content, also };
}
