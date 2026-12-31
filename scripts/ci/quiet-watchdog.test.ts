// The watchdog around the cli shards (quiet-watchdog.sh): it ends with its command and hands on its status and output.
// Linux only, where CI runs it: it follows the log with GNU tail's --pid.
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
