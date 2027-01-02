// Where a held machine keeps the programs its updates replaced (updateKeep.ts), the older ones shrink further: two
// releases differ by about 2 MB, so each is stored as its difference to one full copy, the base. Nothing is lost: a
// version's .gz goes only once its difference, read back from the disk, gives the same bytes.
// A machine does this only if it has the folder with a base in it. Whoever keeps the machine makes both, so one whose
// files must stay as they are is left alone. The names are those of the keepers' own script (ct-120023).
import { compareVersions } from "@platform/cli-kit/update";
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "./proc.js";

const BASE = "BASE-NEVER-DELETE-cast-v";
const SUMS = "SHA256SUMS";
/** The newest kept versions stay whole, to go back to without a base. */
const WHOLE = 2;
/** The daemon waits for this, about two seconds for each version, so an update does a few and leaves the rest to the next. */
const PER_UPDATE = 3;
/** No version is begun after this long: ones that fail do not count as done. */
const BUDGET_MS = 20_000;
/** A difference over this says the base has grown old: the version becomes the next base. */
const LARGE = 10 * 1024 * 1024;
/** The first version whose updates keep the program they replace. One from before it stays whole: a machine's records were made with it. */
const FIRST_KEPT = "1.1.914";
const VERSION = /^\d+\.\d+\.\d+(-\d+)?$/;

/** `~/.local/share/cast-kept-versions`, for a program in `~/.local/bin`. */
export const keptFolder = (binary: string): string => path.join(path.dirname(path.dirname(binary)), "share", "cast-kept-versions");

/** "1.2.3-2" is a second copy kept of 1.2.3. */
const byVersion = (a: string, b: string): number => compareVersions(a.split("-")[0]!, b.split("-")[0]!) || Number(a.split("-")[1] ?? 1) - Number(b.split("-")[1] ?? 1);

/** The versions named `<start><version><end>` in `dir`, oldest first. Only plain files count. */
function versionsIn(dir: string, start: string, end: string): string[] {
  return nodeFs.readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && f.name.startsWith(start) && f.name.endsWith(end))
    .map((f) => f.name.slice(start.length, f.name.length - end.length))
    .filter((v) => VERSION.test(v)).sort(byVersion);
}

/** `cmd` in a shell, its files as $1, $2 and so on. Run at low priority: sessions share the machine. */
function sh(cmd: string, ...files: string[]): void {
  execFileSync("nice", ["sh", "-c", cmd, "sh", ...files], { stdio: ["ignore", "ignore", "pipe"], timeout: 120_000 });
}

