import { describe, expect, it } from "bun:test";
import { LOCAL_AGENT_CLIENTS } from "./agentClients";
import {
  TRIGGER_CLIENT_SUPPORT,
  triggerAgentLabel,
  triggerAgentNotes,
  triggerPinLabel,
  PIN_NEVER_FALLS_BACK,
  runSummaryForOthers,
  triggerAgentRefusal,
  triggerRefusalOf,
  triggerClientOf,
  triggerNeedsNewDaemon,
  triggerProfileFieldOf,
  triggerProfilesOf,
} from "./triggerAgent";

describe("trigger client support", () => {
  it("has a row for every local client and none for anything else", () => {
    expect(Object.keys(TRIGGER_CLIENT_SUPPORT).sort()).toEqual(Object.keys(LOCAL_AGENT_CLIENTS).sort());
  });

  it("reads an unset agent as claude and the stored spellings as claude", () => {
    expect(triggerClientOf(undefined)).toBe("claude");
    expect(triggerClientOf("")).toBe("claude");
    expect(triggerClientOf("claude_code")).toBe("claude");
    expect(triggerClientOf("cowork")).toBe("claude");
    expect(triggerClientOf("opencode")).toBe("opencode");
    expect(triggerClientOf("codecast")).toBeNull();
    expect(triggerClientOf("toString")).toBeNull();
  });
});

describe("a run's summary as others read it", () => {
  const run = (cc_account: string, last_run_failed = false) => ({ cc_account, last_run_failed });

  it("keeps the words and the outcome of a run that only happens to hold the account's name", () => {
    expect(runSummaryForOthers("All workflows passed", run("work"))).toBe("All workflows passed");
    expect(runSummaryForOthers("Reworked the network retries", run("work"))).toBe("Reworked the network retries");
    expect(runSummaryForOthers("Failed: tmux is not installed", run("a", true))).toBe("Failed: tmux is not installed");
    expect(runSummaryForOthers("Merged work-2 and work.b", run("work"))).toBe("Merged work-2 and work.b");
  });

  it("takes the name out where it stands alone, in any case, and says nothing else of the outcome", () => {
    expect(runSummaryForOthers("Checked usage of Work, work. (work)", run("work"))).toBe("Checked usage of [hidden], [hidden]. ([hidden])");
    expect(runSummaryForOthers("Failed: j.doe-1 ran out of room", run("j.doe-1", true))).toBe("Failed: [hidden] ran out of room");
    expect(runSummaryForOthers("Ran on claude-go", { claude_profile: "claude-go" })).toBe("Ran on [hidden]");
    expect(runSummaryForOthers("Ran on go", { opencode_profile: "go" })).toBe("Ran on [hidden]");
    expect(runSummaryForOthers("Ran on work", { codex_profile: "work" })).toBe("Ran on [hidden]");
  });

  it("words a failure of the pin itself without the name or the accounts saved beside it", () => {
    const failed = `Failed: Account pin: no saved account named "work" on this machine (saved: home, spare). ${PIN_NEVER_FALLS_BACK}`;
    expect(runSummaryForOthers(failed, run("work", true))).toContain("was not available");
    // The same words quoted by a run that did not fail: no failure is made up, and no name gets out.
    const quoted = runSummaryForOthers(failed.replace("Failed: ", "Explained: "), run("work"))!;
    expect(quoted).toStartWith("Explained: ");
    expect(quoted).not.toMatch(/work|home|spare/);
  });
});

