// The watchdog around the cli shards (quiet-watchdog.sh): it ends with its command and hands on its status and output.
// Linux only, where CI runs it: it line-buffers the output with stdbuf.
import { expect, test } from "bun:test";
import { join } from "node:path";

const run = (script: string) => {
  const at = performance.now();
  const r = Bun.spawnSync(["bash", join(import.meta.dir, "quiet-watchdog.sh"), "240", "--", "bash", "-c", script]);
  return { code: r.exitCode, out: r.stdout.toString(), ms: performance.now() - at };
};

test.skipIf(process.platform !== "linux")("a command that ends holds its runner no 15 seconds more, and its status and output come through", () => {
  const r = run("echo said; sleep 2; echo last; exit 3");
  expect({ code: r.code, out: r.out }).toEqual({ code: 3, out: "said\nlast\n" });
  expect(r.ms).toBeLessThan(10_000);
}, 30_000);

test.skipIf(process.platform !== "linux")("output written over several seconds and right before the end comes through once and in order", () => {
  const r = run("for i in {1..25}; do echo line $i; sleep 0.1; done; seq 1 50000");
  const want = [...Array.from({ length: 25 }, (_, i) => `line ${i + 1}`), ...Array.from({ length: 50_000 }, (_, i) => `${i + 1}`)];
  expect(r.code).toBe(0);
  expect(r.out === `${want.join("\n")}\n`).toBe(true);
}, 30_000);

test.skipIf(process.platform !== "linux")("a line over the job log's limit is cut, and what follows it still arrives", () => {
  const r = run("head -c 100000 /dev/zero | tr '\\0' x; echo; echo after");
  expect(r.out === `${"x".repeat(32_000)}\nafter\n`).toBe(true);
}, 30_000);
