import { describe, expect, it } from "bun:test";
import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { RUN_PROMPT_PLACEHOLDER, buildRunScript } from "./triggerRunFiles.js";
import { buildRunLaunch, prepareRunLaunch } from "./triggerRunLaunch.js";
import { TriggerPinError, resolveRunAccount, type PinDeps } from "./triggerPins.js";
import { requireSourced, sourceFilePrefix } from "./providerKeyLaunch.js";

const task = (extra: Record<string, unknown> = {}) => ({
  _id: "task1", title: "t", prompt: "p", schedule_type: "once", mode: "apply", agent_type: "claude", ...extra,
});
const NEW_CLIENTS = (Object.keys(LOCAL_AGENT_CLIENTS) as (keyof typeof LOCAL_AGENT_CLIENTS)[]).filter((c) => c !== "claude" && c !== "codex");

describe("a run on any local client", () => {
  it("launches each other client's headless form from the client table", () => {
    for (const agent of NEW_CLIENTS) {
      const launch = buildRunLaunch(task({ agent_type: agent }), {} as any);
      expect(launch.agent).toBe(agent);
      expect(launch.agentBin).toBe(LOCAL_AGENT_CLIENTS[agent].binary);
      // The prompt goes where the table puts it, once.
      expect(launch.extraAgentArgs.filter((a) => a === RUN_PROMPT_PLACEHOLDER)).toHaveLength(1);
      const print = LOCAL_AGENT_CLIENTS[agent].printMode;
      expect(launch.extraAgentArgs).toContain(print.token);
      expect(launch.runSessionUuid).toBeUndefined();
    }
  });

  it("reads the prompt from its file in the script and quotes every other argument", () => {
    const launch = buildRunLaunch(task({ agent_type: "opencode", model: "anthropic/claude-sonnet-4" }), {} as any);
    const script = buildRunScript({
      agentType: "print", agentBin: launch.agentBin, extraAgentArgs: [...launch.extraAgentArgs, "it's"], promptFile: "/tmp/p.txt", scriptFile: "/tmp/s.sh",
    });
    const line = script.split("\n").find((l) => l.startsWith(`${launch.agentBin} `))!;
    expect(line).toContain('"$run_prompt"');
    expect(script).toContain('run_prompt="$(cat /tmp/p.txt)"');
    expect(line).not.toContain(RUN_PROMPT_PLACEHOLDER);
    expect(line).toContain("'it'\\''s'");
    // opencode on an Anthropic key: only claude's and codex's own launches drop it.
    expect(script).not.toContain("unset ANTHROPIC_API_KEY");
    expect(script).toContain("unset CLAUDECODE");
  });

  it("applies the trigger's model and the configured args, as cast exec does", () => {
    const launch = buildRunLaunch(task({ agent_type: "gemini", model: "gemini-2.5-pro" }), { agent_args: { gemini: "--sandbox" } } as any);
    expect(launch.extraAgentArgs).toContain("--sandbox");
    expect(launch.extraAgentArgs).toContain("--model");
  });

  it("gives a run no more rights than the person set for its client", () => {
    const flags = (agent: string, mode?: string) => buildRunLaunch(task({ agent_type: agent }), { agent_permission_modes: mode ? { [agent]: mode } : undefined } as any).extraAgentArgs;
    expect(flags("cursor")).toContain("--force");
    expect(flags("cursor", "default")).not.toContain("--force");
    expect(flags("gemini")).toContain("--yolo");
    expect(flags("gemini", "default")).not.toContain("--yolo");
    expect(flags("opencode")).toContain("--auto");
    expect(flags("opencode", "default")).not.toContain("--auto");
    // The clients whose setting maps to a flag already honored it.
    expect(flags("muse")).toContain("--yolo");
    expect(flags("muse", "default")).not.toContain("--yolo");
    expect(flags("antigravity", "default")).not.toContain("--dangerously-skip-permissions");
  });

  it("sources the managed provider keys for the clients that read them, as a daemon session does", async () => {
    const which = () => "/bin/x";
    const providerKeys = (client: string) => (client === "opencode" || client === "pi" ? ". /keys/agent-provider-env.sh 2>/dev/null || true; " : "");
    const prepared = await prepareRunLaunch(task({ agent_type: "opencode" }), {} as any, undefined, () => {}, { which, providerKeys });
    expect(prepared.providerKeyPrefix).toContain("agent-provider-env.sh");
    const script = buildRunScript({ agentType: "print", agentBin: prepared.launch.agentBin, extraAgentArgs: prepared.launch.extraAgentArgs, promptFile: "/tmp/p.txt", scriptFile: "/tmp/s.sh", providerKeyPrefix: prepared.providerKeyPrefix });
    expect(script).toContain(`${prepared.providerKeyPrefix}opencode `);
    expect((await prepareRunLaunch(task({ agent_type: "gemini" }), {} as any, undefined, () => {}, { which, providerKeys })).providerKeyPrefix).toBe("");
    expect((await prepareRunLaunch(task({ agent_type: "pi" }), {} as any, undefined, () => {}, { which, providerKeys })).providerKeyPrefix).not.toBe("");
  });

  it("says what a definition could not give the client", () => {
    const definition = { name: "reviewer", system_prompt: "Be brief", subagents: [{ name: "h", description: "d", prompt: "p" }] } as any;
    const launch = buildRunLaunch(task({ agent_type: "cursor", agent_definition: "reviewer" }), {} as any, definition);
    expect(launch.warnings.join(" ")).toContain("definition reviewer: ignoring");
    expect(launch.warnings.join(" ")).toContain("subagents (cursor takes no --agents)");
  });

  it("does not run a read-only definition unfenced on a client that has no fence", () => {
    const definition = { name: "auditor", agent: "codex", mode: "propose" } as any;
    // Nothing records that a definition was read-only when its trigger was armed, so no client without a fence runs it,
    // codex included.
    expect(() => buildRunLaunch(task({ agent_type: undefined, agent_definition: "auditor" }), {} as any, definition)).toThrow(/read-only/);
    for (const agent of ["opencode", "cursor", "gemini", "grok", "pi"]) {
      expect(() => buildRunLaunch(task({ agent_type: agent, agent_definition: "auditor" }), {} as any, { ...definition, agent })).toThrow(/read-only/);
    }
    // The same definition on claude is fenced, as it always was.
    const claude = buildRunLaunch(task({ agent_type: "claude", agent_definition: "auditor" }), {} as any, { ...definition, agent: "claude" });
    expect(claude.extraAgentArgs).toContain("--disallowedTools");
  });

  it("does not run a definition's tool limits on a client that cannot hold them", () => {
    const allow = { name: "reader", tools: ["Read"] } as any;
    const deny = { name: "careful", disallowed_tools: ["Bash"] } as any;
    expect(() => buildRunLaunch(task({ agent_type: "cursor", agent_definition: "reader" }), {} as any, allow)).toThrow(/cursor takes no tool allowlist/);
    expect(() => buildRunLaunch(task({ agent_type: "cursor", agent_definition: "careful" }), {} as any, deny)).toThrow(/cursor takes no tool denylist/);
    expect(() => buildRunLaunch(task({ agent_type: "pi", agent_definition: "careful" }), {} as any, deny)).toThrow(/pi takes no tool denylist/);
    expect(buildRunLaunch(task({ agent_type: "pi", agent_definition: "reader" }), {} as any, allow).extraAgentArgs).toContain("--tools");
  });

  it("lets a definition pick the client when the trigger names none", () => {
    const definition = { name: "scout", agent: "opencode" } as any;
    expect(buildRunLaunch(task({ agent_type: undefined, agent_definition: "scout" }), {} as any, definition).agent).toBe("opencode");
    // and the trigger's own choice still wins over it
    expect(buildRunLaunch(task({ agent_type: "gemini", agent_definition: "scout" }), {} as any, definition).agent).toBe("gemini");
  });

  it("keeps running a stored value that names no client as claude, with a line on the log, and refuses a hosted one", () => {
    const stored = buildRunLaunch(task({ agent_type: "gpt-5" }), {} as any);
    expect(stored.agent).toBe("claude");
    expect(stored.warnings.join(" ")).toContain('"gpt-5" names no client, so the run uses claude as it always has');
    expect(buildRunLaunch(task({ agent_type: "claude" }), {} as any).warnings).toEqual([]);
    expect(() => buildRunLaunch(task({ agent_type: undefined }), {} as any, { name: "x", agent: "codecast" } as any)).toThrow(/not on a machine/);
  });

  it("reads the stored spelling: case, spaces and claude-code are claude, and Codex is codex", () => {
    for (const agent_type of ["Claude", " claude ", "Claude-Code", "claude_code"]) expect(buildRunLaunch(task({ agent_type }), {} as any).agent).toBe("claude");
    expect(buildRunLaunch(task({ agent_type: "Codex" }), {} as any).agent).toBe("codex");
  });

  it("never takes the legacy exception for a run whose definition picks codex or is read-only", () => {
    const picks = { name: "auditor", agent: "codex", mode: "propose" } as any;
    // The row stores no agent: codex comes from the definition, which is read-only now, so the fence it cannot hold is refused.
    expect(() => buildRunLaunch(task({ agent_type: undefined, agent_definition: "auditor", mode: "propose" }), {} as any, picks)).toThrow(/cannot be fenced read-only/);
    expect(() => buildRunLaunch(task({ agent_type: "", agent_definition: "auditor", mode: "propose" }), {} as any, picks)).toThrow(/cannot be fenced read-only/);
    // The row stores exactly codex but a read-only definition has been put over it since.
    expect(() => buildRunLaunch(task({ agent_type: "codex", agent_definition: "auditor", mode: "propose" }), {} as any, { name: "auditor", mode: "propose" } as any)).toThrow(/is read-only/);
  });

  it("keeps running only the stored codex trigger that was read-only when armed, and says it is not fenced", () => {
    const limited = { name: "auditor", mode: "propose", tools: ["Read"], disallowed_tools: ["Bash"] } as any;
    expect(() => buildRunLaunch(task({ agent_type: "codex", agent_definition: "auditor" }), {} as any, limited)).toThrow(/cannot be fenced read-only|no tool allowlist/);
    expect(buildRunLaunch(task({ agent_type: "codex", mode: "propose" }), {} as any).warnings.join(" ")).toContain("not fenced");
    expect(buildRunLaunch(task({ agent_type: "codex" }), {} as any).warnings).toEqual([]);
    // A client that never ran as anything else still refuses what it cannot hold.
    expect(() => buildRunLaunch(task({ agent_type: "cursor", agent_definition: "auditor" }), {} as any, limited)).toThrow(/cannot be fenced read-only/);
  });

  it("refuses a read-only run on a client with no fence, and keeps running an old codex one", () => {
    expect(() => buildRunLaunch(task({ agent_type: "cursor", mode: "propose" }), {} as any)).toThrow(/cannot be fenced read-only/);
    expect(buildRunLaunch(task({ agent_type: "codex", mode: "propose" }), {} as any).agent).toBe("codex");
  });

  it("refuses an account on an agent that cannot take one, even if the row got it some other way", () => {
    expect(() => buildRunLaunch(task({ agent_type: "codex", cc_account: "work" }), {} as any)).toThrow(/take no Claude account/);
    expect(() => buildRunLaunch(task({ agent_type: "opencode", claude_profile: "claude-go" }), {} as any)).toThrow(/take no Claude provider profile/);
  });

  it("leaves a claude trigger's launch as it was: claude, the permission skip, a session id", () => {
    const launch = buildRunLaunch(task(), {} as any);
    expect(launch.agent).toBe("claude");
    expect(launch.extraAgentArgs).toContain("--dangerously-skip-permissions");
    expect(launch.runSessionUuid).toBeTruthy();
    expect(buildRunLaunch(task({ agent_type: "claude_code" }), {} as any).agent).toBe("claude");
    expect(buildRunLaunch(task({ agent_type: undefined }), {} as any).agent).toBe("claude");
  });
});

