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
import { normalizeAntigravityToolCall } from "../antigravityTranscript.js";
import { getAllSyncRecords } from "../syncLedger.js";
import type { Frozen } from "../land/commitGroups.js";
import { git } from "../wipSnapshot.js";

type Replace = { old_string: string; new_string: string; replace_all?: boolean };
/** `text`: what a write no replay follows was given (the shell command, the Write's content). */
export type WriteOp = { at: number; edits: Replace[] } | { at: number; other: string; text?: string };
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
    let pendingAgy: string[] = [];
    for (const line of linesOf(file)) {
      const isClaudeError = line.includes("\"is_error\":true");
      const isAgyResult = pendingAgy.length > 0 && line.includes("\"GENERIC\"");
      const hasClaudeCall = line.includes("\"tool_use\"") && names.some((name) => line.includes(name));
      const hasAgyCall = line.includes("\"tool_calls\"") && line.includes("\"PLANNER_RESPONSE\"");
      if (!isClaudeError && !isAgyResult && !hasClaudeCall && !hasAgyCall) continue;
      let obj: any;
      try { obj = JSON.parse(line); } catch { continue; }
      if (typeof obj?.cwd === "string") cwd = obj.cwd;
      const at = Date.parse(obj?.timestamp ?? obj?.created_at) || 0;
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
          else add(rel, { at, other: `a ${block.name} call`, text: typeof input.content === "string" ? input.content : undefined }, id);
        } else if (SHELL_TOOLS.has(block.name) && typeof input.command === "string") {
          for (const rel of shellWrites(input.command, cwd, root)) add(rel, { at, other: "a shell command", text: input.command }, id);
        }
      }
      if (obj?.type === "GENERIC") {
        const id = pendingAgy.shift();
        const status = typeof obj.status === "string" ? obj.status.toUpperCase() : "";
        if (id && (status === "ERROR" || status === "CANCELED" || status === "CANCELLED")) failed.add(id);
      } else if (obj?.type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
        const step = typeof obj.step_index === "number" ? obj.step_index : 0;
        pendingAgy = [];
        obj.tool_calls.forEach((raw: any, i: number) => {
          const id = `agy-${step}-${i}`;
          pendingAgy.push(id);
          if (!raw || typeof raw !== "object" || typeof raw.name !== "string") return;
          let rawArgs: Record<string, unknown> = {};
          if (raw.args && typeof raw.args === "object" && !Array.isArray(raw.args)) rawArgs = raw.args;
          else if (typeof raw.args === "string") {
            try {
              const parsed = JSON.parse(raw.args);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rawArgs = parsed;
            } catch {}
          }
          const norm = normalizeAntigravityToolCall(raw.name, rawArgs);
          if (norm.name === "Edit" || norm.name === "MultiEdit" || norm.name === "Write") {
            const p = norm.input.file_path;
            if (typeof p !== "string") return;
            const rel = relIn(root, path.resolve(cwd, p), cwd);
            if (!rel) return;
            // Antigravity's edit_file replaces every occurrence of Target.
            if (norm.name === "Edit") add(rel, { at, edits: [{ ...(norm.input as any), replace_all: true }] }, id);
            else if (norm.name === "MultiEdit" && Array.isArray(norm.input.edits)) {
              add(rel, { at, edits: (norm.input.edits as any[]).map((e) => ({ ...e, replace_all: true })) }, id);
            } else {
              add(rel, { at, other: `a ${norm.name} call`, text: typeof norm.input.content === "string" ? norm.input.content : undefined }, id);
            }
          } else if (SHELL_TOOLS.has(norm.name) && typeof norm.input.command === "string") {
            for (const rel of shellWrites(norm.input.command, cwd, root)) add(rel, { at, other: "a shell command", text: norm.input.command }, id);
          }
        });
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

type Diff = { added: string[]; removed: string[] };

/** The lines a zero-context diff adds and removes, trimmed, blank ones left out. */
function diffLines(diff: string): Diff {
  const out: Diff = { added: [], removed: [] };
  let inHunk = false;
  for (const l of diff.split("\n")) {
    if (l.startsWith("diff --git ")) inHunk = false;
    else if (l.startsWith("@@")) inHunk = true;
    else if (inHunk && /^[+-]/.test(l) && l.slice(1).trim()) (l[0] === "+" ? out.added : out.removed).push(l.slice(1).trim());
  }
  return out;
}

/** Whether `text` holds `line` whole: between line ends, quotes or a written-out \n, never as part of a longer line. */
function holdsLine(text: string, line: string): boolean {
  for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + 1)) {
    if (/(?:^|\n|["'`]|\\n)[ \t]*$/.test(text.slice(Math.max(0, at - 200), at)) && /^[ \t]*(?:$|\r?\n|["'`]|\\n)/.test(text.slice(at + line.length, at + line.length + 200))) return true;
  }
  return false;
}

/** A line that only opens or closes a block (`}`, `});`, `} else {`): every block has one, so it says nothing of which block it was. */
const STRUCTURE = /^(?:\W|\b(?:else|try|finally|do|then|begin|end|done|fi|esac)\b)*$/;

/** Whether a diff takes away a line the commits `since` added, or puts back one they removed: somebody undoing what landed. */
const undoes = (diff: Diff, since: Diff) => {
  const both = (a: string[], b: string[]) => a.some((l) => !STRUCTURE.test(l) && b.includes(l));
  return both(diff.removed, since.added) || both(diff.added, since.removed);
};

/**
 * Whether these calls spell out every line of an uncommitted diff: a python heredoc replacing one line with another
 * holds both, and no replay follows it. An Edit says which way each line went; a shell command does not, so a diff
 * that undoes a commit made after the calls is ruled out first (undoes).
 */
function spelledOut(diff: Diff, ops: WriteOp[]): boolean {
  if (![...diff.added, ...diff.removed].some((l) => /\w{3}/.test(l))) return false;
  const given = (way: "old_string" | "new_string") => ops.flatMap((op) => ("other" in op ? [op.text ?? ""] : op.edits.map((e) => e?.[way] ?? "")));
  const [olds, news] = [given("old_string"), given("new_string")];
  return diff.removed.every((l) => olds.some((t) => holdsLine(t, l))) && diff.added.every((l) => news.some((t) => holdsLine(t, l)));
}

/** What `rel` differs by from `base` in the frozen tree, and what the commits made to it since `at` (ms) changed; null when git cannot say. */
function diffsOf(root: string, frozen: Frozen, rel: string, at: number): { diff: Diff; since: Diff } | null {
  // The options come right after the command: past a `--` git reads them as paths, and says nothing.
  const run = (command: string, ...args: string[]) => {
    const r = spawnSync("git", ["-C", root, command, "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", ...args], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : null;
  };
  const blob = frozen.changes.find((c) => c.path === rel)?.blob;
  const now = blob ? run("diff", `${frozen.base}:${rel}`, blob) : null;
  const log = now === null ? null : run("log", "-p", "-m", "--format=", `--since=${Math.floor(at / 1000)}`, frozen.base, "--", `:(top,literal)${rel}`);
  return now === null || log === null ? null : { diff: diffLines(now), since: diffLines(log) };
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
  if (w.client !== "claude" && w.client !== "antigravity") return { ok: false, why: `${w.id} is a ${w.client} session, whose edits are not replayed`, opaque: true };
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

/** How many of a file's last commits a writer's edits are replayed from (replayWriter). */
const REPLAY_WINDOWS = 3;

/** Each path's last commit times on HEAD (ms), oldest first, up to REPLAY_WINDOWS; a path no commit holds is absent. */
async function lastCommitTimes(root: string, paths: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  for (const p of paths) {
    const times = (await git(root, ["log", `-${REPLAY_WINDOWS}`, "--format=%ct", "HEAD", "--", p]).catch(() => ""))
      .split("\n").map(Number).filter(Boolean).map((t) => t * 1000).sort((a, b) => a - b);
    if (times.length) out.set(p, times);
  }
  return out;
}

/**
 * A blob's text (`<rev>:<path>` or a blob id): null when there is none, undefined when it is not UTF-8, since a
 * lossy decode would write different bytes back on the lines nobody touched.
 */
function gitText(root: string, spec: string): string | null | undefined {
  const r = spawnSync("git", ["-C", root, "cat-file", "blob", spec], { maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return null;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(r.stdout); } catch { return undefined; }
}

export type SharedFile = { path: string; also: string[]; why: string };

/**
 * The session's files in a frozen checkout and its own lines in them. `owns`: a changed file is the session's when it
 * wrote it since the file's last commit, or (another change landed on the file since) its earlier edits replay onto it
 * and are still uncommitted; only `eligible` files are tried the second way. `cut`: for each kept file another session
 * also wrote, its blob holding only the session's lines (`cuts`), its being already committed (`unchanged`), or why
 * it goes in whole (`shared`). `tangled`: why an eligible file the session does not own by the second way still
 * holds its uncommitted lines, which another writer's cannot be told apart from (undefined for any other file).
 */
export async function ownLinesOf(input: { root: string; frozen: Frozen; sessions: SessionEdits[]; mine: SessionEdits; idOf: (s: SessionEdits) => string; eligible: (p: string) => boolean }) {
  const { root, frozen, sessions, mine, idOf } = input;
  const changed = frozen.changes.map((c) => c.path);
  const commits = await lastCommitTimes(root, changed);
  // A write is in a file's uncommitted diff when it came after the file's last commit; one after the oldest of its
  // last few commits may still be.
  const inDiff = (s: SessionEdits, p: string) => (s.edits.get(p) ?? 0) > (commits.get(p)?.at(-1) ?? 0);
  const mayHold = (s: SessionEdits, p: string) => (s.edits.get(p) ?? 0) > (commits.get(p)?.[0] ?? 0);
  // Each writer's transcripts are read once, for every changed file: a long session's run to hundreds of MB.
  const writesOf = new Map<SessionEdits, Map<string, Writes>>();
  const writer = (s: SessionEdits, p: string): Writer => {
    if (!writesOf.has(s)) writesOf.set(s, writesTo(sessionTranscripts(s), root, changed));
    return { id: idOf(s), writes: writesOf.get(s)!.get(p) ?? { ops: [], lastSeen: 0 }, lastWrite: s.edits.get(p) ?? 0, client: s.client, recent: inDiff(s, p) };
  };
  const othersOf = (p: string) => sessions.filter((s) => s !== mine && mayHold(s, p));
  const texts = (p: string) => {
    const blob = frozen.changes.find((c) => c.path === p)?.blob;
    return { base: gitText(root, `${frozen.base}:${p}`), now: blob ? gitText(root, blob) : null };
  };
  const ownCuts = new Map<string, ReturnType<typeof ownVersion>>();
  const cutOf = (p: string) => {
    if (!ownCuts.has(p)) {
      const { base, now } = texts(p);
      ownCuts.set(p, base === undefined || now === undefined
        ? { ok: false, why: "it is not UTF-8 text" }
        : ownVersion({ base, frozen: now, windows: commits.get(p) ?? [], mine: writer(mine, p), others: othersOf(p).map((s) => writer(s, p)) }));
    }
    return ownCuts.get(p)!;
  };
  // A file whose last commit came after the session's edits, where those edits replay and are still uncommitted but
  // another writer's lines cannot be told apart from them: neither the session's to take whole nor to drop unsaid.
  const tangled = new Map<string, string>();
  const spelled = new Set<string>();
  const regained = new Set(changed.filter((p) => {
    if (inDiff(mine, p) || !mine.edits.has(p) || !input.eligible(p)) return false;
    // Every uncommitted line is one the session's own calls spell out, and nobody wrote the file since its last commit:
    // whole and its own, however many commits came after (ct-116144: a python heredoc's three lines in a file another
    // session changed and committed).
    const { ops } = writer(mine, p).writes;
    const d = diffsOf(root, frozen, p, ops[0]?.at ?? mine.edits.get(p)!);
    const undone = !!d && undoes(d.diff, d.since);
    if (d && !undone && !sessions.some((s) => s !== mine && inDiff(s, p)) && spelledOut(d.diff, ops)) { spelled.add(p); return true; }
    if (!mayHold(mine, p)) return false;
    const own = cutOf(p);
    if (own.ok) return own.content !== texts(p).base;
    const { base, now } = texts(p);
    // A file the session wrote only in ways no replay follows (a script, a codemod, a formatter) cannot be cut, and a
    // commit since cannot tell its lines from the commit's. Still changed with no other session writing it since its
    // earlier commits, what is left uncommitted is the session's: it goes in whole. Before, it dropped out of the change
    // unsaid (ct-112973: a python heredoc's file, committed around by two other changes before the run). A diff that
    // undoes one of those commits is a person's, or a command's no transcript names.
    const mineNow = writer(mine, p);
    const unreplayable = !mineNow.writes.ops.length || mineNow.writes.ops.some((op) => "other" in op);
    if (unreplayable && !undone && !othersOf(p).length && typeof base === "string" && typeof now === "string" && now !== base) return true;
    const alone = typeof base === "string" && typeof now === "string" ? replayWriter(base, now, commits.get(p) ?? [], writer(mine, p)) : null;
    if (alone?.ok && alone.content !== base) tangled.set(p, own.why);
    return false;
  }));
  const cut = (kept: readonly string[]) => {
    const cuts = new Map<string, string>();
    const unchanged = new Set<string>();
    const shared: SharedFile[] = [];
    for (const p of kept) {
      if (spelled.has(p)) continue;
      const others = othersOf(p);
      if (!others.length && !regained.has(p)) continue;
      const own = cutOf(p);
      // Nobody else's lines are in it: it goes in as it is. A cut that fails with no other session writing the file
      // since its last commit goes in whole unnamed, as it did before writers from earlier commits were looked at.
      const recent = others.filter((s) => inDiff(s, p)).map(idOf);
      if (own.ok ? !own.also.length && !regained.has(p) : !recent.length) continue;
      const blob = own.ok && own.content !== texts(p).base ? spawnSync("git", ["-C", root, "hash-object", "-w", "--stdin"], { input: own.content, encoding: "utf-8" }) : null;
      if (!own.ok) shared.push({ path: p, also: recent, why: own.why });
      else if (!blob) unchanged.add(p);
      else if (blob.status !== 0) shared.push({ path: p, also: own.also, why: `its cut could not be stored: ${blob.stderr.trim()}` });
      else cuts.set(p, blob.stdout.trim());
    }
    return { cuts, unchanged, shared };
  };
  return { owns: (p: string) => inDiff(mine, p) || regained.has(p), cut, tangled: (p: string) => tangled.get(p) };
}
