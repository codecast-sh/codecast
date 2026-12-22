import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deepestRealPath, deepestRealPathSync, type RealPathIo } from "./realPath.js";

setDefaultTimeout(30_000);

const onMac = process.platform === "darwin";
const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });

/** A Mac's file calls over `tree`: a path is a folder on a device, or a link's text. `realpath` holds what the system answers; any other path given to it fails the test. */
function mac(tree: Record<string, number | string>, realpath: Record<string, string>): RealPathIo {
  const at = (p: string) => { if (!(p in tree)) throw enoent(p); return tree[p]!; };
  const leads: Record<string, string> = { "/home": "/System/Volumes/Data/home", "/vault/d": "/vol/dir", "/vault/L": "/vol/notes", "/vault/M": "/vol" };
  return {
    stat: (p) => ({ dev: at(leads[p] ?? p) }) as fs.Stats,
    lstat: (p) => { const v = at(p); return { dev: typeof v === "number" ? v : 1, isSymbolicLink: () => typeof v === "string" } as fs.Stats; },
    readlink: (p) => at(p) as string,
    realpath: (p) => { if (p in realpath) return realpath[p]!; at(p); throw new Error(`realpath(${p}) hangs or was not expected`); },
  };
}

function onMacIo<T>(run: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try { return run(); } finally { Object.defineProperty(process, "platform", platform); }
}

test("a Linux path on a Mac resolves through the automounted /home without calling realpath on it", () => {
  // /home links to the automount root /System/Volumes/Data/home, a device of its own; realpath of either never returns.
  const io = mac({ "/": 1, "/home": "/System/Volumes/Data/home", "/System": 1, "/System/Volumes": 1, "/System/Volumes/Data": 1, "/System/Volumes/Data/home": 7 }, { "/System/Volumes/Data": "/System/Volumes/Data" });
  expect(onMacIo(() => deepestRealPathSync("/home/ubuntu/work/app", io))).toBe("/System/Volumes/Data/home/ubuntu/work/app");
});

test("a link whose text goes through another link and then .. leads where the system takes it, on another volume too", () => {
  // /vault/d leads to /vol/dir on a second volume, so d/.. is /vol, never /vault.
  const io = mac(
    { "/": 1, "/vault": 1, "/vault/notes": 1, "/vault/d": "/vol/dir", "/vault/L": "d/../notes", "/vault/M": "d/..", "/vol": 9, "/vol/dir": 9, "/vol/notes": 9 },
    { "/vault/L": "/vol/notes", "/vault": "/vault", "/": "/" },
  );
  expect(onMacIo(() => deepestRealPathSync("/vault/L/evil.md", io))).toBe("/vol/notes/evil.md");
  expect(onMacIo(() => deepestRealPathSync("/vault/M/evil.md", io))).toBe("/vol/evil.md");
});

test.skipIf(!onMac)("on a real Mac, both forms answer for /home and a spawn's folder check finishes", () => {
  // In a child, since the fault blocks the whole process and a test timeout could not end it.
  const script = `
    import { deepestRealPath, deepestRealPathSync } from ${JSON.stringify(path.join(import.meta.dir, "realPath.ts"))};
    import { folderOutsideHome } from ${JSON.stringify(path.join(import.meta.dir, "folderSync.ts"))};
    const p = "/home/ubuntu/work/app";
    console.log(JSON.stringify([await folderOutsideHome(p, process.env.HOME), deepestRealPathSync(p) === await deepestRealPath(p)]));
    process.exit(0);`;
  const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf-8", timeout: 15_000, killSignal: "SIGKILL" });
  expect([run.signal, run.stdout.trim()]).toEqual([null, "[true,true]"]);
});

test("links are followed, missing parts are kept, and both forms agree with realpath", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "real-path-"));
  try {
    fs.mkdirSync(path.join(dir, "real", "sub"), { recursive: true });
    fs.symlinkSync(path.join(dir, "real"), path.join(dir, "link"));
    fs.symlinkSync(path.join(dir, "gone"), path.join(dir, "dangling"));
    const real = fs.realpathSync(dir);
    const cases: [string, string][] = [
      [path.join(dir, "link", "sub"), path.join(real, "real", "sub")],
      [path.join(dir, "link", "new", "file.txt"), path.join(real, "real", "new", "file.txt")],
      [path.join(dir, "dangling", "x"), path.join(real, "dangling", "x")],
      ["/", "/"],
      ["/no-such-root/x", "/no-such-root/x"],
    ];
    for (const [given, want] of cases) expect([deepestRealPathSync(given), await deepestRealPath(given)]).toEqual([want, want]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
