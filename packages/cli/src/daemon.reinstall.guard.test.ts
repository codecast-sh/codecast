// The remote `reinstall` command installs through the signed updater. It used to
// pipe the installer script from the web into sh, which let whoever serves that
// script choose the binary. A source scan, because the handler runs inside the
// daemon's command loop; update.test.ts runs the updater itself.
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

test("the reinstall command goes through the signed updater and runs no script", () => {
  const source = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf-8");
  const start = source.indexOf('case "reinstall": {');
  expect(start).toBeGreaterThan(0);
  const handler = source.slice(start, source.indexOf("return;", start));
  expect(handler).toContain('performUpdate("requested")');
  expect(handler).not.toMatch(/curl|exec|spawn|\bsh\b/);
});

test("nothing in the CLI fetches the installer script to run it", () => {
  const src = import.meta.dir;
  const runs = fs.readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !/\.test\.ts$/.test(f))
    .filter((f) => /exec(?:File)?(?:Sync)?\([^)]*codecast\.sh\/install/.test(fs.readFileSync(path.join(src, f), "utf-8")));
  expect(runs).toEqual([]);
});
