/**
 * Data sync: keeps the folders a person's repos declare ([host] data in
 * .codecast/workspace.toml) the same on every machine they use, through the
 * index in convex/dataSync.ts.
 *
 * One pass, under a lock: read every change other machines committed since the
 * last pass and apply it, then send what changed here. The state file holds,
 * per file, the version this machine and the index last agreed on (the base).
 * A file that changed on one side only takes that side's version. A file that
 * changed on both takes the newer write, and the other version is kept in
 * ~/.codecast/data-sync/conflicts, never lost. A file being written right now
 * (modified in the last two seconds, or a `*.tmp`) waits for the next pass.
 *
 * After a hold on the folders was switched off (convex/lib/dataSyncHold.ts), a
 * machine goes on sending only new files until it has compared every file with
 * the index once (catchUp). Its state file then names that switch. A machine
 * without the file, or with another machine's, compares again.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DATA_SYNC_MAX_FILE_BYTES, DATA_SYNC_PAGE, dataRelProblem } from "@codecast/shared/contracts/dataSync";

export interface RemoteRow {
  folder: string;
  rel: string;
  sha256: string;
  size: number;
  mtime: number;
  deleted: boolean;
  seq: number;
  device_id: string | null;
  url: string | null;
}

/** A row as the comparison after a hold reads it. */
export interface CatchUpRow extends RemoteRow {
  /** From before the hold was switched off. */
  before_off: boolean;
  /** What this machine itself has open on the held list for this file. */
  open_here: "deleted" | "changed" | null;
}

/** What the comparison after a hold replaced and removed here, each set aside first, and how many of this machine's own entries are still open. */
export interface CaughtUp { replaced: number; removed: number; held: number }

/** How a level machine reads and commits: the switch it compared its files for, and the last seq it has read. */
export interface Level { level: number; seen: number }

export interface CommitChange {
  folder: string;
  rel: string;
  sha256: string;
  size: number;
  mtime: number;
  deleted: boolean;
  storage_id?: string;
  /** The content of the shared version this change was made from. Only a level machine says it. */
  base?: string;
}

/** What the engine needs from the server; convexApi.ts is the real one, tests pass an in-memory one. */
export interface DataSyncApi {
  /** This machine's id, which binds the state file to it. */
  device?: string;
  declareFolders(folders: Array<{ path: string; declared_by?: string }>): Promise<void>;
  folders(): Promise<Array<{ path: string; declared_by: string | null; bytes: number; files: number; level_at?: number }>>;
  /** Every row, page by page; null when there is nothing to compare for. */
  catchUp?(cursor: string | null): Promise<{ level_at: number; head: number; cursor: string | null; rows: CatchUpRow[] } | null>;
  /** Says that this machine has compared its files, and what that changed, for the person to hear. */
  caughtUp?(news: CaughtUp): Promise<unknown>;
  changes(since: number, level?: number): Promise<{ rows: RemoteRow[]; more: boolean }>;
  knownContents(shas: string[]): Promise<string[]>;
  upload(bytes: Buffer): Promise<string>;
  commit(changes: CommitChange[], at?: Level): Promise<{ seqs: number[]; outcomes?: Array<"ok" | "held" | "behind"> }>;
  download(url: string): Promise<Buffer>;
}

/**
 * A file as this machine last agreed on it with the index: its content and the
 * stats that prove it has not changed since. `apart`: this content is this
 * machine's own and the index has another one, or a deletion. Nobody is sent it
 * by itself, and when a shared version arrives this one is kept aside.
 */
interface BaseEntry { sha: string; size: number; mtimeMs: number; ctimeMs?: number; ino?: number; apart?: boolean }
interface SyncState {
  cursor: number;
  folders: Record<string, { files: Record<string, BaseEntry> }>;
  /** The switch of a hold this machine has compared its files for. The cursor is there twice: a cast that does not know the comparison moves only the other one. */
  level?: { at: number; device: string | null; cursor: number };
  /** What a comparison that is not through yet has replaced and removed, so one that breaks off is still told whole. */
  comparing?: { at: number; replaced: number; removed: number };
}

/** An index version this machine has read and decided against: no file has these stats, so the local one is read and sent as a change of it. */
const seenVersion = (sha: string): BaseEntry => ({ sha, size: -1, mtimeMs: -1 });

export interface SyncOptions {
  home: string;
  /** Where the state, the lock and kept conflicts live (~/.codecast/data-sync). */
  stateDir: string;
  api: DataSyncApi;
  now?: () => number;
  log?: (line: string) => void;
}

