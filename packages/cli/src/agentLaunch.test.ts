import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveAgentLaunch, type AgentDefinitionSpec } from "@codecast/shared/contracts";
import { SAFE_MODE_DENY_RULES, SAFE_MODE_MANDATE, appendedPrompt, definitionLaunchFlags, definitionLaunchFragment } from "./agentLaunch.js";

const reviewer: AgentDefinitionSpec = {
  name: "reviewer",
  description: "d",
  tools: ["Read", "Grep"],
  disallowed_tools: ["Write"],
  system_prompt: "You review.",
};

describe("definitionLaunchFlags", () => {
  test("claude gets allow and deny lists and the appended prompt", () => {
    const flags = definitionLaunchFlags(resolveAgentLaunch(reviewer, {}, "claude"));
    expect(flags.args).toEqual(["--allowedTools", "Read,Grep", "--disallowedTools", "Write"]);
    expect(flags.appendSystemPrompt).toBe("You review.");
    expect(flags.dropped).toEqual([]);
  });
  test("read only adds the safe mode fence on claude and folds the mandate into the prompt", () => {
    const flags = definitionLaunchFlags(resolveAgentLaunch({ ...reviewer, mode: "propose" }, {}, "claude"));
    expect(flags.args.slice(2)).toEqual(["--disallowedTools", "Write", "Edit", "NotebookEdit", ...SAFE_MODE_DENY_RULES]);
    expect(flags.appendSystemPrompt).toBe(`You review.\n\n${SAFE_MODE_MANDATE}`);
  });
  test("pi honors the allowlist only and reports the denylist", () => {
    const flags = definitionLaunchFlags(resolveAgentLaunch({ ...reviewer, agent: "pi" }, {}, "claude"));
    expect(flags.args).toEqual(["--tools", "Read,Grep"]);
    expect(flags.dropped[0]).toContain("disallowed tools");
  });
  test("codex drops the whole tool policy but keeps the mandate", () => {
    const flags = definitionLaunchFlags(resolveAgentLaunch({ ...reviewer, agent: "codex", mode: "propose" }, {}, "claude"));
    expect(flags.args).toEqual([]);
    expect(flags.dropped.length).toBe(3);
    expect(flags.appendSystemPrompt).toContain(SAFE_MODE_MANDATE);
  });
});

describe("definitionLaunchFragment", () => {
  test("writes the prompt to a 0600 file and escapes the tool flags", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-prompts-"));
    const escape = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const { fragment, warning } = definitionLaunchFragment({ ...reviewer, mode: "propose" }, "claude", { dir, key: "conv-1", escape });
    expect(warning).toBeUndefined();
    expect(fragment).toContain(" '--allowedTools' 'Read,Grep'");
    expect(fragment).toContain("'Bash(git push:*)'");
    const file = path.join(dir, "conv-1.md");
    expect(fragment.endsWith(` --append-system-prompt "$(cat ${file})"`)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(`You review.\n\n${SAFE_MODE_MANDATE}`);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
  test("the line of a session without memory joins the definition's own prompt in the one file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-prompts-"));
    const escape = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const { fragment } = definitionLaunchFragment(reviewer, "claude", { dir, key: "conv-3", escape, extraPrompt: "THE LINE" });
    expect(fragment.match(/--append-system-prompt/g)).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, "conv-3.md"), "utf8")).toBe("You review.\n\nTHE LINE");
  });
  test("a client with no prompt flag gets no file and a warning", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-prompts-"));
    const { fragment, warning } = definitionLaunchFragment(reviewer, "codex", { dir, key: "conv-2", escape: (s) => s });
    expect(fragment).toBe("");
    expect(warning).toContain("system prompt");
    // The server puts it there for a spawn on such a client; a switch to one is not a spawn.
    expect(warning).toContain("only a spawn on codex gets it, in its first turn");
    expect(fs.existsSync(path.join(dir, "conv-2.md"))).toBe(false);
  });
});

describe("a definition's subagents", () => {
  const station: AgentDefinitionSpec = {
    name: "flow-station",
    description: "A flow station's session",
    subagents: [{ name: "presenter", description: "Writes and posts the decision", prompt: "Make the card \"plain\".\nThen post it.", model: "opus" }],
  };

  test("claude gets them as --agents, by name, with what each is for and its instructions", () => {
    const flags = definitionLaunchFlags(resolveAgentLaunch(station, { agent: "claude" }, "claude"), "claude");
    const at = flags.args.indexOf("--agents");
    expect(at).toBeGreaterThan(-1);
    expect(JSON.parse(flags.args[at + 1])).toEqual({ presenter: { description: "Writes and posts the decision", prompt: "Make the card \"plain\".\nThen post it.", model: "opus" } });
    expect(flags.dropped).toEqual([]);
  });

  test("a typed launch reads them from a private file, never from the typed line", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-"));
    const { fragment } = definitionLaunchFragment(station, "claude", { dir, key: "conv-9", escape: (s) => `'${s}'` });
    expect(fragment).toContain(`--agents "$(cat ${path.join(dir, "conv-9-agents.md")})"`);
    expect(fragment).not.toContain("Make the card");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "conv-9-agents.md"), "utf-8")).presenter.prompt).toContain("Then post it.");
  });

  test("another client drops them, and says so", () => {
    const flags = definitionLaunchFlags(resolveAgentLaunch(station, { agent: "codex" }, "codex"), "codex");
    expect(flags.args).not.toContain("--agents");
    expect(flags.dropped.join(" ")).toContain("subagents");
  });
});

describe("appendedPrompt", () => {
  test("joins the prompts that are set into the one an SDK host appends, and is nothing when none is", () => {
    expect(appendedPrompt(undefined, undefined)).toEqual({});
    expect(appendedPrompt("A", undefined)).toEqual({ appendSystemPrompt: "A" });
    expect(appendedPrompt(undefined, "LINE")).toEqual({ appendSystemPrompt: "LINE" });
    expect(appendedPrompt("A", "LINE")).toEqual({ appendSystemPrompt: "A\n\nLINE" });
  });
});