describe("triggerAgentRefusal", () => {
  it("lets every client run unpinned in apply mode", () => {
    for (const agent of Object.keys(TRIGGER_CLIENT_SUPPORT)) expect(triggerAgentRefusal({ agent_type: agent, mode: "apply" })).toBeNull();
  });

  it("names the clients when the agent is unknown", () => {
    expect(triggerAgentRefusal({ agent_type: "nope" })).toContain("opencode");
  });

  it("refuses an account or a profile on an agent that cannot take one", () => {
    expect(triggerAgentRefusal({ agent_type: "codex", cc_account: "work" })).toContain("codex runs take no Claude account");
    expect(triggerAgentRefusal({ agent_type: "opencode", claude_profile: "claude-go" })).toContain("take no Claude provider profile");
    expect(triggerAgentRefusal({ agent_type: "claude", cc_account: "work" })).toBeNull();
    expect(triggerAgentRefusal({ agent_type: "claude", claude_profile: "claude-go" })).toBeNull();
  });

  it("takes an OpenCode profile on an opencode run and a Claude profile on a claude run, and a profile of the other client on neither", () => {
    expect(triggerAgentRefusal({ agent_type: "opencode", opencode_profile: "go" })).toBeNull();
    const wrong = triggerAgentRefusal({ agent_type: "claude", opencode_profile: "go" })!;
    expect(wrong).toContain("claude runs take no OpenCode profile");
    expect(wrong).toContain("or run it as opencode");
    expect(triggerAgentRefusal({ agent_type: "cursor", opencode_profile: "go" })).toContain("cursor runs take no OpenCode profile");
    expect(triggerRefusalOf({ agent_type: "opencode", claude_profile: "claude-go" })!.kind).toBe("profile_client");
    // A name that cannot be an OpenCode profile id (lowercase only) is not stored.
    expect(triggerRefusalOf({ agent_type: "opencode", opencode_profile: "Go" })!.kind).toBe("profile_name");
    expect(triggerAgentRefusal({ agent_type: "opencode", opencode_profile: "go", cc_account: "work" })).toContain("one of --account and --profile");
    expect(triggerRefusalOf({ agent_type: "opencode", opencode_profile: "go", claude_profile: "claude-go" })!.kind).toBe("two_pins");
  });

  it("takes a Codex profile on a codex run, and on no other client", () => {
    expect(triggerAgentRefusal({ agent_type: "codex", codex_profile: "work" })).toBeNull();
    expect(triggerRefusalOf({ agent_type: "codex", codex_profile: "Work Home" })!.kind).toBe("profile_name");
    // On another client it is the wrong kind, and now says to run it as codex, which can hold one.
    const other = triggerRefusalOf({ agent_type: "opencode", codex_profile: "work" })!;
    expect(other.kind).toBe("profile_client");
    expect(other.cli).toContain("run it as codex");
    expect(other.plain).not.toMatch(/--|cast /);
    expect(triggerRefusalOf({ agent_type: "claude", codex_profile: "work" })!.kind).toBe("profile_client");
    expect(triggerRefusalOf({ agent_type: "codex", codex_profile: "work", cc_account: "a" })!.kind).toBe("two_pins");
    expect(triggerRefusalOf({ agent_type: "codex", codex_profile: "work", opencode_profile: "go" })!.kind).toBe("two_pins");
  });

  it("reads --profile as the profile of the client the trigger runs", () => {
    expect(triggerProfileFieldOf(undefined)).toBe("claude_profile");
    expect(triggerProfileFieldOf("Claude-Code")).toBe("claude_profile");
    expect(triggerProfileFieldOf("opencode")).toBe("opencode_profile");
    expect(triggerProfileFieldOf("codex")).toBe("codex_profile");
    // A client with no profiles gets claude's, so the refusal says what a profile is for.
    expect(triggerProfileFieldOf("cursor")).toBe("claude_profile");
    expect(triggerProfilesOf({ opencode_profile: "go", cc_account: "work" })).toEqual([{ kind: "opencode", field: "opencode_profile", id: "go" }]);
  });

  it("refuses an account and a profile together, and a name that is neither", () => {
    expect(triggerAgentRefusal({ agent_type: "claude", cc_account: "work", claude_profile: "claude-go" })).toContain("one of --account and --profile");
    expect(triggerAgentRefusal({ agent_type: "claude", cc_account: "a b" })).toContain("not an account name");
    expect(triggerAgentRefusal({ agent_type: "claude", claude_profile: "Claude Go" })).toContain("not a profile id");
  });

  it("refuses a read-only run on a client with no fence, but lets a codex trigger that exists keep running", () => {
    expect(triggerAgentRefusal({ agent_type: "cursor", mode: "propose" })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "propose" })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true })).toBeNull();
    // The exception is the row's own: the agent a definition picks, or none stored, never takes it.
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", storedAgent: null, mode: "propose", existing: true })).toContain("cannot be fenced read-only");
    expect(triggerAgentRefusal({ agent_type: "cursor", storedAgent: "cursor", mode: "propose", existing: true })).not.toBeNull();
    expect(triggerAgentRefusal({ agent_type: "claude", mode: "propose" })).toBeNull();
  });

  it("does not let the old read-only codex row gain a profile: it would run with full access", () => {
    const stored = { agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true };
    expect(triggerAgentRefusal(stored)).toBeNull();
    const withProfile = triggerRefusalOf({ ...stored, codex_profile: "work" })!;
    expect(withProfile.kind).toBe("read_only_client");
    expect(withProfile.plain).toContain("cannot be read-only");
    // Taking the mode off, or the profile away, is allowed again.
    expect(triggerAgentRefusal({ ...stored, mode: "apply", codex_profile: "work" })).toBeNull();
    expect(triggerAgentRefusal({ ...stored, codex_profile: null })).toBeNull();
  });
});

