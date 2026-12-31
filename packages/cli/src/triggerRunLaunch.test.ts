import { describe, expect, it } from "bun:test";
import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { RUN_PROMPT_PLACEHOLDER, buildRunScript } from "./triggerRunFiles.js";
import { buildRunLaunch, prepareRunLaunch, runArgsWithMemory } from "./triggerRunLaunch.js";
import { noMemorySwitches } from "@codecast/shared/contracts/noMemoryLaunch";
import { TriggerPinError, resolveRunAccount, resolveRunProfile, type PinDeps } from "./triggerPins.js";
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

describe("a run pinned to an OpenCode profile", () => {
  const warn = () => {};
  const which = () => "/bin/opencode";
  const profile = (over: Partial<PinDeps> = {}): PinDeps => pins({
    opencodeLaunch: async (id) => ({ prefix: `. '/cfg/opencode-profile-${id}.sh' && `, args: (args) => [...args, "--standalone"] }),
    ...over,
  });
  const named = (name: string, message = "boom") => Object.assign(new Error(message), { name });

  it("launches as a session under the profile does: its env file first, the profile's argv, never the machine's keys", async () => {
    const ready = await prepareRunLaunch(task({ agent_type: "opencode", opencode_profile: "go", model: "anthropic/claude-sonnet-4" }), {} as any, undefined, warn, {
      which, pins: profile(), providerKeys: () => ". /keys/agent-provider-env.sh 2>/dev/null || true; ",
    });
    expect(ready.providerKeyPrefix).toBe(". '/cfg/opencode-profile-go.sh' && ");
    expect(ready.providerKeyPrefix).not.toContain("agent-provider-env");
    expect(ready.account).toEqual({ prefix: "", pinned: "profile go" });
    expect(ready.launch.extraAgentArgs.at(-1)).toBe("--standalone");
    expect(ready.launch.extraAgentArgs).toContain("anthropic/claude-sonnet-4"); // the trigger's own model still rides
    const script = buildRunScript({ agentType: "print", agentBin: ready.launch.agentBin, extraAgentArgs: ready.launch.extraAgentArgs, promptFile: "/tmp/p.txt", scriptFile: "/tmp/s.sh", providerKeyPrefix: ready.providerKeyPrefix });
    expect(script).toContain(". '/cfg/opencode-profile-go.sh' && opencode ");
  });

  it("does not touch the profile launch for a run that pins none", async () => {
    const ready = await prepareRunLaunch(task({ agent_type: "opencode" }), {} as any, undefined, warn, {
      which, pins: profile({ opencodeLaunch: async () => { throw new Error("asked"); } }), providerKeys: () => "KEYS; ",
    });
    expect(ready.providerKeyPrefix).toBe("KEYS; ");
    expect(ready.account.pinned).toBeUndefined();
  });

  it("fails a profile the machine no longer has, with who pays in the message, and starts nothing on the machine's login", async () => {
    const err = await prepareRunLaunch(task({ agent_type: "opencode", opencode_profile: "go" }), {} as any, undefined, warn, {
      which, pins: profile({ opencodeLaunch: async () => { throw named("OpencodeProfileUnavailableError"); } }),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(TriggerPinError);
    expect(err.message).toContain('OpenCode profile "go" is not on this machine');
    expect(err.message).toContain("a pin is a choice about who pays");
  });

  it("fails a machine that cannot launch profiles (OpenCode too old or missing) and any other launch failure, each as a pin failure", async () => {
    const refused = await resolveRunProfile({ opencode_profile: "go" }, { opencodeLaunch: async () => { throw named("OpencodeProfileRefusedError", "This OpenCode is version 1. Profiles need OpenCode v2."); } }).catch((e) => e);
    expect(refused).toBeInstanceOf(TriggerPinError);
    expect(refused.message).toContain("Profiles need OpenCode v2");
    expect(refused.message).toContain("who pays");
    const other = await resolveRunProfile({ opencode_profile: "go" }, { opencodeLaunch: async () => { throw new Error("EACCES /home/x/secret/path"); } }).catch((e) => e);
    expect(other).toBeInstanceOf(TriggerPinError);
    expect(other.message).not.toContain("/home/x");
  });

  it("fails a launch that comes back with no env file to source, which would be the machine's own login", async () => {
    const err = await resolveRunProfile({ opencode_profile: "go" }, { opencodeLaunch: async () => ({ prefix: "", args: (a) => a }) }).catch((e) => e);
    expect(err).toBeInstanceOf(TriggerPinError);
    expect(err.message).toContain("no launch file");
  });

  it("reads the disk through the real launch, and a machine with no such profile fails the run", async () => {
    const err = await resolveRunProfile({ opencode_profile: "pin-test-absent" }).catch((e) => e);
    expect(err).toBeInstanceOf(TriggerPinError);
    expect(err.message).toContain('"pin-test-absent" is not on this machine');
  });

  it("answers nothing for a trigger that pins no profile", async () => {
    expect(await resolveRunProfile({})).toBeUndefined();
  });
});

describe("a run under a Codex profile", () => {
  const warn = () => {};
  const profile = { id: "work", model: undefined, home: "/h/work", homeKind: "snapshot" } as any;
  const deps = (over: Record<string, unknown> = {}) => ({ profile: async () => profile, models: async () => ["gpt-5.5-codex"], ...over });

  it("is not a pane: the launch carries the profile, the pane's rights and the model, and no account or key prefix", async () => {
    const prepared = await prepareRunLaunch(task({ agent_type: "codex", codex_profile: "work", model: "gpt-5.5-codex" }), {} as any, undefined, warn, {
      pins: pins({ accountPrefix: (() => { throw new Error("asked"); }) as any }),
      codexProfile: deps(),
    });
    expect(prepared.codexProfile).toMatchObject({ profile, pinned: "profile work", sandbox: "danger-full-access", approvalPolicy: "never", model: "gpt-5.5-codex" });
    expect(prepared.account).toEqual({ prefix: "", pinned: "profile work" });
    expect(prepared.providerKeyPrefix).toBe("");
  });

  it("an unpinned codex run launches as it always did, in a pane", async () => {
    const prepared = await prepareRunLaunch(task({ agent_type: "codex" }), {} as any, undefined, warn, { codexProfile: { profile: async () => { throw new Error("asked"); } } });
    expect(prepared.codexProfile).toBeUndefined();
    expect(prepared.scriptKind).toBe("codex");
  });

  it("falls back on the profile's own model when the trigger names none", async () => {
    const prepared = await prepareRunLaunch(task({ agent_type: "codex", codex_profile: "work" }), {} as any, undefined, warn, { codexProfile: deps({ profile: async () => ({ ...profile, model: "gpt-5.4" }) }) });
    expect(prepared.codexProfile?.model).toBe("gpt-5.4");
  });

  it("stops a run whose profile this machine lacks, or lists no such model, before anything is launched", async () => {
    const gone = Object.assign(new Error("gone"), { name: "CodexProfileUnavailableError" });
    const missing = await prepareRunLaunch(task({ agent_type: "codex", codex_profile: "work" }), {} as any, undefined, warn, { codexProfile: deps({ profile: async () => { throw gone; } }) }).catch((e) => e);
    expect(missing).toBeInstanceOf(TriggerPinError);
    expect(missing.message).toContain('Codex profile "work" is not on this machine');
    const model = await prepareRunLaunch(task({ agent_type: "codex", codex_profile: "work", model: "other" }), {} as any, undefined, warn, { codexProfile: deps() }).catch((e) => e);
    expect(model).toBeInstanceOf(TriggerPinError);
    expect(model.message).toContain('has no model "other"');
    const unknown = await prepareRunLaunch(task({ agent_type: "codex", codex_profile: "work" }), {} as any, undefined, warn, { codexProfile: deps({ profile: async () => { throw new Error("disk"); } }) }).catch((e) => e);
    expect(unknown).toBeInstanceOf(TriggerPinError);
    expect(unknown.message).toContain("could not be checked");
    expect(unknown.message).not.toContain("disk");
  });

  it("lets a profile that lists no models carry any model", async () => {
    const prepared = await prepareRunLaunch(task({ agent_type: "codex", codex_profile: "work", model: "anything" }), {} as any, undefined, warn, { codexProfile: deps({ models: async () => [] }) });
    expect(prepared.codexProfile?.model).toBe("anything");
  });

  it("stops a claude run that holds a profile of another client, and an opencode run that holds Claude's", () => {
    expect(() => buildRunLaunch(task({ agent_type: "claude", opencode_profile: "go" }), {} as any)).toThrow(/claude runs take no OpenCode profile/);
    expect(() => buildRunLaunch(task({ agent_type: "opencode", claude_profile: "claude-go" }), {} as any)).toThrow(/take no Claude provider profile/);
    expect(() => buildRunLaunch(task({ agent_type: "cursor", opencode_profile: "go" }), {} as any)).toThrow(/cursor runs take no OpenCode profile/);
  });
});

describe("a run of a session without memory", () => {
  it("takes its agent's options in front of the prompt, and the one line after an appended prompt", () => {
    expect(runArgsWithMemory(["--x"], { args: [] })).toEqual(["--x"]);
    expect(runArgsWithMemory(["--x", "--", "prompt"], { args: ["-c", "k=v"] })).toEqual(["--x", "-c", "k=v", "--", "prompt"]);
    expect(runArgsWithMemory(["--append-system-prompt", "own"], { args: [], line: "LINE" })).toEqual(["--append-system-prompt", "own\n\nLINE"]);
  });

  it("starts a client with no switch of its own with the flag alone, before the prompt is read", () => {
    const launch = buildRunLaunch(task({ agent_type: "opencode" }), {} as any);
    const switches = noMemorySwitches("opencode");
    expect(switches.args).toEqual([]);
    const script = buildRunScript({ agentType: "print", agentBin: launch.agentBin, extraAgentArgs: runArgsWithMemory(launch.extraAgentArgs, switches), promptFile: "/tmp/p.txt", scriptFile: "/tmp/s.sh", env: switches.env }).split("\n");
    expect(script).toContain("export CODECAST_NO_MEMORY='1'");
    expect(script.indexOf("export CODECAST_NO_MEMORY='1'")).toBeLessThan(script.findIndex((l) => l.startsWith("run_prompt=")));
  });
});