/** The launch of an account with a credential file of its own. */
/** A pinned account's launch drops a credential store the shell inherited, before anything else. */
const NO_STORE = "unset CLAUDE_SECURESTORAGE_CONFIG_DIR; ";
const WORK = sourceFilePrefix("/work.env");
const pins = (over: Partial<PinDeps> = {}): PinDeps => ({
  accountProblem: () => null,
  accountPrefix: (() => ({ prefix: "FLEET; ", account: "fleet" })) as any,
  profileLaunch: async () => ({ prefix: "PROFILE; ", account: "fleet" }),
  ...over,
});

describe("a pinned account", () => {
  const warn = () => {};

  it("runs on the pin, and stays on it", async () => {
    let asked: unknown[] = [];
    const account = await resolveRunAccount({ cc_account: "work" }, warn, pins({
      accountPrefix: ((...a: unknown[]) => { asked = a; return { prefix: WORK, account: "work", profile: "work" }; }) as any,
    }));
    expect(account).toMatchObject({ prefix: `${NO_STORE}${requireSourced(WORK)}`, account: "work", pinned: "account work" });
    // a person's pin: a spent account never moves it (chooseLaunchAccount)
    expect(asked[0]).toBe("work");
    expect(asked[2]).toEqual({ pinBy: "person" });
  });

  it("makes the pin's credential file required, for an account and for a profile", async () => {
    const tolerant = sourceFilePrefix("/cred/work.env");
    const account = await resolveRunAccount({ cc_account: "work" }, warn, pins({ accountPrefix: (() => ({ prefix: tolerant, account: "work", profile: "work" })) as any }));
    expect(account.prefix).toBe(`${NO_STORE}${requireSourced(tolerant)}`);
    expect(account.prefix).toContain("exit 1");
    const profile = await resolveRunAccount({ claude_profile: "claude-go" }, warn, pins({ profileLaunch: async () => ({ prefix: tolerant, account: undefined }) as any }));
    expect(profile.prefix).toContain("exit 1");
    // an unpinned run keeps the tolerant launch it has always had
    expect((await resolveRunAccount({}, warn, pins({ accountPrefix: (() => ({ prefix: tolerant })) as any }))).prefix).toBe(tolerant);
  });

  it("fails a pin the machine no longer has, with who pays in the message", async () => {
    const err = await resolveRunAccount({ cc_account: "gone" }, warn, pins({ accountProblem: () => 'no saved account named "gone" on this machine' })).catch((e) => e);
    expect(err).toBeInstanceOf(TriggerPinError);
    expect(err.message).toContain('no saved account named "gone"');
    expect(err.message).toContain("a pin is a choice about who pays");
  });

  it("fails an account that is saved but signed out, never starting on the fleet's", async () => {
    // the launch helper answers with nothing for the pin: it would have run on the keychain login
    const err = await resolveRunAccount({ cc_account: "work" }, warn, pins({ accountPrefix: (() => ({ prefix: "", account: undefined })) as any })).catch((e) => e);
    expect(err.message).toContain('Account "work" is signed out on this machine');
    expect(err.message).toContain("cast accounts signin work");
    // or answers with another account's launch
    const moved = await resolveRunAccount({ cc_account: "work" }, warn, pins({ accountPrefix: (() => ({ prefix: "OTHER; ", account: "other", profile: "other" })) as any })).catch((e) => e);
    expect(moved).toBeInstanceOf(TriggerPinError);
  });

  it("fails a provider profile this machine no longer has", async () => {
    const gone = Object.assign(new Error("Claude provider profile is not on this machine"), { name: "ClaudeProfileUnavailableError" });
    const err = await resolveRunAccount({ claude_profile: "claude-go" }, warn, pins({ profileLaunch: async () => { throw gone; } })).catch((e) => e);
    expect(err).toBeInstanceOf(TriggerPinError);
    expect(err.message).toContain('"claude-go" is not on this machine');
    expect(err.message).toContain("who pays");
  });

  it("passes any other profile failure on as it is", async () => {
    await expect(resolveRunAccount({ claude_profile: "claude-go" }, warn, pins({ profileLaunch: async () => { throw new Error("disk full"); } }))).rejects.toThrow("disk full");
  });

  it("a trigger with no pin launches on the fleet's account, as before", async () => {
    expect(await resolveRunAccount({}, warn, pins())).toEqual({ prefix: "FLEET; ", account: "fleet" });
  });

  it("refuses both pins at once", async () => {
    await expect(resolveRunAccount({ cc_account: "work", claude_profile: "claude-go" }, warn, pins())).rejects.toThrow(/both an account and a profile/);
  });
});