export interface SyncReport {
  folders: string[];
  pulled: number;
  pushed: number;
  deletedHere: number;
  conflicts: string[];
  skipped: string[];
  /** What a level machine sent and the server put on the held list. */
  held: string[];
}

/** A write younger than this may still be in progress. */
const SETTLE_MS = 2_000;
const IN_FLIGHT = /(?:\.tmp|\.partial|~)$/;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Transfers in flight at once. */
const PARALLEL = 8;

/** Runs `fn` over `items`, at most `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

function readState(file: string): SyncState {
  try {
    const s = JSON.parse(fs.readFileSync(file, "utf8")) as SyncState;
    if (typeof s.cursor === "number" && s.folders) return s;
  } catch { /* a first pass, or a damaged file: start over, which only re-reads */ }
  return { cursor: 0, folders: {} };
}

function writeState(file: string, state: SyncState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

/** This machine's copy of one file now: null when it is absent. */
function localFile(abs: string, base: BaseEntry | undefined): BaseEntry | null {
  let st: fs.Stats;
  try { st = fs.lstatSync(abs); } catch { return null; }
  if (!st.isFile()) return null;
  const stats = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
  // Unchanged stats mean unchanged bytes, so the base's sha stands without a read. Size and mtime
  // alone miss a same-size edit within the same millisecond; any write or rename moves ctime or the inode.
  if (base && base.size === st.size && base.mtimeMs === st.mtimeMs && base.ctimeMs === st.ctimeMs && base.ino === st.ino) return { ...base };
  return { sha: sha256(fs.readFileSync(abs)), ...stats };
}

/** The stats of a file this pass just wrote, as its base. */
function statsOf(abs: string): Omit<BaseEntry, "sha"> {
  const st = fs.statSync(abs);
  return { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
}

/** Every regular file under `root`, by its path inside it. Links are not followed: what syncs is the folder's own files. */
function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, prefix: string) => {
    let names: fs.Dirent[];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      if (d.name === ".git" || d.name === ".DS_Store") continue;
      const rel = prefix ? `${prefix}/${d.name}` : d.name;
      if (d.isDirectory()) visit(path.join(dir, d.name), rel);
      else if (d.isFile()) out.push(rel);
    }
  };
  visit(root, "");
  return out.sort();
}

/** Removes the folders a deletion emptied, up to (not including) the synced folder itself. */
function removeEmptyParents(dir: string, root: string): void {
  for (let d = dir; d.startsWith(`${root}/`); d = path.dirname(d)) {
    try { fs.rmdirSync(d); } catch { return; }
  }
}

function writeAtomic(abs: string, bytes: Buffer, mtime: number): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.cast-data-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o644 });
    fs.utimesSync(tmp, new Date(mtime), new Date(mtime));
    fs.renameSync(tmp, abs);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    // A folder a tool made read-only (a captured snapshot) still takes the version another machine wrote.
    if ((err as NodeJS.ErrnoException).code !== "EACCES") throw err;
    fs.chmodSync(path.dirname(abs), 0o755);
    writeAtomic(abs, bytes, mtime);
  }
}

/**
 * What the comparison after a hold does with one file. It never removes the
 * last copy of anything: a deletion from before the switch is carried out
 * nowhere, one from after it only where the file is the deleted one, and what
 * is replaced or removed is kept aside first.
 */
export function catchUpStep(row: CatchUpRow, local: { sha: string; mtimeMs: number } | null, unsent: boolean): "agreed" | "gone" | "take" | "remove" | "apart" {
  if (!local) return row.deleted || row.open_here === "deleted" ? "gone" : "take";
  if (!row.deleted && local.sha === row.sha256) return "agreed";
  if (unsent) return "apart";
  if (row.deleted) return !row.before_off && !row.open_here && local.sha === row.sha256 ? "remove" : "apart";
  // This machine's own change is on the list. A newer one than the shared version stays here until somebody picks.
  return row.open_here === "changed" && local.mtimeMs >= row.mtime ? "apart" : "take";
}

