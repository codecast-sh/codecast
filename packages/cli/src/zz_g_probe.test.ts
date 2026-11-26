import { spawnSync } from "node:child_process";
import { test } from "bun:test";
test("x", () => {
  const p = spawnSync(process.execPath, ["/home/ubuntu/src/codecast/packages/cli/src/index.ts", "guide", "browser"], { env: { ...process.env, HOME: "/tmp", NO_COLOR: "1" }, encoding: "utf8" });
  console.log(p.status, p.stderr.slice(0, 300), p.stdout.slice(0, 100));
});
