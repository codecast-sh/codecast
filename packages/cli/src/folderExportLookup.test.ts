import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { exportFolder } from "./folderSync";

// 2026-12-08: a Mac's daemon froze on every export_folder for a folder recorded
// on a Linux machine, under /home. The export looked the path up as named, and
// resolving it walked up to the Mac's autofs /home, where Bun's realpath held
// the event loop until the watchdog killed the daemon (43 times overnight). The
// export now looks only where the folder would sit on this machine, resolves
// paths off the event loop, and answers within a deadline.

const realpath = fs.promises.realpath;
let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "export-lookup-"))); });
afterEach(() => {
  fs.promises.realpath = realpath;
  fs.rmSync(root, { recursive: true, force: true });
});

const upload = async () => "s";

test("a folder from another machine's home is looked for under this home, never as named", async () => {
  const resolved: string[] = [];
  fs.promises.realpath = ((p: fs.PathLike) => { resolved.push(String(p)); return realpath(p); }) as typeof fs.promises.realpath;
  const recorded = "/home/someone/code/app";

  const absent = await exportFolder({ path: recorded }, { home: root, upload });
  expect(absent).toMatchObject({ ok: false, missing: true });

  fs.mkdirSync(path.join(root, "code", "app"), { recursive: true });
  fs.writeFileSync(path.join(root, "code", "app", "notes.md"), "x");
  const found = await exportFolder({ path: recorded }, { home: root, upload });
  expect(found).toMatchObject({ ok: true, path: path.join(root, "code", "app"), files: 1 });

  expect(resolved.length).toBeGreaterThan(0);
  expect(resolved.filter((p) => p.startsWith("/home/someone"))).toEqual([]);
});

test("a lookup a mount holds answers that it gave up, and the event loop runs meanwhile", async () => {
  fs.mkdirSync(path.join(root, "code", "app"), { recursive: true });
  fs.promises.realpath = () => new Promise<never>(() => {});
  let ticks = 0;
  const tick = setInterval(() => ticks++, 10);
  const started = Date.now();
  const out = await exportFolder({ path: path.join(root, "code", "app") }, { home: root, upload, lookupMs: 300 });
  clearInterval(tick);
  expect(out).toMatchObject({ ok: false });
  expect(out.ok ? "" : out.reason).toContain("took over 0.3s; giving up");
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(ticks).toBeGreaterThan(10);
});
