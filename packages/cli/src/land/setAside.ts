/**
 * Set a held file's edit aside so a shared checkout can follow upstream.
 *
 * A level is all or nothing (level.ts), so one uncommitted edit that does not
 * merge holds the whole checkout. When nobody is there to merge it (its writer
 * finished, or no session wrote it), the daemon does by itself what a person
 * would: keep the edit, take upstream's version, move on. No agent is started
 * and no model is called.
 *
 * The edit is kept as a commit on the checkout's HEAD holding exactly the held
 * files as they were on disk (binaries, modes, deletions and untracked files
 * included), under refs/codecast/set-aside/<time>-<sha>. The level is then
 * allowed to replace a file only while its disk still holds the blob that was
 * saved, so an edit made in between is never overwritten.
 *
 * The writer hears of it only if it comes back: tellResumed sends one brief
 * once its transcript moves again. A session that never resumes costs nothing.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { LEVEL_FORBID, LEVEL_TOLD_PATHS_MAX, shellWord } from "@codecast/shared/contracts/checkouts";
import { git, gitTry, SNAPSHOT_IDENTITY, snapshotAdd } from "../wipSnapshot.js";
import { worktreeBlobs } from "./level.js";
import type { SendBrief } from "./levelConflicts.js";

export const SET_ASIDE_REF_PREFIX = "refs/codecast/set-aside/";

/** Each saved path's blob, null for a file deleted here. */
export type Saved = { ref: string; blobs: Map<string, string | null> };

const literal = (p: string) => `:(literal)${p}`;

/** Commit `files` as they are on disk, on top of HEAD, under a ref of their own. The checkout and its index are untouched. */
export async function saveAside(root: string, files: string[], now = Date.now()): Promise<Saved> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-aside-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
    const head = await git(root, ["rev-parse", "HEAD"]);
    await git(root, ["read-tree", head], env);
    const present: string[] = [];
    const gone: string[] = [];
    for (const f of files) {
      let st: fs.Stats | null = null;
      try { st = fs.lstatSync(path.join(root, f)); } catch {}
      if (st && !st.isFile() && !st.isSymbolicLink()) throw new Error(`${f} is not a file here`);
      (st ? present : gone).push(f);
    }
    const list = path.join(dir, "paths");
    if (present.length) {
      fs.writeFileSync(list, present.map((p) => `${p}\0`).join(""), { mode: 0o600 });
      await snapshotAdd(root, ["--literal-pathspecs", "add", "-f", `--pathspec-from-file=${list}`, "--pathspec-file-nul"], env);
    }
    if (gone.length) await git(root, ["update-index", "--force-remove", "-z", "--stdin"], env, gone.map((p) => `${p}\0`).join(""));
    // Read back from what was saved, never from the disk again: these blobs are all the level may replace.
    const blobs = new Map<string, string | null>(files.map((f) => [f, null]));
    if (present.length) {
      for (const p of present) {
        const entry = await git(root, ["ls-files", "-s", "-z", "--", literal(p)], env);
        const sha = /^\d+ ([0-9a-f]+) 0\t/.exec(entry)?.[1];
        if (!sha) throw new Error(`${p} could not be saved`);
        blobs.set(p, sha);
      }
    }
    const tree = await git(root, ["write-tree"], env);
    const message = `Edits set aside so the checkout could follow upstream\n\n${files.join("\n")}\n`;
    const commit = await git(root, ["commit-tree", tree, "-p", head], { ...env, ...SNAPSHOT_IDENTITY }, message);
    const stamp = new Date(now).toISOString().replace(/\D/g, "").slice(0, 14);
    const ref = `${SET_ASIDE_REF_PREFIX}${stamp}-${commit.slice(0, 9)}`;
    await git(root, ["update-ref", ref, commit]);
    return { ref, blobs };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Forget a save the level turned out not to need: the files are still on disk as they were. */
export async function dropAside(root: string, ref: string): Promise<void> {
  await git(root, ["update-ref", "-d", ref]).catch(() => {});
}

/**
 * An edit set aside, until its reader has heard. `conversation` null: no session wrote it, so a finding says where it
 * is. `pending`: recorded before its level, which has not said how it ended. `transcript` null: tell now (the writer is still around); else once that transcript moves past `at`.
 */
export type Aside = { ref: string; files: string[]; at: number; conversation: string | null; transcript: string | null; next?: number; pending?: true };

