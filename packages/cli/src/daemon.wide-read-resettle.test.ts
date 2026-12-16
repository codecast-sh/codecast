// jx7ej8v: after a restart, an idle compaction filled the transcript tail and
// the settle sent "idle" under the session's own dormant pin. The wide read
// that finds the real turn start runs off the loop, so the first settle still
// answers idle; the daemon settles again once the read lands, before the
// server's 50s needs-input check. The fixture runs the daemon in a process of
// its own (see wideReadResettleFixture.ts for why).
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const FIXTURE = path.join(import.meta.dir, "test-helpers/wideReadResettleFixture.ts");

async function statusesSent(mode: "settled" | "turn" | "park"): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wide-read-resettle-"));
  try {
    const child = Bun.spawn([process.execPath, FIXTURE, mode], {
      env: { PATH: process.env.PATH, HOME: dir, CODECAST_DIR: dir, NODE_ENV: "test" },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    const last = out.trim().split("\n").pop() ?? "";
    if (!last.startsWith("[")) throw new Error(`fixture printed no statuses (exit ${child.exitCode}):\n${out}\n${err}`);
    return JSON.parse(last);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("a settle that reads wide settles again once the read lands", () => {
  test("the idle the stand-in sent becomes the pin's dormant", async () => {
    expect(await statusesSent("settled")).toEqual(["idle", "dormant"]);
  }, 40_000);

  test("a turn that starts before the resettle is left alone", async () => {
    expect(await statusesSent("turn")).toEqual(["idle", "working"]);
  }, 40_000);

  test("a park in that window keeps the session hibernated", async () => {
    // The park records "hibernated" as the last status without the stand-in's
    // send, so all that shows is that no dormant follows the idle.
    expect(await statusesSent("park")).toEqual(["idle"]);
  }, 40_000);
});
