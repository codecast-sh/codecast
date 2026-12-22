import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { deepestRealPath, deepestRealPathSync, type RealPathIo } from "./realPath.js";

setDefaultTimeout(30_000);

const onMac = process.platform === "darwin";
const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });

test("a Linux path on a Mac resolves through the automounted /home without calling realpath on it", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try {
    // /home links to the automount root /System/Volumes/Data/home, a device of its own; realpath of either never returns.
    const devices: Record<string, number> = { "/": 1, "/home": 7, "/System/Volumes/Data/home": 7, "/System/Volumes/Data": 1, "/System/Volumes": 1, "/System": 1 };
    const stat = (p: string) => { if (!(p in devices)) throw enoent(p); return { dev: devices[p], isSymbolicLink: () => p === "/home" } as fs.Stats; };
    const io: RealPathIo = {
      stat,
      lstat: stat,
      readlink: () => "/System/Volumes/Data/home",
      realpath: (p) => { if (devices[p] === 7) throw new Error(`realpath(${p}) hangs on a Mac`); if (!(p in devices)) throw enoent(p); return p; },
    };
    expect(deepestRealPathSync("/home/ubuntu/work/app", io)).toBe("/System/Volumes/Data/home/ubuntu/work/app");
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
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
