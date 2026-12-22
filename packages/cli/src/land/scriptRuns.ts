/**
 * Whether a script a session ran wrote a file its call does not name (attribute.ts).
 *
 * That the file was saved while the script ran proves nothing in a shared checkout: other sessions, people and dev
 * servers save files at every moment. One session that spent hours in `sleep 540` was credited with twenty files of
 * other sessions' work, and lost its own generator's output because someone else's command always ran beside it
 * (ct-116144). So the run has to be tied to the file, by any of:
 *
 *   the script's text     it writes files, and it or a module it imports names this one's path, other than to read it
 *   its own directory     it writes this file's type beside itself (a fixture generator)
 *   its operands          a formatter given the file or its directory, a script that writes given the file
 *
 *   a dependency change   `bun add` and its kind write the nearest manifest; a lockfile goes with a manifest of its
 *                         own that the session changed, unless another session changed one too: it holds both
 *
 *   a test run            the snapshot of a test file it was given
 *
 * A run whose output says it wrote a path is read with the transcript (saidWritten), and needs no save time.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { programRuns, shellWritePaths, type ProgramRun } from "./shellWrites.js";

/** A line that writes a file, in the languages scripts here are written in. */
const WRITES = /\b(?:writeFile|appendFile|writeFileSync|appendFileSync|createWriteStream|copyFile|copyFileSync|cpSync|rename|renameSync|write_text|write_bytes)\s*\(|\bBun\.write\s*\(|\bopen\([^)\n]*,\s*(?:mode\s*=\s*)?["'][wax]/;
const OWN_DIR = /import\.meta\.(?:dir|url|path|filename|dirname)|__dirname|__filename|__file__/;
const MAX_SCRIPT_BYTES = 512 * 1024;

function read(file: string): string | null {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_SCRIPT_BYTES ? fs.readFileSync(file, "utf-8") : null;
  } catch { return null; }
}

type Literal = { value: string; at: number; end: number };
/** The strings a script holds. */
const literals = (text: string): Literal[] => [...text.matchAll(/(["'`])([^"'`\n]{1,300})\1/g)].map((m) => ({ value: m[2], at: m.index, end: m.index + m[0].length }));

const LIT = String.raw`(["'\x60])([^"'\x60\n]*)\1`;
const ARG = String.raw`(?:${LIT}|(\w+))\s*[,)]`;
/** Each way code writes a file, its target caught as a string or a name; a target written any other way is caught as neither. */
const WRITE_CALLS = [
  new RegExp(String.raw`(?:\b(?:writeFile|appendFile)(?:Sync)?|\bcreateWriteStream|\bBun\.write)\s*\(\s*(?:${ARG})?`, "g"),
  new RegExp(String.raw`\b(?:(?:copyFile|rename)(?:Sync)?|cpSync)\s*\((?:[^,\n]+,\s*${ARG})?`, "g"),
  new RegExp(String.raw`\bopen\s*\(\s*(?:${LIT}|(\w+))?[^)\n]*,\s*(?:mode\s*=\s*)?["'][wax]`, "g"),
  new RegExp(String.raw`(?:\bPath\(\s*${LIT}\s*\)|\b(\w+))?\.write_(?:text|bytes)\s*\(`, "g"),
];

/** The paths a script writes when its text gives every one of them outright, or null when any is worked out as it runs. */
function fixedTargets(text: string): string[] | null {
  const held = new Map<string, string | null>();
  for (const m of text.matchAll(new RegExp(String.raw`\b(\w+)\s*=(?![=>])\s*(?:(?:pathlib\.)?Path\(\s*)?(?:(["'\x60])([^"'\x60\n]*)\2\s*\)?\s*(?:[;\n]|$))?`, "g"))) {
    held.set(m[1], held.has(m[1]) ? null : m[3] ?? null);
  }
  const out: string[] = [];
  for (const re of WRITE_CALLS) for (const m of text.matchAll(re)) {
    const target = m[2] ?? (m[3] ? held.get(m[3]) : null);
    if (!target || target.includes("${")) return null;
    out.push(target);
  }
  return out;
}

const READ_CALL = /(?:\b(?:readFile|exists|stat|lstat|access|readdir)(?:Sync)?|\bBun\.file|\bopen|\brequire|\bimport|\bfrom|\.replace)\s*\(?\s*$/;
/** Whether a string is only read from: given to a call that reads (or to `replace`, as what to look for), itself or through the name it is held in. */
function onlyRead(text: string, l: Literal): boolean {
  const before = text.slice(Math.max(0, l.at - 80), l.at);
  if (READ_CALL.test(before) || /^\s*\)\s*\.(?:read_|exists|is_file)/.test(text.slice(l.end, l.end + 40))) return true;
  const name = /\b(\w+)\s*=\s*(?:(?:pathlib\.)?Path\(\s*)?$/.exec(before)?.[1];
  if (!name) return false;
  const uses = [...text.matchAll(new RegExp(String.raw`\b${name}\b(?!\s*=(?!=))`, "g"))];
  return uses.length > 0 && uses.every((u) => READ_CALL.test(text.slice(Math.max(0, u.index - 80), u.index)) || /^\.(?:read_|exists|is_file)/.test(text.slice(u.index + name.length)));
}

/** The text of the modules a script imports by relative path, one level deep: a generator often keeps its output paths there. */
function importsOf(file: string, text: string): string[] {
  return [...text.matchAll(/\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g)].flatMap((m) => {
    const at = path.resolve(path.dirname(file), m[1].replace(/\.js$/, ""));
    for (const f of [at, `${at}.ts`, `${at}.tsx`, `${at}.js`, `${at}.mjs`]) { const t = read(f); if (t !== null) return [t]; }
    return [];
  });
}

/** Whether a path written out in code (`packages/web/x.ts`, `./out/x.json`, `src/**\/*.ts`) names `rel`, read from the root, the script's directory or where it ran. */
function names(lit: string, root: string, rel: string, dirs: string[]): boolean {
  // One segment alone (`package.json`, `*.ts`) is too common a string to name one file.
  if (!lit.replace(/^(?:\.{1,2}\/)+/, "").includes("/") && !/^\.{1,2}\//.test(lit)) return false;
  if (/[*?]/.test(lit)) return !/^[*]/.test(lit) && dirs.some((d) => { const g = path.relative(root, path.resolve(d, lit)); return !g.startsWith("..") && !g.startsWith("*") && new Bun.Glob(g).match(rel); });
  return dirs.some((d) => path.resolve(d, lit) === path.join(root, rel));
}

/** Whether the script at `file`, run from `dir`, wrote `rel`, from its text; `args` are its operands. */
function scriptWrote(root: string, file: string, dir: string, args: string[], rel: string): boolean {
  // Only a script in this checkout is read: a path elsewhere may sit on a disk or mount that is slow to answer.
  if (path.relative(root, file).startsWith("..")) return false;
  const text = read(file);
  if (text === null) return false;
  const target = path.join(root, rel);
  // A shell script's text says which paths it writes; the rest it names it reads or runs.
  if (/\.(?:sh|bash|zsh)$/.test(file)) return shellWritePaths(text, dir).some((w) => path.resolve(w.dir, w.path) === target);
  if (!WRITES.test(text)) return false;
  const dirs = [root, path.dirname(file), dir];
  // Every path it writes is written out: those, and nothing else it names or is given.
  const fixed = fixedTargets(text);
  if (fixed) return fixed.some((t) => dirs.some((d) => path.resolve(d, t) === target));
  if (args.some((a) => path.resolve(dir, a) === target)) return true;
  const written = (t: string) => literals(t).filter((l) => !onlyRead(t, l));
  if (written(text).some((l) => names(l.value, root, rel, dirs))) return true;
  if (importsOf(file, text).some((t) => written(t).some((l) => names(l.value, root, rel, [root])))) return true;
  if (path.dirname(file) !== path.dirname(target) || !OWN_DIR.test(text)) return false;
  const [base, ext] = [path.basename(rel), path.extname(rel)];
  // The type alone (`.json`, `${name}.json`), on a line that writes: another file's whole name (`cases.json`) is not one.
  const typed = (x: string) => !!ext && (x === ext || x.endsWith(`}${ext}`));
  const lineAt = (at: number) => text.slice(text.lastIndexOf("\n", at) + 1, (text.indexOf("\n", at) + 1 || text.length + 1) - 1);
  return written(text).some((l) => l.value === base || l.value.endsWith(`/${base}`) || (typed(l.value) && WRITES.test(lineAt(l.at))));
}

/** A lockfile and the manifests whose change rewrites it. */
export const LOCKFILES: Record<string, string[]> = {
  "bun.lock": ["package.json"], "bun.lockb": ["package.json"], "package-lock.json": ["package.json"], "yarn.lock": ["package.json"],
  "pnpm-lock.yaml": ["package.json"], "Cargo.lock": ["Cargo.toml"], "Gemfile.lock": ["Gemfile"], "poetry.lock": ["pyproject.toml"],
  "uv.lock": ["pyproject.toml"], "go.sum": ["go.mod"],
};
const LOCKS_OF: Record<string, string[]> = {
  bun: ["bun.lock", "bun.lockb"], npm: ["package-lock.json"], pnpm: ["pnpm-lock.yaml"], yarn: ["yarn.lock"], cargo: ["Cargo.lock"],
  bundle: ["Gemfile.lock"], poetry: ["poetry.lock"], uv: ["uv.lock"], go: ["go.sum"],
};
/** The changed files the session wrote, and those other sessions did. */
export type Changed = { mine: string[]; theirs: string[] };

/** Whether a package manager's run wrote `rel`: the manifest it adds to, or the lockfile of a manifest the session changed. */
function managerWrote(root: string, run: ProgramRun, rel: string, changed: Changed): boolean {
  const [verb, ...packages] = run.args;
  const locks = LOCKS_OF[run.script] ?? [];
  const [name, dir] = [path.basename(rel), path.dirname(path.join(root, rel))];
  const within = (d: string, p: string) => d === root || p === d || p.startsWith(`${d}/`);
  if (locks.includes(name)) {
    const its = (p: string) => LOCKFILES[name].includes(path.basename(p)) && within(dir, path.join(root, path.dirname(p)));
    return within(dir, run.dir) && changed.mine.some(its) && !changed.theirs.some(its);
  }
  // An install, a sync or a lock with nothing named reads the manifest; anything else changes it.
  if (/^(?:install|i|sync|lock)$/.test(verb) && !packages.length) return false;
  if (!locks.some((l) => LOCKFILES[l].includes(name))) return false;
  let at = run.dir;
  while (at !== root && within(root, at) && read(path.join(at, name)) === null) at = path.dirname(at);
  return at === dir;
}

/** The test file a snapshot belongs to (`a/__snapshots__/x.test.ts.snap` is `a/x.test.ts`'s), or null for any other file. */
const snapshotOf = (rel: string) => /^(.*\/)?__snapshots__\/([^/]+)\.snap$/.exec(rel)?.slice(1).map((s) => s ?? "").join("") ?? null;

/** Whether `run` could have written `rel` at all: a test run writes snapshots, and says nothing of any other file. */
export const couldWrite = (run: ProgramRun, rel: string): boolean => run.kind !== "test" || snapshotOf(rel) !== null;

/** Whether `run` is tied to `rel` (the header). The caller has checked that the file was saved while it ran. */
export function runWrote(root: string, run: ProgramRun, rel: string, changed: Changed = { mine: [], theirs: [] }, depth = 0): boolean {
  if (run.kind === "tool") return false;
  if (run.kind === "test") {
    const test = snapshotOf(rel);
    return test !== null && run.args.some((a) => path.resolve(run.dir, a) === path.join(root, test));
  }
  if (run.kind === "manager") return managerWrote(root, run, rel, changed);
  if (run.kind === "file") return scriptWrote(root, path.resolve(run.dir, run.script), run.dir, run.args, rel);
  if (run.kind === "formatter") {
    const target = path.join(root, rel);
    return run.args.some((a) => { const at = path.resolve(run.dir, a); return at === target || (at !== root && !path.relative(root, at).startsWith("..") && target.startsWith(`${at}/`)); });
  }
  // A package script is what the nearest package.json that has it says it runs.
  if (depth > 3) return false;
  for (let d = run.dir; !path.relative(root, d).startsWith(".."); d = path.dirname(d)) {
    let body: unknown;
    try { body = JSON.parse(read(path.join(d, "package.json")) ?? "{}").scripts?.[run.script]; } catch {}
    if (typeof body === "string") return programRuns(body, d).some((r) => runWrote(root, { ...r, args: [...r.args, ...run.args] }, rel, changed, depth + 1));
    if (path.dirname(d) === d) break;
  }
  return false;
}

/**
 * The paths a run's output says it wrote (`wrote packages/web/x.ts`, `✓ Generated: ./y.json`), as printed. Only a line
 * that states it outright counts: `not written: x` and `would have written x` start otherwise, and a dry run wrote nothing.
 */
export function saidWritten(output: string): string[] {
  if (/\bdry[- ]?run\b/i.test(output)) return [];
  return [...output.matchAll(/^[ \t]*(?:(?:[-*•>✓✔]|\[[\w-]+\])[ \t]+)?(?:wrote|written|generated|regenerated)(?:[ \t]+to)?:?[ \t]+["'`]?([^\s"'`,;:]*\/[^\s"'`,;:]+)/gim)].map((m) => m[1].replace(/\.$/, ""));
}
