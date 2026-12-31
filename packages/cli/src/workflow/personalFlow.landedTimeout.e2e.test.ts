// End to end (flows.md FL4): the personal flow's Landed step running out of time. A file of its own, since the test sits
// through the timeout (about 100s in CI) and the other landing tests can run beside it. The harness is personalFlow.testkit.ts.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FOUND, SHIP, run, server, usePersonalSandbox, world } from "./personalFlow.testkit";

usePersonalSandbox();

describe("the personal flow's Land, when origin, the push or the station misbehaves", () => {
  test("r6 #2: a Landed step that times out stops the run, never sending Deploy an empty sha", async () => {
    const w = world({ find: FOUND, review: [SHIP] });
    fs.writeFileSync(path.join(process.env.FAKE_STATE!, "after-land.sh"), `#!/bin/sh\ntouch "$FAKE_STATE/fetch-hangs"\n`, { mode: 0o755 });
    const s = server(w);
    try {
      expect(await run(w, (g) => { g.nodes.get("landed")!.timeout = 3; })).toBe("failed");
    } finally {
      fs.rmSync(path.join(process.env.FAKE_STATE!, "fetch-hangs"), { force: true });
    }
    expect(s.spawned("deploy")).toHaveLength(0);
    expect(s.sent().at(-1).body).toContain("stopped at Main unchecked: This run landed ");
  }, 120_000);
});