describe("triggerAgentNotes", () => {
  it("says what a client without a session id up front gives up", () => {
    expect(triggerAgentNotes({ agent_type: "gemini" }).join(" ")).toContain("starts over at its next firing");
    expect(triggerAgentNotes({ agent_type: "claude" })).toEqual([]);
  });

  it("says what a definition loses on a client", () => {
    const notes = triggerAgentNotes({ agent_type: "cursor", agent_definition: "reviewer" }).join(" ");
    expect(notes).toContain("prompt");
    expect(triggerAgentNotes({ agent_type: "pi", agent_definition: "reviewer" }).join(" ")).not.toContain("system prompt flag");
  });
});

describe("a definition's limits", () => {
  it("count as the run's own: a read-only definition needs a fence, a tool list needs a client that holds it", () => {
    expect(triggerAgentRefusal({ agent_type: "codex", definition: { name: "auditor", mode: "propose" } })).toContain('the definition "auditor" is read-only');
    // A Codex row stored before the check as read-only keeps running (its launch says it is not fenced). A new add or an
    // update to codex does not get that, and neither does a read-only definition put over the row since.
    const stored = { agent_type: "codex", storedAgent: "codex", mode: "propose", existing: true };
    expect(triggerAgentRefusal(stored)).toBeNull();
    expect(triggerAgentRefusal({ ...stored, definition: { name: "a", mode: "propose" } })).toContain('the definition "a" is read-only');
    // A tool list, or a definition that is read-only on a trigger that was not, is no part of what ran before.
    expect(triggerAgentRefusal({ ...stored, definition: { name: "a", tools: ["Read"] } })).toContain("no tool allowlist");
    expect(triggerAgentRefusal({ agent_type: "codex", mode: "apply", existing: true, definition: { name: "a", mode: "propose" } })).toContain("is read-only");
    expect(triggerAgentRefusal({ agent_type: "codex", definition: { name: "a", mode: "propose" } })).not.toBeNull();
    expect(triggerAgentRefusal({ agent_type: "cursor", existing: true, definition: { name: "a", mode: "propose" } })).not.toBeNull();
    expect(triggerAgentRefusal({ agent_type: "claude", definition: { name: "a", mode: "propose", tools: ["Read"], disallowed_tools: ["Bash"] } })).toBeNull();
    expect(triggerAgentRefusal({ agent_type: "cursor", definition: { tools: ["Read"] } })).toContain("no tool allowlist");
    expect(triggerAgentRefusal({ agent_type: "pi", definition: { tools: ["read"] } })).toBeNull();
    expect(triggerAgentRefusal({ agent_type: "pi", definition: { disallowed_tools: ["bash"] } })).toContain("no tool denylist");
  });

  it("note what is only a preference", () => {
    expect(triggerAgentNotes({ agent_type: "gemini", agent_definition: "d", definition: { subagents: [{}] } }).join(" ")).toContain("helpers");
    expect(triggerAgentNotes({ agent_type: "claude", agent_definition: "d", definition: { subagents: [{}] } }).join(" ")).not.toContain("helpers");
  });
});

describe("triggerAgentLabel", () => {
  it("names the client, the model and the pin", () => {
    expect(triggerAgentLabel({})).toBe("claude/default");
    expect(triggerAgentLabel({ agent_type: "opencode", model: "anthropic/claude-sonnet-4" })).toBe("opencode/anthropic/claude-sonnet-4");
    expect(triggerAgentLabel({ agent_type: "claude", cc_account: "work" })).toBe("claude/default (account work)");
    expect(triggerAgentLabel({ agent_type: "claude", claude_profile: "claude-go" })).toBe("claude/default (profile claude-go)");
    expect(triggerAgentLabel({ agent_definition: "scout" })).toBe("as scout/default");
    expect(triggerAgentLabel({ agent_type: "codecast" })).toBe("codecast");
    expect(triggerPinLabel({})).toBeUndefined();
    expect(triggerAgentLabel({ agent_type: "opencode", opencode_profile: "go" })).toBe("opencode/default (profile go)");
    expect(triggerPinLabel({ codex_profile: "work" })).toBe("profile work");
  });
});

