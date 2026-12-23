import * as fs from "fs";
import * as path from "path";

type Call = { op: "stat" | "lstat" | "readlink" | "realpath"; at: string };

/**
 * An existing path with every link in it followed, one part at a time as the
 * system does: a `..` in a link's text goes up from where the parts before it
 * lead, so taking it out by name first would name another folder.
 */
function* withoutLinks(p: string): Generator<Call, string, any> {
  const parts = p.split(path.sep);
  let at: string = path.sep;
  while (parts.length) {
    const part = parts.shift()!;
    if (!part || part === ".") continue;
    if (part === "..") { at = path.dirname(at); continue; }
    const next = path.join(at, part);
    const entry: fs.Stats = yield { op: "lstat", at: next };
    if (!entry.isSymbolicLink()) { at = next; continue; }
    const to: string = yield { op: "readlink", at: next };
    if (path.isAbsolute(to)) at = path.sep;
    parts.unshift(...to.split(path.sep));
  }
  return at;
}

/**
 * Where an existing path really leads. Bun's realpath opens the folder it
 * resolves, and on a Mac that open never returns for an automount root such as
 * /home (Bun 1.4.4 and 1.4.5; stat, lstat and readlink answer at once). It is
 * the folder every Linux session path leads to: it froze the daemon on
 * 2026-12-08 and hung `cast spawn -C /home/...` for 38 minutes on 2026-12-22.
 * So on a Mac a path that leads to a mount root (its device is not its
 * parent's) is named by following its links, and every other one by realpath,
 * which also gives the name its case on disk.
 */
function* realPathSteps(p: string): Generator<Call, string, any> {
  if (process.platform !== "darwin") return yield { op: "realpath", at: p };
  // First, so a path that is missing or loops fails here and the walk below ends.
  const self: fs.Stats = yield { op: "stat", at: p };
  const place = yield* withoutLinks(p);
  const parent = path.dirname(place);
  if (parent === place) return place;
  const up: fs.Stats = yield { op: "stat", at: parent };
  if (self.dev === up.dev) return yield { op: "realpath", at: p };
  return path.join(yield* realPathSteps(parent), path.basename(place));
}

/** Something is at `p` (a dangling link counts), or nobody can tell. */
function* mayExist(p: string): Generator<Call, boolean, any> {
  try {
    yield { op: "lstat", at: p };
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * The deepest part of `p` that exists, resolved through its symlinks, with the parts that do not exist yet appended.
 * `strict` throws on a part that exists and does not resolve (a link to a folder nobody may read) rather than
 * keeping it as written, for a caller that decides where a write may land.
 */
function* deepestSteps(p: string, strict = false): Generator<Call, string, any> {
  const rest: string[] = [];
  for (let cur = path.resolve(p); ; cur = path.dirname(cur)) {
    try {
      return path.join(yield* realPathSteps(cur), ...rest);
    } catch (err) {
      if (strict && (yield* mayExist(cur))) throw err;
      if (path.dirname(cur) === cur) return path.resolve(p);
      rest.unshift(path.basename(cur));
    }
  }
}

/** The file calls, replaceable so a test can stand in for a Mac's automount. */
export interface RealPathIo {
  stat(p: string): fs.Stats;
  lstat(p: string): fs.Stats;
  readlink(p: string): string;
  realpath(p: string): string;
}
const syncIo: RealPathIo = { stat: (p) => fs.statSync(p), lstat: (p) => fs.lstatSync(p), readlink: (p) => fs.readlinkSync(p), realpath: (p) => fs.realpathSync(p) };

function runSync(steps: Generator<Call, string, any>, io: RealPathIo): string {
  let next = steps.next();
  while (!next.done) {
    let answer: unknown;
    try { answer = io[next.value.op](next.value.at); } catch (err) { next = steps.throw(err); continue; }
    next = steps.next(answer);
  }
  return next.value;
}

export function deepestRealPathSync(p: string, io: RealPathIo = syncIo): string {
  return runSync(deepestSteps(p), io);
}

/** deepestRealPathSync for a write guard: null when a part that exists cannot be resolved. */
export function resolvedPathSync(p: string): string | null {
  try { return runSync(deepestSteps(p, true), syncIo); } catch { return null; }
}

const asyncIo: Record<Call["op"], (p: string) => Promise<unknown>> = {
  stat: (p) => fs.promises.stat(p),
  lstat: (p) => fs.promises.lstat(p),
  readlink: (p) => fs.promises.readlink(p),
  realpath: (p) => fs.promises.realpath(p),
};

/** The same off the event loop, for the daemon: a network mount can answer slowly. */
export async function deepestRealPath(p: string): Promise<string> {
  const steps = deepestSteps(p);
  let next = steps.next();
  while (!next.done) {
    let answer: unknown;
    try { answer = await asyncIo[next.value.op](next.value.at); } catch (err) { next = steps.throw(err); continue; }
    next = steps.next(answer);
  }
  return next.value;
}
