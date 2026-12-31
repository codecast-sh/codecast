import { describe, expect, it } from "bun:test";
import { checkTriggerAgent, leftPinnedNote } from "./triggerAgentCli.js";

const run = (flags: Parameters<typeof checkTriggerAgent>[0], deps: Parameters<typeof checkTriggerAgent>[2] = {}) => {
  const said: string[] = [];
  return checkTriggerAgent(flags, (l) => said.push(l), deps).then((result) => ({ ...result, said }));
};

describe("cast trigger add: the agent and its pin", () => {
  it("sends nothing when no agent was typed, so a definition or the default picks it", async () => {
    expect(await run({})).toEqual({ agent: undefined, said: [] });
  });

  it("accepts every local client, lowercased, and claude-code as claude", async () => {
    expect((await run({ agent: "OpenCode" })).agent).toBe("opencode");
    expect((await run({ agent: "claude-code" })).agent).toBe("claude");
    for (const agent of ["cursor", "gemini", "pi", "grok", "muse", "antigravity", "codex"]) expect((await run({ agent })).error).toBeUndefined();
  });

  it("refuses an unknown agent, naming the ones there are", async () => {
    expect((await run({ agent: "nope" })).error).toContain("Use one of: claude, codex, cursor");
  });

  it("refuses an account or a profile on an agent that cannot take one", async () => {
    expect((await run({ agent: "gemini", account: "work" })).error).toContain("gemini runs take no Claude account");
    expect((await run({ agent: "cursor", profile: "claude-go" })).error).toContain("take no Claude provider profile");
    expect((await run({ agent: "claude", account: "work", profile: "claude-go" })).error).toContain("one of --account and --profile");
  });

  it("reads --profile as the profile of the client the run is: OpenCode's on opencode, and none on codex, which no pane can carry", async () => {
    expect((await run({ agent: "opencode", profile: "go" })).error).toBeUndefined();
    expect((await run({ as: "scout", profile: "go" }, { definition: async () => ({ agent: "opencode" }) })).error).toBeUndefined();
    expect((await run({ agent: "opencode", profile: "Go" })).error).toContain("not a profile id");
    expect((await run({ agent: "codex", profile: "work" })).error).toContain("cannot run under a Codex profile yet");
    expect((await run({ agent: "opencode", profile: "go", account: "work" })).error).toContain("one of --account and --profile");
  });

  it("warns about an OpenCode profile this machine lacks, and not for a Claude one on an opencode run", async () => {
    const seen: string[] = [];
    const problem = (id: string, kind: string) => { seen.push(kind); return `${kind} profile "${id}" is not on this machine`; };
    const out = await run({ agent: "opencode", profile: "go" }, { profileProblem: problem });
    expect(seen).toEqual(["opencode"]);
    expect(out.said.join("\n")).toContain("warning: opencode profile");
    await run({ profile: "claude-go" }, { profileProblem: problem });
    expect(seen).toEqual(["opencode", "claude"]);
  });

  it("does not check a profile on this machine while it cannot tell whose it is: an edit with no agent, or a definition it could not read", async () => {
    const seen: string[] = [];
    const deps = { profileProblem: (id: string, kind: string) => { seen.push(kind); return `${kind} profile "${id}" is not on this machine`; } };
    expect((await run({ profile: "go", update: true }, deps)).said).toEqual([]);
    const unread = await run({ profile: "go", as: "scout" }, { ...deps, definition: async () => { throw new Error("offline"); } });
    expect(unread.said.join("\n")).not.toContain("is not on this machine");
    expect(seen).toEqual([]);
    await run({ agent: "opencode", profile: "go", update: true }, deps);
    expect(seen).toEqual(["opencode"]);
  });

  it("names no command that does not exist when a profile id is wrong", async () => {
    expect((await run({ profile: "Not An Id" })).error).toBe('"Not An Id" is not a profile id');
    expect((await run({ agent: "opencode", profile: "Not An Id" })).error).toContain("cast opencode profile list");
  });

  it("refuses --safe where the client has no fence", async () => {
    expect((await run({ agent: "cursor", safe: true })).error).toContain("cannot be fenced read-only");
    expect((await run({ agent: "cursor", mode: "propose" })).error).toContain("cannot be fenced read-only");
    expect((await run({ agent: "claude", safe: true })).error).toBeUndefined();
  });

  it("says what a client gives up", async () => {
    const out = await run({ agent: "opencode", as: "reviewer" });
    expect(out.said.join("\n")).toContain("note: the opencode run is linked to this trigger once its session syncs");
    expect(out.said.join("\n")).toContain("system prompt flag");
  });

  it("checks the client a definition picks when none was typed", async () => {
    const out = await run({ as: "scout", account: "work" }, { definition: async () => ({ agent: "opencode" }) });
    expect(out.error).toContain("opencode runs take no Claude account");
    expect((await run({ as: "scout", safe: true }, { definition: async () => ({ agent: "claude" }) })).error).toBeUndefined();
  });

  it("refuses a definition whose limits the client cannot hold, at add", async () => {
    const readOnly = await run({ as: "auditor" }, { definition: async () => ({ agent: "codex", mode: "propose", name: "auditor" }) });
    expect(readOnly.error).toContain('the definition "auditor" is read-only');
    const tools = await run({ as: "reader", agent: "gemini" }, { definition: async () => ({ tools: ["Read"], name: "reader" }) });
    expect(tools.error).toContain("gemini takes no tool allowlist");
    expect((await run({ as: "auditor", agent: "claude" }, { definition: async () => ({ agent: "codex", mode: "propose", name: "auditor" }) })).error).toBeUndefined();
  });

  it("says so when the definition cannot be read, instead of checking nothing quietly", async () => {
    const out = await run({ as: "scout" }, { definition: async () => { throw new Error("offline"); } });
    expect(out.said.join("\n")).toContain('could not read the definition "scout"');
  });

  it("warns when this machine lacks the account, but only for a trigger bound to this machine", async () => {
    const problem = () => 'no saved account named "work" on this machine';
    expect((await run({ account: "work" }, { accountProblem: problem })).said.join("\n")).toContain("warning: no saved account named");
    expect((await run({ account: "work", device: "studio" }, { accountProblem: problem })).said).toEqual([]);
  });

  it("warns when this machine lacks the profile, but only for a trigger bound to this machine", async () => {
    const problem = () => 'Claude provider profile "claude-go" is not on this machine';
    expect((await run({ profile: "claude-go" }, { profileProblem: problem })).said.join("\n")).toContain("warning: Claude provider profile");
    expect((await run({ profile: "claude-go", device: "studio" }, { profileProblem: problem })).said).toEqual([]);
    expect((await run({ profile: "" }, { profileProblem: problem })).said).toEqual([]);
  });

  it("says how many pinned trigger runs a fleet-wide switch or continue left alone, and nothing when none", () => {
    expect(leftPinnedNote(0)).toBe("");
    expect(leftPinnedNote(undefined)).toBe("");
    expect(leftPinnedNote(2)).toContain("2 trigger run(s) held to a pinned account stayed where they are");
  });
});
