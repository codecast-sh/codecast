// Moving a Codex thread between the two homes an account can run in.
//
// A profile that is the machine's signed-in account runs in the machine's own
// home, and the same profile, once another account is signed in, runs in its
// snapshot dir. Codex finds a thread by the rollout file in its own home's
// sessions dir, so a thread started in one home can only be resumed in the other
// after its rollout is copied there. The copy is by kind: the conversation
// records which kind it started in, and no path leaves this machine.
//
// The rollout alone is enough. Resume is by thread id, and Codex (checked at
// rust-v0.153.3, the version the app-server protocol types here come from, and
// at 0.179.0) resolves an id in thread-store's local resolver: live writer, then
// its SQLite state db, then a scan of sessions/ for a rollout whose file name
// ends in the id. A home with no state db row, or no db at all, takes the scan
// and repairs its own db from the hit. session_index.jsonl only carries legacy
// thread names. So the copy keeps the rollout file's name and place, and
// writes no index of its own.

import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { codexHomeOfKind } from "./codexProfileInventory.js";
import { keyedSerial } from "./invalidateSync.js";
import { recordedCodexPin } from "./codexTurnRecovery.js";
import { resolveCodexProfile, type CodexProfileServer, type ResolvedCodexProfile } from "./codexProfileLaunch.js";
import type { CodexHomePin, ProfileHomeKind } from "./profileShared.js";

const THREAD_ID = /^[A-Za-z0-9_-]{1,80}$/;

async function rolloutFiles(sessions: string, threadId: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(sessions, { recursive: true }) as string[];
  } catch {
    return [];
  }
  return names.filter((name) => {
    const base = path.basename(name);
    return base.startsWith("rollout-") && base.endsWith(`-${threadId}.jsonl`);
  });
}

/** The profile's own CODEX_HOME for a conversation running in it, else undefined
 *  (the machine's own home, which files are written to by default). */
export const ownHomeOf = (pin: CodexHomePin | undefined): string | undefined => pin?.home === "profile" ? codexHomeOfKind(pin.id, "profile") : undefined;

type Log = (line: string) => void;

/** A copy that never finished (a crash between copyFile and rename) and is not
 *  being written now: older than any copy in flight. */
const STALE_PART_MS = 60_000;

async function removeStaleParts(target: string): Promise<void> {
  const dir = path.dirname(target);
  const prefix = `${path.basename(target)}.`;
  try {
    for (const name of await fs.promises.readdir(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith(".part")) continue;
      const file = path.join(dir, name);
      const age = Date.now() - (await fs.promises.stat(file)).mtimeMs;
      if (age > STALE_PART_MS) await fs.promises.rm(file, { force: true });
    }
  } catch {}
}

/** One copy at a time per target file: rehydrate and a delivery can copy the same
 *  thread at once in one process. Checking the size and replacing the file are
 *  separate steps, so a slower copy would otherwise put its older bytes over a
 *  rollout Codex has already resumed from and added to. */
const oneCopyAtATime = keyedSerial();

/** Copies the thread's rollout files from one home to another, keeping their
 *  place under sessions/. A rollout only grows, so a copy already there is
 *  replaced only by a longer one. Returns how many files were copied
 *  (0 when the target already holds them). A file that cannot be copied leaves
 *  the thread where it was and is logged with the error code (no path). */