describe("prepareRunLaunch", () => {
  const warn = () => {};

  it("settles the agent and the account before a run starts", async () => {
    const ready = await prepareRunLaunch(task({ cc_account: "work" }), {} as any, undefined, warn, {
      pins: pins({ accountPrefix: (() => ({ prefix: WORK, account: "work", profile: "work" })) as any }),
    });
    expect(ready.scriptKind).toBe("claude");
    expect(ready.account.prefix).toBe(`${NO_STORE}${requireSourced(WORK)}`);
  });

  it("fails a pinned run whose account is gone rather than start it", async () => {
    await expect(prepareRunLaunch(task({ cc_account: "gone" }), {} as any, undefined, warn, {
      pins: pins({ accountProblem: () => "no saved account" }),
    })).rejects.toThrow(/Account pin: no saved account/);
  });

  it("fails a client that is not installed here", async () => {
    await expect(prepareRunLaunch(task({ agent_type: "opencode" }), {} as any, undefined, warn, { which: () => null })).rejects.toThrow(/opencode is not installed on this machine/);
    const ready = await prepareRunLaunch(task({ agent_type: "opencode" }), {} as any, undefined, warn, { which: () => "/bin/opencode" });
    expect(ready).toMatchObject({ scriptKind: "print", account: { prefix: "" } });
  });

  it("does not look for an account on a client that takes none", async () => {
    const ready = await prepareRunLaunch(task({ agent_type: "codex" }), {} as any, undefined, warn, {
      pins: pins({ accountPrefix: (() => { throw new Error("asked"); }) as any }),
    });
    expect(ready.scriptKind).toBe("codex");
  });
});
