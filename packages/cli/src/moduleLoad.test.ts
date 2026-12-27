import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildBootGraph } from "./bench/bootGraph.js";

// Modules that import each other in a circle work only while none of them reads
// another's binding as it loads. Whether one does shows only when a certain
// member loads first ("Cannot access 'X' before initialization"), and a suite
// that starts at another member stays green. So every module in a circle loads
// first here, each in a process of its own. packages/convex/convex/moduleLoad.test.ts
// is the same check for Convex, where every module is an entry.
const SRC = import.meta.dir;
const sources = (fs.readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".ts") && !/\.(test|d)\.ts$/.test(f))
  .map((f) => path.join(SRC, f));
const { nodes } = buildBootGraph(sources);

/** Whether `file` reaches itself through static imports. */
function inCircle(file: string): boolean {
  const seen = new Set<string>();
  const queue = [...nodes.get(file)!.imports];
  while (queue.length) {
    const next = queue.pop()!;
    if (next === file) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...nodes.get(next)!.imports);
  }
  return false;
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "module-load-"));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

async function loadFirst(file: string): Promise<{ code: number; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(file)}); process.exit(0)`], {
    cwd: path.dirname(SRC),
    env: { ...process.env, HOME: home, CODECAST_DIR: path.join(home, ".codecast") },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  return { code, stderr };
}

test("every module in an import circle loads when it comes first", async () => {
  const files = sources.filter(inCircle);
  expect(files.length).toBeGreaterThan(0);
  const queue = [...files];
  const failed: string[] = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const { code, stderr } = await loadFirst(file);
      if (code !== 0) failed.push(`${path.relative(SRC, file)}: ${stderr.trim().split("\n").filter((l) => /error/i.test(l)).join(" ") || `exit ${code}`}`);
    }
  }));
  expect(failed.sort()).toEqual([]);
}, 300_000);