export async function syncOnce(o: SyncOptions): Promise<SyncReport> {
  const log = o.log ?? (() => {});
  const now = o.now ?? Date.now;
  const stateFile = path.join(o.stateDir, "state.json");
  const state = readState(stateFile);
  const report: SyncReport = { folders: [], pulled: 0, pushed: 0, deletedHere: 0, conflicts: [], skipped: [], held: [] };
  const folderRows = await o.api.folders();
  const folders = folderRows.map((f) => f.path);
  const device = o.api.device ?? null;
  const levelAt = folderRows.find((f) => f.level_at !== undefined)?.level_at;
  const proof = state.level;
  const level = proof && proof.at === levelAt && proof.device === device && proof.cursor === state.cursor ? levelAt : undefined;
  const save = () => {
    if (level !== undefined) state.level = { at: level, device, cursor: state.cursor };
    writeState(stateFile, state);
  };
  report.folders = folders;
  const declared = new Set(folders);
  const filesOf = (folder: string) => (state.folders[folder] ??= { files: {} }).files;
  const abs = (folder: string, rel: string) => path.join(o.home, folder, rel);

  const keepAside = (folder: string, rel: string, bytes: Buffer, from: string, why = `both machines changed ${folder}/${rel}; the older copy is in`) => {
    const dest = path.join(o.stateDir, "conflicts", folder, `${rel}.${from}.${new Date(now()).toISOString().replace(/[:.]/g, "-")}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
    report.conflicts.push(`${folder}/${rel}`);
    log(`${why} ${dest}`);
  };
  const keepOwn = (row: RemoteRow) => keepAside(row.folder, row.rel, fs.readFileSync(abs(row.folder, row.rel)), "this-machine", `${row.folder}/${row.rel} was ${row.deleted ? "deleted" : "replaced by the shared version"}; the copy from here is in`);
  const fetchVerified = async (row: RemoteRow): Promise<Buffer> => {
    if (!row.url) throw new Error(`${row.folder}/${row.rel} has no stored content`);
    const bytes = await o.api.download(row.url);
    if (sha256(bytes) !== row.sha256) throw new Error(`${row.folder}/${row.rel}: downloaded bytes do not match sha256 ${row.sha256.slice(0, 12)}`);
    return bytes;
  };
  const take = async (row: RemoteRow) => {
    const target = abs(row.folder, row.rel);
    writeAtomic(target, await fetchVerified(row), row.mtime);
    filesOf(row.folder)[row.rel] = { sha: row.sha256, ...statsOf(target) };
    report.pulled++;
  };
  const removeHere = (row: RemoteRow) => {
    const target = abs(row.folder, row.rel);
    fs.rmSync(target, { force: true });
    removeEmptyParents(path.dirname(target), path.join(o.home, row.folder));
    delete filesOf(row.folder)[row.rel];
    report.deletedHere++;
  };
  const mine = <R extends RemoteRow>(rows: R[]) => rows.filter((row) => declared.has(row.folder) && !dataRelProblem(row.rel));

  // 1. What other machines wrote.
  for (;;) {
    const page = await o.api.changes(state.cursor, level);
    // The index keeps one row per file, so the rows of a page touch distinct files and can be applied side by side.
    await pool(mine(page.rows), PARALLEL, async (row) => {
      const files = filesOf(row.folder);
      const base = files[row.rel];
      const target = abs(row.folder, row.rel);
      const local = localFile(target, base);
      const agreed = row.deleted ? local === null : local?.sha === row.sha256;
      // The row changed the file only if it differs from the version both sides last agreed on;
      // otherwise it is this machine's own commit coming back, and a local edit since goes out below.
      const remoteChanged = row.deleted ? base !== undefined : row.sha256 !== base?.sha;
      if (agreed) {
        if (row.deleted) delete files[row.rel];
        else files[row.rel] = { ...local!, apart: undefined };
      } else if (local && base?.apart) {
        // The version here was never the shared one. A deletion was not of this file, so it stays.
        if (row.deleted) return;
        keepOwn(row);
        await take(row);
      } else if (remoteChanged) {
        const changedHere = base ? local === null || local.sha !== base.sha : local !== null;
        const remoteWins = !changedHere || row.mtime >= (local?.mtimeMs ?? 0);
        if (remoteWins) {
          if (changedHere && local) keepAside(row.folder, row.rel, fs.readFileSync(target), "this-machine");
          if (row.deleted) removeHere(row);
          else await take(row);
        } else if (!row.deleted) {
          // This machine's newer write stands and goes out below; the other version is kept.
          keepAside(row.folder, row.rel, await fetchVerified(row), row.device_id ?? "other-machine");
          if (level !== undefined) files[row.rel] = seenVersion(row.sha256);
        }
      }
    });
    for (const row of page.rows) state.cursor = Math.max(state.cursor, row.seq);
    save();
    if (!page.more) break;
  }

  // 2. What this machine wrote.
  const pending: Array<CommitChange & { bytes?: Buffer; sent?: BaseEntry }> = [];
  const madeFrom = (base: BaseEntry | undefined) => (level !== undefined && base && !base.apart ? { base: base.sha } : {});
  for (const folder of folders) {
    const files = filesOf(folder);
    const root = path.join(o.home, folder);
    const present = new Set<string>();
    for (const rel of walk(root)) {
      present.add(rel);
      if (IN_FLIGHT.test(rel) || dataRelProblem(rel)) continue;
      const st = fs.lstatSync(path.join(root, rel));
      if (now() - st.mtimeMs < SETTLE_MS) continue;
      if (st.size > DATA_SYNC_MAX_FILE_BYTES) { report.skipped.push(`${folder}/${rel} (over ${DATA_SYNC_MAX_FILE_BYTES / 2 ** 20} MiB)`); continue; }
      const base = files[rel];
      const local = localFile(path.join(root, rel), base);
      if (!local || local.sha === base?.sha) {
        if (local && base) files[rel] = { ...local, apart: base.apart };
        continue;
      }
      // The bytes sent are the bytes hashed: a write between two reads would otherwise claim a sha the upload does not have.
      const bytes = fs.readFileSync(path.join(root, rel));
      const sent = { ...local, sha: sha256(bytes), size: bytes.length };
      pending.push({ folder, rel, sha256: sent.sha, size: sent.size, mtime: Math.round(local.mtimeMs), deleted: false, bytes, sent, ...madeFrom(base) });
    }
    for (const rel of Object.keys(files)) {
      if (!present.has(rel)) pending.push({ folder, rel, sha256: files[rel]!.sha, size: 0, mtime: now(), deleted: true, ...madeFrom(files[rel]) });
    }
  }
  for (let i = 0; i < pending.length; i += DATA_SYNC_PAGE) {
    const batch = pending.slice(i, i + DATA_SYNC_PAGE);
    const known = new Set(await o.api.knownContents(batch.filter((c) => !c.deleted).map((c) => c.sha256)));
    const uploaded = new Map<string, string>();
    const toSend = [...new Map(batch.filter((c) => !c.deleted && !known.has(c.sha256)).map((c) => [c.sha256, c] as const)).values()];
    await pool(toSend, PARALLEL, async (c) => { uploaded.set(c.sha256, await o.api.upload(c.bytes!)); });
    const changes = batch.map(({ bytes: _b, sent: _s, ...c }) => ({ ...c, ...(uploaded.has(c.sha256) && !c.deleted ? { storage_id: uploaded.get(c.sha256) } : {}) }));
    const { outcomes } = await o.api.commit(changes, level === undefined ? undefined : { level, seen: state.cursor });
    for (const [i, c] of batch.entries()) {
      // The index has a newer version than the last one read here: the next pass reads it and settles the two.
      if (outcomes?.[i] === "behind") continue;
      const files = filesOf(c.folder);
      if (c.deleted) delete files[c.rel];
      else files[c.rel] = { ...c.sent!, apart: outcomes?.[i] === "held" || undefined };
      if (outcomes?.[i] === "held") report.held.push(`${c.folder}/${c.rel}`);
      else report.pushed++;
    }
    save();
  }
  save();

  // 3. After a hold was switched off: once, every file against the index. What differs here is on the held list by now.
  if (levelAt !== undefined && level === undefined && o.api.catchUp) {
    let head: number | undefined;
    let held = 0;
    const comparing = (state.comparing = state.comparing?.at === levelAt ? state.comparing : { at: levelAt, replaced: 0, removed: 0 });
    for (let cursor: string | null = null; ;) {
      const page = await o.api.catchUp(cursor);
      if (!page || page.level_at !== levelAt) return report;
      head ??= page.head;
      await pool(mine(page.rows), PARALLEL, async (row) => {
        if (row.open_here) held++;
        const files = filesOf(row.folder);
        const base = files[row.rel];
        const local = localFile(abs(row.folder, row.rel), base);
        const unsent = !!local && local.sha !== base?.sha;
        const step = catchUpStep(row, local, unsent);
        if (step === "agreed") files[row.rel] = { ...local!, apart: undefined };
        else if (step === "gone") delete files[row.rel];
        else if (step === "apart") files[row.rel] = { ...(unsent ? base ?? seenVersion(row.sha256) : local!), apart: true };
        else {
          if (local) keepOwn(row);
          if (step === "take") await take(row);
          else removeHere(row);
          if (local) comparing[step === "take" ? "replaced" : "removed"]++;
        }
      });
      writeState(stateFile, state);
      cursor = page.cursor;
      if (!cursor) break;
    }
    await o.api.caughtUp?.({ replaced: comparing.replaced, removed: comparing.removed, held });
    delete state.comparing;
    state.cursor = Math.max(state.cursor, head!);
    state.level = { at: levelAt, device, cursor: state.cursor };
    writeState(stateFile, state);
    log("compared every shared file with the index after the hold was switched off");
  }
  return report;
}