describe("triggerNeedsNewDaemon", () => {
  it("is false for what every daemon launches and true for pins and the newer clients", () => {
    expect(triggerNeedsNewDaemon({})).toBe(false);
    expect(triggerNeedsNewDaemon({ agent_type: "codex" })).toBe(false);
    expect(triggerNeedsNewDaemon({ agent_type: "claude_code" })).toBe(false);
    expect(triggerNeedsNewDaemon({ agent_type: "opencode" })).toBe(true);
    expect(triggerNeedsNewDaemon({ cc_account: "work" })).toBe(true);
    expect(triggerNeedsNewDaemon({ claude_profile: "claude-go" })).toBe(true);
    expect(triggerNeedsNewDaemon({ agent_type: "opencode", opencode_profile: "go" })).toBe(true);
    expect(triggerNeedsNewDaemon({ agent_type: "codex", codex_profile: "work" })).toBe(true);
  });
});

describe("what a tool allowlist does on each client", () => {
  it("says the allowlist is enforced only on pi, and that claude only pre-approves", () => {
    const refusal = triggerAgentRefusal({ agent_type: "cursor", definition: { name: "reader", tools: ["Read"] } })!;
    expect(refusal).toContain('"reader"');
    expect(refusal).toContain("only pi enforces an allowlist");
    expect(refusal).toContain("on claude the allowed tools only pre-approve");
    expect(refusal).not.toContain("run it as claude");
    expect(triggerAgentRefusal({ agent_type: "claude", definition: { tools: ["Read"] } })).toBeNull();
    expect(triggerAgentNotes({ agent_type: "claude", agent_definition: "reader", definition: { tools: ["Read"] } }).join(" ")).toContain("pre-approved, not as a limit");
    expect(triggerAgentNotes({ agent_type: "pi", agent_definition: "reader", definition: { tools: ["Read"] } }).join(" ")).not.toContain("pre-approved");
  });
});

describe("triggerRefusalOf", () => {
  const choices = [
    { agent_type: "nope" },
    { agent_type: "claude", cc_account: "work", claude_profile: "claude-go" },
    { agent_type: "codex", cc_account: "work" },
    { agent_type: "claude", cc_account: "a b" },
    { agent_type: "opencode", claude_profile: "claude-go" },
    { agent_type: "claude", claude_profile: "Claude Go" },
    { agent_type: "codex", mode: "propose" },
    { agent_type: "codex", mode: "apply", definition: { name: "scout", mode: "propose" } },
    { agent_type: "cursor", mode: "apply", definition: { name: "scout", tools: ["Read"] } },
    { agent_type: "cursor", mode: "apply", definition: { name: "scout", disallowed_tools: ["Bash"] } },
  ];

  it("says each refusal as a kind, with the command line's sentence unchanged and a plain one that names no flag or command", () => {
    const kinds = choices.map((c) => triggerRefusalOf(c)!.kind);
    expect(kinds).toEqual(["unknown_agent", "two_pins", "account_client", "account_name", "profile_client", "profile_name", "read_only_client", "definition_read_only", "tools_client", "denylist_client"]);
    for (const c of choices) {
      const r = triggerRefusalOf(c)!;
      expect(r.cli).toBe(triggerAgentRefusal(c)!);
      expect(r.plain).not.toMatch(/--|cast |\bsee cast\b/);
      expect(r.plain.length).toBeGreaterThan(10);
    }
    expect(triggerRefusalOf({ agent_type: "codex", cc_account: "work" })!.plain).toBe("codex runs take no Claude account. Remove the account, or run it as claude");
  });

  it("is null for what runs", () => {
    expect(triggerRefusalOf({ agent_type: "claude", cc_account: "work", mode: "propose" })).toBeNull();
  });
});

describe("pausedRunGoing", () => {
  const lease = { lease_holder: "dev-a", lease_expires_at: 1_000 };
  it("is a paused row whose lease has not lapsed, and no other row", async () => {
    const { pausedRunGoing } = await import("./triggerAgent");
    expect(pausedRunGoing({ status: "paused", ...lease }, 999)).toBe(true);
    expect(pausedRunGoing({ status: "paused", ...lease }, 1_000)).toBe(false); // lapsed: a dead machine's old lease is no run
    expect(pausedRunGoing({ status: "paused" }, 0)).toBe(false);
    expect(pausedRunGoing({ status: "paused", lease_holder: "dev-a" }, 0)).toBe(false);
    expect(pausedRunGoing({ status: "running", ...lease }, 999)).toBe(false); // a running row is not a paused one
    expect(pausedRunGoing({ status: "scheduled", ...lease }, 999)).toBe(false);
  });
});