function sha256(file: string): string {
  const hash = createHash("sha256");
  const fd = nodeFs.openSync(file, "r");
  const chunk = Buffer.allocUnsafe(1 << 20);
  try {
    for (let n; (n = nodeFs.readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, n));
  } finally {
    nodeFs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** A file's bytes, or the names in a folder, are on the disk once this returns. */
function toDisk(file: string): void {
  const fd = nodeFs.openSync(file, "r");
  try { nodeFs.fsyncSync(fd); } finally { nodeFs.closeSync(fd); }
}

/** Notes what `name` unpacks to, or throws when an earlier note says something else. */
function noteSum(folder: string, name: string, sum: string): void {
  const file = path.join(folder, SUMS);
  const text = nodeFs.existsSync(file) ? nodeFs.readFileSync(file, "utf8") : "";
  const noted = text.split("\n").find((line) => line.split(/\s+/)[1] === name);
  if (!noted) {
    nodeFs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${sum} ${name}\n`);
    return toDisk(file);
  }
  if (!noted.startsWith(sum)) throw new Error(`${name} is not what ${SUMS} says`);
}

const DIFF = 'zstd -q -T1 -3 --long=28 --patch-from="$1" "$2" -o "$3"';
// To a file and by hash: cmp at the end of a pipe takes ten seconds for what this does in one.
const UNDIFF = 'zstd -q -d -f --long=28 --memory=2048MB --patch-from="$1" "$2" -o "$3"';

/**
 * Stores the older programs that updates of `binary` kept as differences, a few at a time, and says what it did. One that
 * fails (a damaged .gz, a copy that does not match) stays whole and is named, and the others go on. Throws when none can
 * be done: no zstd, no room, a base that is not what it was.
 */
export function shrinkOlderKept(binary: string, log: (line: string) => void, { large = LARGE, sync = toDisk } = {}): void {
  const folder = keptFolder(binary);
  if (!nodeFs.existsSync(folder)) return;
  let base = versionsIn(folder, BASE, ".gz").at(-1);
  if (!base) return;
  const bin = path.dirname(binary);
  const start = `${path.basename(binary)}.backup-v`;
  const whole = [...versionsIn(bin, start, ""), ...versionsIn(bin, start, ".gz")].sort(byVersion).slice(-WHOLE);
  const older = versionsIn(bin, start, ".gz").filter((v) => v !== base && !whole.includes(v) && compareVersions(v.split("-")[0]!, FIRST_KEPT) >= 0)
    // Newest first: whatever is wrong with an old one, the version each update adds still gets its turn.
    .reverse();
  if (!older.length) return;
  sh("zstd --version");

  // One update at a time runs here, so what lies there is from one a crash or a restart ended.
  const work = path.join(folder, ".work");
  nodeFs.rmSync(work, { recursive: true, force: true });
  nodeFs.mkdirSync(work);
  try {
    const full = path.join(work, "base");
    const readBase = (v: string) => {
      const file = path.join(folder, `${BASE}${v}.gz`);
      const size = nodeFs.statSync(file).size;
      const { bavail, bsize } = nodeFs.statfsSync(folder);
      // Three unpacked programs and a difference stand here for a moment.
      if (bavail * bsize < 8 * size) throw new Error("too little free disk space");
      sh('gzip -dc < "$1" > "$2"', file, full);
      noteSum(folder, `base-v${v}`, sha256(full));
    };
    const back = path.join(work, "back");
    const gives = (difference: string, sum: string) => {
      sh(UNDIFF, full, difference, back);
      if (sha256(back) !== sum) throw new Error(`${path.basename(difference)} does not give the same program back`);
    };
    readBase(base);
    const store = (v: string) => {
      const gz = path.join(bin, `${start}${v}.gz`);
      const program = path.join(work, "program");
      const made = path.join(work, "difference");
      // The only place a .gz goes: once what stands for it, and its name, are on the disk, which a crash leaves there.
      const drop = (standsFor: string) => {
        sync(standsFor);
        sync(folder);
        nodeFs.unlinkSync(gz);
      };
      nodeFs.rmSync(made, { force: true });
      sh('gzip -dc < "$1" > "$2"', gz, program);
      const sum = sha256(program);
      const stored = path.join(folder, `cast-v${v}.from-${base}.zst`);
      if (nodeFs.existsSync(stored)) gives(stored, sum);
      else {
        sh(DIFF, full, program, made);
        if (nodeFs.statSync(made).size > large) {
          // The old base stays: older differences need it.
          const next = path.join(folder, `${BASE}${v}.gz`);
          nodeFs.linkSync(gz, next);
          noteSum(folder, `base-v${v}`, sum);
          drop(next);
          nodeFs.renameSync(program, full);
          base = v;
          log(`Kept ${v} whole as the new base for older versions: ${next}`);
          return;
        }
        const { atime, mtime } = nodeFs.statSync(gz);
        nodeFs.utimesSync(made, atime, mtime);
        nodeFs.chmodSync(made, 0o644);
        gives(made, sum);
        nodeFs.linkSync(made, stored); // Never over a file that is there already.
      }
      noteSum(folder, `cast-v${v}`, sum);
      drop(stored);
      log(`Kept ${v} as its difference to ${base}: ${stored}. To get it back: gzip -dc ${path.join(folder, `${BASE}${base}.gz`)} > cast-base && zstd -d --long=28 --memory=2048MB --patch-from=cast-base ${stored} -o cast-v${v} && chmod +x cast-v${v}`);
    };
    const until = Date.now() + BUDGET_MS;
    let done = 0;
    for (const v of older) {
      if (done === PER_UPDATE || Date.now() > until) break;
      try {
        store(v);
        done++;
      } catch (err) {
        log(`Kept ${v} whole, it could not be stored as a difference: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    nodeFs.rmSync(work, { recursive: true, force: true });
  }
}