/** A writer that has not come back in this long is not coming back. The ref stays. */
export const ASIDE_KEEP_MS = 14 * 86_400_000;
/** A transcript still settling as its edit is set aside (a late flush) is not a session resuming. */
const RESUMED_SLACK_MS = 60_000;
const ASIDE_RETRY_MS = 10 * 60_000;

function resumed(a: Aside): boolean {
  if (!a.transcript) return true;
  try { return fs.statSync(a.transcript).mtimeMs > a.at + RESUMED_SLACK_MS; } catch { return false; }
}

/** What the reader of a set-aside edit is told: which files, where the edit is, and that it may need nothing. */
export function asideWords(root: string, upstream: string | null, host: string, a: Aside): { title: string; body: string } {
  const main = upstream ?? "origin/main";
  const n = a.files.length;
  const one = n === 1;
  const at = `git -C ${shellWord(root)}`;
  const files = `${n} ${a.conversation ? "of your files" : `file${one ? "" : "s"} no session wrote`}`;
  return {
    title: `${path.basename(root)} on ${host}: ${files} ${one ? "was" : "were"} set aside to follow ${main}`,
    body: [
      `${one ? "This uncommitted edit" : "These uncommitted edits"} conflicted with ${main} and held the shared checkout ${root} behind it, so ${one ? "the file now holds" : "the files now hold"} ${main}'s version:`,
      ...a.files.slice(0, LEVEL_TOLD_PATHS_MAX).map((f) => `  ${f}`),
      ...(n > LEVEL_TOLD_PATHS_MAX ? [`  +${n - LEVEL_TOLD_PATHS_MAX} more`] : []),
      `The edit is saved whole in ${a.ref}: \`${at} diff ${a.ref}^ ${a.ref}\` shows it, and \`${at} show ${a.ref}:<file>\` prints a file as it was.`,
      `If the work already shipped or is no longer wanted, nothing is needed. If it is wanted, redo it on the current version; any other uncommitted files that went with it are still in the checkout.`,
      LEVEL_FORBID,
    ].join("\n"),
  };
}

/**
 * What became of an edit whose level never said (it threw, or the daemon stopped under it): the files whose disk no
 * longer holds what was saved were replaced; the rest still hold the edit. Null when none was, and the ref can go.
 */
export async function confirmAside(root: string, a: Aside): Promise<Aside | null> {
  const disk = await worktreeBlobs(root, a.files);
  const files: string[] = [];
  for (const f of a.files) if ((await gitTry(root, ["rev-parse", "--verify", "--quiet", `${a.ref}:${f}`])) !== (disk.get(f) ?? null)) files.push(f);
  const { pending: _p, ...rest } = a;
  return files.length ? { ...rest, files } : null;
}

/** Tell each reader whose time has come, once. Returns the edits still waiting for theirs. */
export async function tellResumed(root: string, asides: Aside[], deps: { sendBrief: SendBrief; finding: (title: string, body: string, a: Aside) => Promise<unknown>; upstream: string | null; host: string; now: number; log?: (line: string) => void }): Promise<Aside[]> {
  const waiting: Aside[] = [];
  const confirmed = await Promise.all(asides.map((a) => (a.pending ? confirmAside(root, a).catch(() => a) : a)));
  const live = new Set(confirmed.filter((a) => !!a).map((a) => a!.ref));
  for (const ref of new Set(asides.map((a) => a.ref))) if (!live.has(ref)) await dropAside(root, ref);
  for (const a of confirmed) {
    if (!a) continue;
    // Git could not say yet: asked again next pass.
    if (a.pending) { waiting.push(a); continue; }
    if (deps.now - a.at > ASIDE_KEEP_MS) continue;
    if (deps.now < (a.next ?? 0) || !resumed(a)) { waiting.push(a); continue; }
    const { title, body } = asideWords(root, deps.upstream, deps.host, a);
    const clientId = `level-aside:${createHash("sha256").update([root, a.ref, a.conversation ?? ""].join("\n")).digest("hex").slice(0, 24)}`;
    const outcome = a.conversation
      ? await deps.sendBrief(a.conversation, formatSessionMessage("codecast", `${title}\n\n${body}`, { name: "level sweep" }), clientId).catch(() => "failed" as const)
      : await deps.finding(title, body, a).then(() => "sent" as const, () => "failed" as const);
    if (outcome === "failed") waiting.push({ ...a, next: deps.now + ASIDE_RETRY_MS });
    else deps.log?.(`[LEVEL] ${root}: ${outcome === "sent" ? "told" : "cannot reach"} ${a.conversation ?? "a finding"} about ${a.ref}`);
  }
  return waiting;
}