export async function copyThreadRollouts(fromHome: string, toHome: string, threadId: string, log?: Log): Promise<number> {
  if (!THREAD_ID.test(threadId) || path.resolve(fromHome) === path.resolve(toHome)) return 0;
  const from = path.join(fromHome, "sessions");
  let copied = 0;
  for (const name of await rolloutFiles(from, threadId)) {
    const source = path.join(from, name);
    const target = path.join(toHome, "sessions", name);
    try {
      const replaced = await oneCopyAtATime(path.resolve(target), async () => {
        const size = (await fs.promises.stat(source)).size;
        const had = await fs.promises.stat(target).then((s) => s.size, () => -1);
        if (had >= size) return false;
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await removeStaleParts(target);
        const part = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.part`;
        await fs.promises.copyFile(source, part);
        await fs.promises.rename(part, target);
        return true;
      });
      if (replaced) copied++;
    } catch (err) {
      log?.(`[codex-thread-home] could not copy rollout for thread ${threadId.slice(0, 8)}: ${(err as NodeJS.ErrnoException).code ?? "error"}`);
    }
  }
  return copied;
}

/** The thread's rollout follows its profile to the home the profile runs in
 *  now, when that is not the kind the thread was started in. Nothing is done
 *  for a pin of another profile, or one that is still current. */
export async function settleThreadHome(pin: CodexHomePin | undefined, now: CodexHomePin, threadId: string, log?: Log): Promise<boolean> {
  if (!pin || pin.id !== now.id || pin.home === now.home) return false;
  return (await copyThreadRollouts(codexHomeOfKind(pin.id, pin.home), codexHomeOfKind(now.id, now.home), threadId, log)) > 0;
}

/** For a thread the server says is missing from the home it was resumed in: where its rollout is.
 * - "copied": the other home's rollout was copied into this one, so a retry finds it.
 * - "present": it was already here and the server still calls it missing (a rollout Codex cannot
 *   read, or a resume that went to another home's server): a retry may find the same.
 * - "none": neither home has it. */
export type AdoptResult = "copied" | "present" | "none";

export async function adoptFromOtherHome(now: CodexHomePin, threadId: string, log?: Log): Promise<AdoptResult> {
  const other: ProfileHomeKind = now.home === "machine" ? "profile" : "machine";
  const here = codexHomeOfKind(now.id, now.home);
  if ((await copyThreadRollouts(codexHomeOfKind(now.id, other), here, threadId, log)) > 0) return "copied";
  return THREAD_ID.test(threadId) && (await rolloutFiles(path.join(here, "sessions"), threadId)).length > 0 ? "present" : "none";
}

/** How many times in a row a thread whose rollout is already in its home may be reported missing before
 *  it is let go: a retry that found it would have by then. */
export const ADOPT_MISS_LIMIT = 3;

/** What to tell the person when a thread is let go for that reason. */
export const stuckThreadMessage = "Codex could not reopen this conversation's thread in its profile. Send a message to start it again.";

/** Whether a conversation's record is kept after the server called its thread missing: yes while a
 *  retry can still find it (its rollout was just copied), and for the first few times the rollout was
 *  already there. Past ADOPT_MISS_LIMIT of those it is let go, with `error` for the session (`say`, once). */
export async function adoptMissingThread(pin: CodexHomePin, record: { threadId: string; adoptMisses?: number }, log?: Log, say?: (error: string) => void): Promise<{ keep: boolean; error?: string }> {
  const found = await adoptFromOtherHome(pin, record.threadId, log);
  if (found !== "present") return { keep: found === "copied" };
  record.adoptMisses = (record.adoptMisses ?? 0) + 1;
  if (record.adoptMisses < ADOPT_MISS_LIMIT) return { keep: true };
  log?.(`[codex-thread-home] thread ${record.threadId.slice(0, 8)} is still missing from its home after ${record.adoptMisses} tries; letting it go`);
  say?.(stuckThreadMessage);
  return { keep: false, error: stuckThreadMessage };
}

/** The profile a conversation's thread runs under, as this machine's record of
 *  the thread says (no server read), else as resolveCodexProfile finds it. When
 *  the profile's account has moved between the machine's home and its own since
 *  the thread was started, the thread's rollout follows it first. */
export async function resolveThreadProfile(
  server: CodexProfileServer,
  conversationId: string,
  record: { threadId: string; profile?: CodexHomePin; profileUnreadable?: true } | undefined,
  log?: Log,
): Promise<ResolvedCodexProfile | null> {
  const profile = await resolveCodexProfile(server, conversationId, undefined, undefined, recordedCodexPin(record));
  if (profile && record) await settleThreadHome(record.profile, { id: profile.id, home: profile.homeKind }, record.threadId, log);
  return profile;
}
