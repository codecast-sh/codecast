import { describe, expect, test } from "bun:test";
import { inLoginShell, installedAgentsField, readInstalledAgents } from "./installedAgents.js";

const agents = [{ id: "claude", binary: "claude" }, { id: "antigravity", binary: "agy" }, { id: "grok", binary: "grok" }];

describe("installed agents", () => {
  test("an agent counts from the PATH or the login shell, and only the rest are missing", async () => {
    const asked: string[][] = [];
    const ids = await readInstalledAgents(agents, (b) => b === "claude", async (names) => { asked.push(names); return new Set(["grok"]); });
    expect(ids).toEqual(["claude", "grok"]);
    expect(asked).toEqual([["agy", "grok"]]);
  });

  test("a shell that does not answer reports nothing, so no agent is hidden", async () => {
    expect(await readInstalledAgents(agents, (b) => b === "claude", async () => null)).toBeNull();
    expect(await inLoginShell(["sh"], "/nonexistent/shell")).toBeNull();
  });

  test("a real shell is asked for each name", async () => {
    expect(await inLoginShell(["sh", "surely-not-a-command"], "/bin/bash")).toEqual(new Set(["sh"]));
  });

  test("the beat never waits: the first carries nothing, the next carries the list, and it is read once per half hour", async () => {
    let reads = 0;
    const read = async () => { reads += 1; return ["claude"]; };
    expect(installedAgentsField(1_000, read)).toEqual({});
    await Bun.sleep(0);
    expect(installedAgentsField(31_000, read)).toEqual({ agent_clis: ["claude"] });
    expect(reads).toBe(1);
    installedAgentsField(1_000 + 30 * 60_000, read);
    expect(reads).toBe(2);
  });
});
