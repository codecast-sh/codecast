/**
 * Whether a typecheck watcher's last finished pass is about the tree on disk:
 * the program its build info records, compared with the files and globs as
 * they are now. Split from check.ts, which re-exports it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { tscFileVersion } from "./tscFileVersion.js";
import { buildInfoPath, tscInTree } from "./check.js";

/** The program a watcher's last pass recorded: its files, and what tsc knew of each. */
export function readBuildInfo(dir: string): { fileNames: unknown[]; fileInfos: unknown[]; root: unknown[] } | null {
  type Program = { fileNames?: unknown; fileInfos?: unknown; root?: unknown };
  try {
    const info = JSON.parse(fs.readFileSync(buildInfoPath(dir), "utf-8")) as Program & { program?: Program };
    // TypeScript before 5.6 nests the program under `program`.
    const { fileNames, fileInfos, root } = info.program ?? info;
    return Array.isArray(fileNames) ? { fileNames, fileInfos: Array.isArray(fileInfos) ? fileInfos : [], root: Array.isArray(root) ? root : [] } : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Whether a pass checked the files on disk
// ---------------------------------------------------------------------------

/** Each file's stat and version when last read, so an unchanged file is not hashed on every ask. */
type DiskVersions = Record<string, [mtimeMs: number, size: number, ino: number, version: string]>;
export const diskVersionsPath = (dir: string): string => path.join(dir, "disk-versions.json");

/**
 * The program's files whose content on disk is not what the last finished
 * pass checked. tsc records every file's version in the build info it writes
 * as a pass ends, so this compares the pass with the disk directly, whatever
 * tsc's file watching heard. Null when there is nothing to compare: no pass
 * has written build info, or it records no content versions.
 */
export function filesNotAsChecked(dir: string, now = Date.now()): string[] | null {
  const program = readBuildInfo(dir);
  if (!program) return null;
  const { fileNames, fileInfos } = program;
  let known: DiskVersions = {};
  try {
    known = JSON.parse(fs.readFileSync(diskVersionsPath(dir), "utf-8"));
  } catch {}
  const read: DiskVersions = {};
  const differ: string[] = [];
  let compared = 0;
  fileInfos.forEach((entry, i) => {
    const recorded = typeof entry === "string" ? entry : (entry as { version?: unknown } | null)?.version;
    const name = fileNames[i];
    if (typeof recorded !== "string" || !/^[0-9a-f]{64}$/.test(recorded) || typeof name !== "string") return;
    compared++;
    const file = path.resolve(dir, name);
    let version: string;
    try {
      const st = fs.statSync(file);
      const was = known[file];
      version = was && was[0] === st.mtimeMs && was[1] === st.size && was[2] === st.ino ? was[3] : tscFileVersion(fs.readFileSync(file));
      // A file written within the clock's last two seconds can be written
      // again with the same stat, so its version is read afresh next time.
      if (now - st.mtimeMs > 2_000) read[file] = [st.mtimeMs, st.size, st.ino, version];
    } catch {
      differ.push(file);
      return;
    }
    if (version !== recorded) differ.push(file);
  });
  if (!compared) return null;
  try {
    const tmp = `${diskVersionsPath(dir)}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(read));
    fs.renameSync(tmp, diskVersionsPath(dir));
  } catch {}
  return differ;
}

type TypeScriptModule = typeof import("typescript");
const typescriptModules = new Map<string, TypeScriptModule | null>();

/** The TypeScript the project's tsc runs, loaded as a module so its config is read the way tsc reads it; null when the tree has none. */
export function treeTypeScript(root: string, tsconfig: string): TypeScriptModule | null {
  const bin = tscInTree(root, tsconfig);
  if (!bin) return null;
  let lib: string;
  try {
    lib = path.join(path.dirname(fs.realpathSync(bin)), "../lib/typescript.js");
  } catch {
    return null;
  }
  if (!typescriptModules.has(lib)) {
    try {
      typescriptModules.set(lib, createRequire(lib)(lib) as TypeScriptModule);
    } catch {
      typescriptModules.set(lib, null);
    }
  }
  return typescriptModules.get(lib) ?? null;
}

/**
 * What changed that the last pass's build info does not list: a file the
 * config's globs take in now and the pass did not (a new file nothing
 * imports yet), and a config file written since the pass began (the
 * tsconfig and every config it extends). Empty when the tree's TypeScript
 * cannot be loaded or the build info names no roots.
 */
export function unlistedChanges(dir: string, root: string, tsconfig: string, passStartedAt?: number): string[] {
  const program = readBuildInfo(dir);
  const ts = program?.root.length ? treeTypeScript(root, tsconfig) : null;
  if (!program || !ts) return [];
  const key = (file: string) => (ts.sys.useCaseSensitiveFileNames ? path.resolve(file) : path.resolve(file).toLowerCase());
  const recorded = new Set<string>();
  const add = (id: unknown) => {
    const name = typeof id === "number" ? program.fileNames[id - 1] : null;
    if (typeof name === "string") recorded.add(key(path.resolve(dir, name)));
  };
  for (const entry of program.root) {
    if (typeof entry === "number") add(entry);
    else if (Array.isArray(entry) && typeof entry[0] === "number" && typeof entry[1] === "number") for (let id = entry[0]; id <= entry[1]; id++) add(id);
  }
  const config = path.join(root, tsconfig);
  const parsed = ts.getParsedCommandLineOfConfigFile(config, undefined, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  if (!parsed) return [];
  // A file the config names that is not on disk is the project's own error (TS6053 on every pass), not a change the pass missed.
  const changed = parsed.fileNames.filter((f) => !recorded.has(key(f)) && fs.existsSync(f));
  if (passStartedAt) {
    const extended = (parsed.options.configFile as { extendedSourceFiles?: string[] } | undefined)?.extendedSourceFiles ?? [];
    for (const file of [config, ...extended]) {
      try {
        if (fs.statSync(file).mtimeMs >= passStartedAt) changed.push(file);
      } catch {}
    }
  }
  return changed;
}

/**
 * Files a finished pass reports as missing (TS6053) only because its root list
 * is older than the tree. A watcher whose root file is deleted (a checkout or
 * clean in a reused tree) runs one pass with the old list, naming the deleted
 * file, before its directory watch re-reads the config's globs and runs
 * another; that pass did not check the tree as it is. A file counts only when
 * tsc says an include pattern brought it in and the config as it parses now no
 * longer takes it: a missing file the config itself names (a `files` entry) or
 * a source references is the project's error on every pass, never staleness.
 */
export function missingRoots(diagnostics: string, root: string, tsconfig: string): string[] {
  const blocks = diagnostics.split(/\n(?=\S)/).filter((b) => /error TS6053: File '[^']+' not found/.test(b));
  if (!blocks.length) return [];
  const ts = treeTypeScript(root, tsconfig);
  const parsed = ts?.getParsedCommandLineOfConfigFile(path.join(root, tsconfig), undefined, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
  if (!ts || !parsed) return [];
  const key = (file: string) => (ts.sys.useCaseSensitiveFileNames ? path.resolve(file) : path.resolve(file).toLowerCase());
  const taken = new Set(parsed.fileNames.map(key));
  const files = new Set<string>();
  for (const block of blocks) {
    const file = path.resolve(root, /error TS6053: File '([^']+)' not found/.exec(block)![1]!);
    const reasons = block.split("\n").slice(1).map((l) => l.trim()).filter((l) => l && !/^The file is in the program because:?$/.test(l));
    const byGlobOnly = reasons.length > 0 && reasons.every((l) => /^Matched by (default )?include pattern\b/.test(l));
    if (byGlobOnly && !fs.existsSync(file) && !taken.has(key(file))) files.add(file);
  }
  return [...files];
}
