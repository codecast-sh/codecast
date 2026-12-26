// The installed Claude hooks, run in a scratch HOME: a start of a session without
// memory never prints the folder's saved block (it holds recent sessions and
// pinned docs), and a start without the flag still does, for speed.
import { afterEach, describe, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { dirBlockKey } from "./stableContext.js";
import { stableHooks } from "./test-helpers/stableHooks.js";

let home = "";
afterEach(() => { if (home) fs.rmSync(home, { recursive: true, force: true }); home = ""; });

function world(mode: "solo" | "team" = "solo") {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "hook-no-memory-"));
  const hooks = stableHooks(home);
  fs.mkdirSync(hooks.cacheDir, { recursive: true });
  fs.writeFileSync(path.join(hooks.ccDir, "config.json"), JSON.stringify({ stable_mode: mode, stable_global: false }));
  const cwd = "/work/app";
  const key = dirBlockKey(mode, false, cwd)!;
  for (const part of ["org", "rest"]) fs.writeFileSync(path.join(hooks.cacheDir, `rendered-dir-${part}-${key}.txt`), `${mode}|0|${cwd}\nSAVED ${part}: Prior work on billing, pinned Fact A`);
  // The command a start that is not served from the folder's block runs.
  hooks.codecast("#!/bin/bash\ncat > /dev/null\necho BUILT-BY-COMMAND\n");
  return { hooks, payload: { session_id: "11111111-2222-3333-4444-555555555555", cwd, source: "startup" } };
}

describe("the folder's saved block", () => {
  test("is printed to a terminal start, by both parts", async () => {
    const { hooks, payload } = world();
    const out = await hooks.run(payload);
    expect(out.org).toContain("SAVED org");
    expect(out.rest).toContain("SAVED rest");
  });

  test("is not printed to a start that names no session but runs without memory, and the command builds it instead", async () => {
    const { hooks, payload } = world();
    const out = await hooks.run(payload, { CODECAST_NO_MEMORY: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(out.all).not.toContain("SAVED");
    expect(out.all).not.toContain("Prior work");
    expect(out.all).toContain("BUILT-BY-COMMAND");
    // No served/refresh bookkeeping ran for the folder's key.
    expect(fs.readdirSync(hooks.cacheDir).filter((n) => !n.startsWith("rendered-dir-"))).toEqual([]);
  });

  test("a session without memory on a machine with stable mode off prints nothing from the hooks", async () => {
    const { hooks, payload } = world();
    fs.writeFileSync(path.join(hooks.ccDir, "config.json"), JSON.stringify({}));
    expect((await hooks.run(payload, { CODECAST_NO_MEMORY: "1" })).all).toBe("");
  });
});
