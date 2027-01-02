import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { installedAgentsField, readInstalledAgents } from "./installedAgents.js";

const agents = [{ id: "claude", binary: "claude" }, { id: "antigravity", binary: "agy" }, { id: "grok", binary: "grok" }];
const having = (...names: string[]) => (binary: string) => (names.includes(binary) ? `/bin/${binary}` : null);

describe("installed agents", () => {
  test("the recorded login PATH is searched too, and what neither has is missing", () => {
    const paths: string[] = [];
    const ids = readInstalledAgents(agents, "/opt/nvm/bin", (binary, pathEnv) => { paths.push(pathEnv); return having("claude", "grok")(binary); });
    expect(ids).toEqual(["claude", "grok"]);
    expect(paths.every((p) => p.split(":")[0] === "/opt/nvm/bin")).toBe(true);
  });

  test("with no recorded login PATH an agent not found is unknown, so nothing is reported", () => {
    expect(readInstalledAgents(agents, null, having("claude"))).toBeNull();
    expect(readInstalledAgents(agents, null, having("claude", "agy", "grok"))).toEqual(["antigravity", "claude", "grok"]);
  });

  test("it starts no process", () => {
    expect(readFileSync(new URL("./installedAgents.ts", import.meta.url), "utf8")).not.toMatch(/child_process|spawn\w*\(|exec\w*\(/);
  });

  test("the list is read once per five minutes", () => {
    let reads = 0;
    const read = () => { reads += 1; return ["claude"]; };
    expect(installedAgentsField(1_000, read)).toEqual({ agent_clis: ["claude"] });
    installedAgentsField(31_000, read);
    expect(reads).toBe(1);
    installedAgentsField(1_000 + 5 * 60_000, read);
    expect(reads).toBe(2);
  });
});
