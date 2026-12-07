import { describe, expect, it } from "bun:test";
import {
  isSessionStartedRefusal,
  SESSION_STARTED_REFUSAL,
  AGENT_CLIENTS,
  AGENT_LAUNCH_OPTIONS,
  LOCAL_AGENT_CLIENTS,
  HostedAgentClientError,
  isHostedAgentType,
  localAgentClient,
  AGENT_PICKER_OPTIONS,
  agentDisplayName,
  isPinnableAgentId,
  launchRailOptions,
  agentSupportsExecutionTransport,
  agentSupportsFork,
  agentReconstitutes,
  agentForksFromAnyMessage,
  agentForksNatively,
  canSessionBecomeAgent,
  capabilitySupport,
  fromConvexAgentType,
  InvalidExecutionAgentTypeError,
  parseExecutionAgentClientId,
  toConvexAgentType,
  type AgentClientId,
  type CapabilityKindSupport,
} from "./agentClients";
import { pinnedAgentIds, pinnableAgentIds, pinnedLaunchOptions, pinnedPickerOptions } from "./agentPins";
import { CAPABILITY_KINDS, type CapabilityKind } from "./capabilities";

// fromConvexAgentType is the single convex-spelling -> daemon-spelling translation.
// The daemon launch/resume mutations (users.startSession, conversations.switchSessionAgent,
// tasks.assignToAgent) delegate their daemon-agent decision to it — those sites are
// mutation-wrapped and have no plain-function seam, so this unit test is the guard.
// Load-bearing cases: (1) "cursor" must pass through — a 2-branch ternary
// (codex/gemini else claude) used to collapse it to "claude", so cursor sessions
// resumed as `claude --resume`; (2) "opencode" (phase 1) and "pi" (phase 2) are
// first-class and must map to themselves — resuming either as `claude --resume`
// would be wrong. tsc can't catch a wrong-but-valid AgentClientId.
describe("fromConvexAgentType", () => {
  it("maps every current convex spelling to its daemon id", () => {
    expect(fromConvexAgentType("claude_code")).toBe("claude");
    expect(fromConvexAgentType("codex")).toBe("codex");
    expect(fromConvexAgentType("cursor")).toBe("cursor");
    expect(fromConvexAgentType("gemini")).toBe("gemini");
    expect(fromConvexAgentType("opencode")).toBe("opencode");
    expect(fromConvexAgentType("pi")).toBe("pi");
    expect(fromConvexAgentType("grok")).toBe("grok");
    expect(fromConvexAgentType("muse")).toBe("muse");
    expect(fromConvexAgentType("antigravity")).toBe("antigravity");
  });

  it("normalizes cowork, unknown, null and undefined to claude", () => {
    expect(fromConvexAgentType("cowork")).toBe("claude");
    expect(fromConvexAgentType("whatever")).toBe("claude");
    expect(fromConvexAgentType(null)).toBe("claude");
    expect(fromConvexAgentType(undefined)).toBe("claude");
  });
});

describe("toConvexAgentType", () => {
  it("round-trips each daemon id back to its convex spelling", () => {
    expect(toConvexAgentType("claude")).toBe("claude_code");
    expect(toConvexAgentType("codex")).toBe("codex");
    expect(toConvexAgentType("cursor")).toBe("cursor");
    expect(toConvexAgentType("gemini")).toBe("gemini");
    expect(toConvexAgentType("opencode")).toBe("opencode");
    expect(toConvexAgentType("pi")).toBe("pi");
    expect(toConvexAgentType("grok")).toBe("grok");
    expect(toConvexAgentType("muse")).toBe("muse");
    expect(toConvexAgentType("antigravity")).toBe("antigravity");
  });
});

describe("parseExecutionAgentClientId", () => {
  it("accepts every canonical execution id and explicit compatibility alias", () => {
    expect(parseExecutionAgentClientId("claude")).toBe("claude");
    expect(parseExecutionAgentClientId("claude_code")).toBe("claude");
    expect(parseExecutionAgentClientId("cowork")).toBe("claude");
    expect(parseExecutionAgentClientId("codex")).toBe("codex");
    expect(parseExecutionAgentClientId("cursor")).toBe("cursor");
    expect(parseExecutionAgentClientId("gemini")).toBe("gemini");
    expect(parseExecutionAgentClientId("opencode")).toBe("opencode");
    expect(parseExecutionAgentClientId("pi")).toBe("pi");
    expect(parseExecutionAgentClientId("grok")).toBe("grok");
    expect(parseExecutionAgentClientId("muse")).toBe("muse");
    expect(parseExecutionAgentClientId("antigravity")).toBe("antigravity");
  });

  it("fails closed for unknown, nullish, and non-string execution values", () => {
    for (const value of ["whatever", "", null, undefined, 1, {}]) {
      expect(() => parseExecutionAgentClientId(value)).toThrow(InvalidExecutionAgentTypeError);
    }
  });

  it("does not change the permissive legacy/display parser", () => {
    expect(fromConvexAgentType("whatever")).toBe("claude");
    expect(fromConvexAgentType(null)).toBe("claude");
  });
});

describe("print mode", () => {
  it("declares a print mode for every local client", () => {
    for (const [id, d] of Object.entries(LOCAL_AGENT_CLIENTS)) {
      expect(d.printMode, id).toBeDefined();
      expect(["flag", "subcommand"]).toContain(d.printMode.kind);
      expect(d.printMode.token.length).toBeGreaterThan(0);
    }
  });

  it("uses -p for flag clients and a subcommand for codex/opencode", () => {
    expect(AGENT_CLIENTS.claude.printMode).toEqual({ kind: "flag", token: "-p" });
    expect(AGENT_CLIENTS.cursor.printMode).toEqual({ kind: "flag", token: "-p" });
    expect(AGENT_CLIENTS.pi.printMode).toEqual({ kind: "flag", token: "-p" });
    expect(AGENT_CLIENTS.grok.printMode).toEqual({ kind: "flag", token: "-p", promptAsValue: true });
    expect(AGENT_CLIENTS.gemini.printMode).toEqual({ kind: "flag", token: "-p", promptAsValue: true });
    expect(AGENT_CLIENTS.codex.printMode).toEqual({ kind: "subcommand", token: "exec" });
    expect(AGENT_CLIENTS.opencode.printMode).toEqual({ kind: "subcommand", token: "run" });
    expect(AGENT_CLIENTS.muse.printMode).toEqual({ kind: "subcommand", token: "exec" });
    expect(AGENT_CLIENTS.antigravity.printMode).toEqual({ kind: "flag", token: "-p", promptAsValue: true });
  });
});

describe("fenced execution transports", () => {
  it("declares the exact implemented transport set for every agent family", () => {
    expect(AGENT_CLIENTS.claude.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.codex.executionTransports).toEqual(["tmux", "app-server"]);
    expect(AGENT_CLIENTS.cursor.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.gemini.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.opencode.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.pi.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.grok.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.muse.executionTransports).toEqual(["tmux"]);
    expect(AGENT_CLIENTS.antigravity.executionTransports).toEqual(["tmux"]);
  });

  it("rejects unsupported app-server and external routing without fallback", () => {
    expect(agentSupportsExecutionTransport("codex", "app-server")).toBe(true);
    expect(agentSupportsExecutionTransport("claude", "app-server")).toBe(false);
    expect(agentSupportsExecutionTransport("opencode", "app-server")).toBe(false);
    for (const agent of Object.keys(AGENT_CLIENTS) as Array<keyof typeof AGENT_CLIENTS>) {
      expect(agentSupportsExecutionTransport(agent, "external")).toBe(false);
    }
  });
});

// The new-session agent row (web AgentSwitcher + mobile sheet) renders from
// AGENT_LAUNCH_OPTIONS; the launch model/effort rail from launchRailOptions.
// Both are pure registry derivations — these tests pin the shape each surface
// relies on (eight clients, honest labels, launch rail hides picker-only models
// and prepends the "default" effort stop).
describe("new-session launch options", () => {
  it("derives one launch option per local registry client, in declaration order", () => {
    expect(AGENT_LAUNCH_OPTIONS.map((a) => a.id)).toEqual(
      Object.keys(LOCAL_AGENT_CLIENTS) as Array<keyof typeof LOCAL_AGENT_CLIENTS>,
    );
    for (const opt of AGENT_LAUNCH_OPTIONS) {
      expect(opt.convexType).toBe(AGENT_CLIENTS[opt.id].convexId);
      expect(opt.label).toBe(AGENT_CLIENTS[opt.id].displayName);
      expect(opt.label.length).toBeGreaterThan(0);
    }
  });

  it("launch rail prepends the default effort stop", () => {
    const claude = launchRailOptions(AGENT_CLIENTS.claude.modelConfig!);
    expect(claude.models.some((m) => m.key === "opus")).toBe(true);
    expect(claude.efforts).toEqual(["default", "low", "medium", "high", "xhigh", "max"]);

    // No-effort clients still get the default stop (opencode's effort list is empty).
    const opencode = launchRailOptions(AGENT_CLIENTS.opencode.modelConfig!);
    expect(opencode.efforts).toEqual(["default"]);
  });

  it("offers the current Codex models and extended reasoning levels", () => {
    const codex = launchRailOptions(AGENT_CLIENTS.codex.modelConfig!);
    expect(codex.models.map((model) => model.key)).toEqual([
      "default", "gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
      "gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark",
      // Codex Cloud's plain launch; its ask mode and attempts are hidden keys the composer's own switches set.
      "cloud",
      // The Agents API lane: its default launch, then one key per model it runs.
      "api", "api:gpt-6-astra", "api:gpt-5.6-sol", "api:gpt-5.6-terra", "api:gpt-5.6-luna",
      "api:gpt-5.5", "api:gpt-5.4", "api:gpt-5.4-mini",
    ]);
    expect(codex.efforts).toEqual(["default", "low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  it("offers the observed Muse Spark model and full reasoning-effort range", () => {
    const muse = launchRailOptions(AGENT_CLIENTS.muse.modelConfig!);
    expect(muse.models.map((model) => model.key)).toEqual([
      "default",
      "muse-spark-1.3-contributor",
    ]);
    expect(muse.efforts).toEqual(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  });
});

// capabilitySupport is derived from agentFileTargets — the same slots a driver
// reads — so these tests pin the DERIVATION against a hand-written oracle of
// what was actually verified on real machines (scratchpad research 2026-08-12/13).
// A cell drifting here means either a target slot changed without its verified
// fact, or the derivation broke — both are the "UI says supported, driver writes
// nothing" bug this function exists to prevent.
describe("capabilitySupport", () => {
  const ALL_CLIENTS = Object.keys(AGENT_CLIENTS) as AgentClientId[];

  // The full verified matrix. Load-bearing cells: claude/mcp native (claude mcp
  // is the safe writer for ~/.claude.json), claude/plugin render (settings.json
  // enabledPlugins is the mechanism, not `claude plugin install`), codex/hook
  // write (installStableHookCodex already writes ~/.codex/hooks.json),
  // cursor/subagent and cursor/hook unsupported (format/shape unverified).
  const ORACLE: Record<AgentClientId, Record<CapabilityKind, CapabilityKindSupport>> = {
    claude: {
      snippet: "write",
      skill: "write",
      command: "unsupported",
      subagent: "write",
      mcp: "native",
      plugin: "render",
      hook: "write",
    },
    codex: {
      snippet: "write",
      skill: "write",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "native",
      plugin: "unsupported",
      hook: "write",
    },
    cursor: {
      snippet: "write",
      skill: "write",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "write",
      plugin: "unsupported",
      hook: "unsupported",
    },
    gemini: {
      snippet: "unsupported",
      skill: "unsupported",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "unsupported",
      plugin: "unsupported",
      hook: "unsupported",
    },
    opencode: {
      snippet: "unsupported",
      skill: "unsupported",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "unsupported",
      plugin: "unsupported",
      hook: "unsupported",
    },
    pi: {
      snippet: "unsupported",
      skill: "unsupported",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "unsupported",
      plugin: "unsupported",
      hook: "unsupported",
    },
    // Verified 2026-08-26 (planted-file `grok inspect` in a sandbox HOME, works
    // logged out): AGENTS.md instruction slots and all four skills dirs load;
    // `grok mcp` is the native MCP manager. Hooks (a config DIRECTORY), plugins
    // (`grok plugin` semantics unverified) and subagents stay honestly
    // unsupported.
    grok: {
      snippet: "write",
      skill: "write",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "native",
      plugin: "unsupported",
      hook: "unsupported",
    },
    // Verified with a scratch HOME: `muse skills install --scope user`
    // lands under ~/.config/muse/skills, `muse skills list --source`
    // shows ~/.agents/skills (user) and .agents/skills (project, trusted);
    // `muse init --dry-run` scaffolds project AGENTS.md as project rules;
    // `mcpServers` lives in ~/.config/muse/settings.json with
    // `muse mcp login|logout` as the native manager. No user instruction
    // file, project settings file, hooks, subagents, or plugins verified.
    muse: {
      snippet: "write",
      skill: "write",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "native",
      plugin: "unsupported",
      hook: "unsupported",
    },
    // Verified 2026-11-22 (agy 1.5.14, planted files): a project AGENTS.md and
    // a user ~/.gemini/GEMINI.md both reached `agy -p`. Skills, MCP, hooks and
    // plugins appear only in agy's bundled docs, so they stay unsupported.
    antigravity: {
      snippet: "write",
      skill: "unsupported",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "unsupported",
      plugin: "unsupported",
      hook: "unsupported",
    },
    // The hosted assistant runs in codecast's backend and reads no file on
    // any machine: every kind is honestly unsupported.
    codecast: {
      snippet: "unsupported",
      skill: "unsupported",
      command: "unsupported",
      subagent: "unsupported",
      mcp: "unsupported",
      plugin: "unsupported",
      hook: "unsupported",
    },
  };

  it("answers a defined support value for every (kind, client) pair", () => {
    for (const client of ALL_CLIENTS) {
      for (const kind of CAPABILITY_KINDS) {
        const support = capabilitySupport(kind, client);
        expect(["native", "write", "render", "unsupported"]).toContain(support);
      }
    }
  });

  it("matches the verified oracle matrix cell for cell", () => {
    for (const client of ALL_CLIENTS) {
      for (const kind of CAPABILITY_KINDS) {
        expect(`${client}/${kind}=${capabilitySupport(kind, client)}`).toBe(
          `${client}/${kind}=${ORACLE[client][kind]}`,
        );
      }
    }
  });

  it("clients without verified file targets are wholly unsupported (honest absence)", () => {
    for (const client of ["gemini", "opencode", "pi"] as const) {
      expect(AGENT_CLIENTS[client].agentFileTargets).toBeUndefined();
      for (const kind of CAPABILITY_KINDS) {
        expect(capabilitySupport(kind, client)).toBe("unsupported");
      }
    }
  });

  // Adversarial: the strict AgentClientId type is one `as` cast away from a raw
  // wire string ("claude_code", agent_type values convex/web pass around). An
  // out-of-registry value must ANSWER "unsupported" — true of an unknown client
  // — never crash with a TypeError on `.agentFileTargets` of undefined.
  it("answers unsupported for out-of-registry strings instead of throwing", () => {
    for (const bogus of ["claude_code", "cowork", "whatever", ""]) {
      for (const kind of CAPABILITY_KINDS) {
        expect(capabilitySupport(kind, bogus as AgentClientId)).toBe("unsupported");
      }
    }
  });
});

// The path invariant: this module is isomorphic (Convex/browser/Hermes) and
// cannot resolve a home directory, so every declared target must be a portable
// TEMPLATE — user-level paths start with the `~/` placeholder, project-level
// paths are repo-root-relative, and nothing is ever a resolved absolute path or
// uses a platform separator.
describe("agentFileTargets path templates", () => {
  const withTargets = Object.values(AGENT_CLIENTS).filter((d) => d.agentFileTargets);

  it("declares targets for exactly the verified clients", () => {
    expect(withTargets.map((d) => d.id).sort()).toEqual(["antigravity", "claude", "codex", "cursor", "grok", "muse"]);
  });

  // The cross-client `.agents/skills` project dir is read by cursor (via
  // sharedProject) AND codex (its project slot IS that dir). The two claims are
  // coupled: a driver writing codex project skills silently serves cursor, and
  // the fleet mirror attributes the dir to both. Claude reads neither the
  // shared user dir nor the shared project dir (symlink-only) — a slot
  // appearing there would tell a driver to write bytes claude never loads.
  it("pins who reads the cross-client .agents/skills project dir", () => {
    expect(AGENT_CLIENTS.cursor.agentFileTargets?.skillsDir?.sharedProject).toBe(".agents/skills");
    // grok reads both the shared user dir and the shared project dir directly
    // (skills.rs lookup order; all four verified live by inspect).
    expect(AGENT_CLIENTS.grok.agentFileTargets?.skillsDir?.shared).toBe("~/.agents/skills");
    expect(AGENT_CLIENTS.grok.agentFileTargets?.skillsDir?.sharedProject).toBe(".agents/skills");
    expect(AGENT_CLIENTS.codex.agentFileTargets?.skillsDir?.project).toBe(".agents/skills");
    expect(AGENT_CLIENTS.codex.agentFileTargets?.skillsDir?.sharedProject).toBeUndefined();
    // muse reads the user config dir, the shared user dir, and the shared
    // project dir — but has no muse-native project dir (a planted
    // .muse/skills is ignored) and no verified user instruction file.
    expect(AGENT_CLIENTS.muse.agentFileTargets?.skillsDir?.user).toBe("~/.config/muse/skills");
    expect(AGENT_CLIENTS.muse.agentFileTargets?.skillsDir?.shared).toBe("~/.agents/skills");
    expect(AGENT_CLIENTS.muse.agentFileTargets?.skillsDir?.sharedProject).toBe(".agents/skills");
    expect(AGENT_CLIENTS.muse.agentFileTargets?.skillsDir?.project).toBeUndefined();
    expect(AGENT_CLIENTS.muse.agentFileTargets?.instructionFile?.project).toBe("AGENTS.md");
    expect(AGENT_CLIENTS.muse.agentFileTargets?.instructionFile?.user).toBeUndefined();
    expect(AGENT_CLIENTS.muse.agentFileTargets?.mcpConfig?.user).toBe("~/.config/muse/settings.json");
    expect(AGENT_CLIENTS.claude.agentFileTargets?.skillsDir?.shared).toBeUndefined();
    expect(AGENT_CLIENTS.claude.agentFileTargets?.skillsDir?.sharedProject).toBeUndefined();
  });

  it("user-level paths are ~/ templates; project paths are repo-relative; none absolute", () => {
    for (const d of withTargets) {
      const t = d.agentFileTargets!;
      const userLevel = [
        t.instructionFile?.user,
        t.skillsDir?.user,
        t.skillsDir?.shared,
        t.agentsDir?.user,
        t.mcpConfig?.user,
        t.pluginSettings?.user,
        t.hooksConfig?.path,
      ].filter((p): p is string => p !== undefined);
      const projectLevel = [
        t.instructionFile?.project,
        t.skillsDir?.project,
        t.skillsDir?.sharedProject,
        t.agentsDir?.project,
        t.mcpConfig?.project,
        t.pluginSettings?.project,
        t.pluginSettings?.local,
      ].filter((p): p is string => p !== undefined);

      // Each client must declare at least one target on both sides — an empty
      // agentFileTargets object would grant nothing while looking populated.
      expect(userLevel.length).toBeGreaterThan(0);
      expect(projectLevel.length).toBeGreaterThan(0);

      for (const p of userLevel) {
        expect(p.startsWith("~/")).toBe(true);
      }
      for (const p of projectLevel) {
        expect(p.startsWith("~")).toBe(false);
      }
      for (const p of [...userLevel, ...projectLevel]) {
        expect(p.startsWith("/")).toBe(false);
        expect(p.includes("\\")).toBe(false);
      }
    }
  });
});

// Fork and switch gates are registry facts, read by the web (per-message fork
// control, switch menu, palette), the mutations (forkFromMessage,
// switchSessionAgent) and the daemon (native fork branch, reconstitution).
// One wrong flag here would show a fork control that fabricates a context-less
// session, or stamp an agent on a row the daemon then cannot launch — the
// grok-labelled Claude session of 2026-09-05.
describe("fork and switch capability helpers", () => {
  it("offers fork for claude/codex/opencode/grok and hides it for cursor/gemini/pi", () => {
    expect(agentSupportsFork("claude_code")).toBe(true);
    expect(agentSupportsFork("codex")).toBe(true);
    expect(agentSupportsFork("opencode")).toBe(true);
    expect(agentSupportsFork("grok")).toBe(true);
    expect(agentSupportsFork("cursor")).toBe(false);
    expect(agentSupportsFork("gemini")).toBe(false);
    expect(agentSupportsFork("pi")).toBe(false);
    expect(agentSupportsFork("muse")).toBe(false);
  });

  it("forks from any message only where the history can be rebuilt or cut by API", () => {
    expect(agentForksFromAnyMessage("claude_code")).toBe(true);
    expect(agentForksFromAnyMessage("codex")).toBe(true);
    expect(agentForksFromAnyMessage("opencode")).toBe(true);
    // grok: native copy at the tip, rebuilt bundle for an earlier message.
    expect(agentForksFromAnyMessage("grok")).toBe(true);
    expect(agentForksFromAnyMessage("pi")).toBe(false);
    expect(agentForksFromAnyMessage("muse")).toBe(false);
  });

  it("grok is the native-fork client and declares the resume-flag command", () => {
    expect(agentForksNatively("grok")).toBe(true);
    expect(agentForksNatively("claude_code")).toBe(false);
    expect(agentForksNatively("opencode")).toBe(false);
    expect(AGENT_CLIENTS.grok.forkCmd!("parent-id", "child-id")).toBe(
      "grok --resume parent-id --fork-session --session-id child-id",
    );
  });

  it("a native-fork client always declares fork", () => {
    for (const d of Object.values(AGENT_CLIENTS)) {
      if (d.forkCmd) expect(d.capabilities.fork).toBe(true);
    }
  });

  it("reconstitution is claude, codex, gemini, grok and pi — the daemon's transcript writers", () => {
    expect(agentReconstitutes("claude_code")).toBe(true);
    expect(agentReconstitutes(undefined)).toBe(true);
    expect(agentReconstitutes("codex")).toBe(true);
    expect(agentReconstitutes("gemini")).toBe(true);
    expect(agentReconstitutes("grok")).toBe(true);
    expect(agentReconstitutes("pi")).toBe(true);
    // opencode rebuilds through its serve API (one noReply import message).
    expect(agentReconstitutes("opencode")).toBe(true);
    // cursor's SQLite store: nothing codecast can write.
    expect(agentReconstitutes("cursor")).toBe(false);
    // muse: transcript sync reads session.jsonl, but no writer exists yet
    // that muse will load — a switch into muse with history refuses up front.
    expect(agentReconstitutes("muse")).toBe(false);
  });

  it("a blank session can become any agent; one with history only a rebuildable one", () => {
    expect(canSessionBecomeAgent("cursor", 0)).toBe(true);
    expect(canSessionBecomeAgent("cursor", undefined)).toBe(true);
    expect(canSessionBecomeAgent("cursor", 12)).toBe(false);
    expect(canSessionBecomeAgent("opencode", 1)).toBe(true);
    expect(canSessionBecomeAgent("pi", 12)).toBe(true);
    expect(canSessionBecomeAgent("grok", 12)).toBe(true);
    expect(canSessionBecomeAgent("codex", 12)).toBe(true);
    expect(canSessionBecomeAgent("claude_code", 12)).toBe(true);
    expect(canSessionBecomeAgent("muse", 0)).toBe(true);
    expect(canSessionBecomeAgent("muse", 12)).toBe(false);
  });
});

describe("pinned agents", () => {
  it("defaults to every client not marked unpinned, with gemini left out", () => {
    const ids = pinnedAgentIds(undefined);
    expect(ids).not.toContain("gemini");
    expect(ids).toContain("claude");
    expect(ids).toEqual((Object.keys(LOCAL_AGENT_CLIENTS) as Array<keyof typeof LOCAL_AGENT_CLIENTS>).filter((id) => LOCAL_AGENT_CLIENTS[id].pinnedByDefault !== false));
  });

  it("a user's list wins, in registry order, dropping unknown ids", () => {
    const known = pinnableAgentIds();
    expect(pinnedAgentIds(["gemini", "nope", "claude"], known)).toEqual(["claude", "gemini"]);
    expect(pinnedAgentIds([], known)).toEqual([]);
  });

  it("a client added after the list was saved follows its own default", () => {
    const known = pinnableAgentIds().filter((id) => id !== "antigravity");
    expect(pinnedAgentIds(["claude"], known)).toEqual(["claude", "antigravity"]);
    // A list saved before the known set was recorded predates antigravity.
    expect(pinnedAgentIds(["claude"])).toEqual(["claude", "antigravity"]);
    // Once the list records antigravity, unpinning it holds.
    expect(pinnedAgentIds(["claude"], pinnableAgentIds())).toEqual(["claude"]);
  });

  it("a picker keeps the agent a session already runs", () => {
    expect(pinnedLaunchOptions(["claude"], "gemini").map((o) => o.id)).toEqual(["claude", "gemini"]);
    expect(pinnedLaunchOptions(undefined, null).map((o) => o.id)).toEqual(pinnedAgentIds(undefined));
  });

  it("the hosted assistant is pinnable but unpinned by default", () => {
    expect(pinnedAgentIds(undefined)).not.toContain("codecast");
    expect(pinnedAgentIds(["codecast", "claude"], pinnableAgentIds())).toEqual(["claude", "codecast"]);
    expect(isPinnableAgentId("codecast")).toBe(true);
    expect(isPinnableAgentId("claude")).toBe(true);
    expect(isPinnableAgentId("claude_code")).toBe(false);
    expect(isPinnableAgentId("toString")).toBe(false);
  });
});

// Two agent lists on purpose: AGENT_LAUNCH_OPTIONS is what a machine launches
// (local only, the daemon's side), AGENT_PICKER_OPTIONS is what a person can
// start a conversation with (every client, the hosted assistant included).
describe("picker options vs launch options", () => {
  it("launch options stay local-only", () => {
    expect(AGENT_LAUNCH_OPTIONS.map((o) => o.id)).toEqual(Object.keys(LOCAL_AGENT_CLIENTS) as Array<keyof typeof LOCAL_AGENT_CLIENTS>);
    expect(AGENT_LAUNCH_OPTIONS.some((o) => isHostedAgentType(o.convexType))).toBe(false);
  });

  it("picker options are every client, local then hosted, flagged", () => {
    expect(AGENT_PICKER_OPTIONS.map((o) => o.id)).toEqual(Object.keys(AGENT_CLIENTS) as Array<keyof typeof AGENT_CLIENTS>);
    expect(AGENT_PICKER_OPTIONS.filter((o) => !o.hosted).map((o) => o.id)).toEqual(AGENT_LAUNCH_OPTIONS.map((o) => o.id));
    const hosted = AGENT_PICKER_OPTIONS.filter((o) => o.hosted);
    expect(hosted).toEqual([{ id: "codecast", convexType: "codecast", label: "Cast", hosted: true }]);
    for (const o of AGENT_PICKER_OPTIONS) {
      expect(o.convexType).toBe(AGENT_CLIENTS[o.id].convexId);
      expect(o.label).toBe(AGENT_CLIENTS[o.id].displayName);
    }
  });

  it("a picker shows the hosted assistant when kept or pinned", () => {
    expect(pinnedPickerOptions(["claude"], null, pinnableAgentIds()).map((o) => o.id)).toEqual(["claude"]);
    expect(pinnedPickerOptions(["claude"], "codecast", pinnableAgentIds()).map((o) => o.id)).toEqual(["claude", "codecast"]);
    expect(pinnedPickerOptions(["codecast", "codex"], null, pinnableAgentIds()).map((o) => o.id)).toEqual(["codex", "codecast"]);
  });
});

describe("agentDisplayName", () => {
  it("names every client in either spelling", () => {
    expect(agentDisplayName("claude_code")).toBe("Claude");
    expect(agentDisplayName("claude")).toBe("Claude");
    expect(agentDisplayName(undefined)).toBe("Claude");
    expect(agentDisplayName("codex_cli")).toBe("Codex");
    expect(agentDisplayName("muse")).toBe("Muse Spark");
    expect(agentDisplayName("codecast")).toBe("Cast");
  });

  it("passes through a value the registry does not know", () => {
    expect(agentDisplayName("cowork")).toBe("cowork");
    expect(agentDisplayName("someday")).toBe("someday");
  });
});

// The hosted assistant (plan pl-840) is a registry client with no machine
// behind it: it names itself and translates like any client, the new-
// conversation pickers offer it, but no launch list, execution boundary or
// local-run lookup accepts it rather than inventing a binary or a pane.
describe("the hosted codecast client", () => {
  it("translates both ways and is the only hosted client", () => {
    expect(fromConvexAgentType("codecast")).toBe("codecast");
    expect(toConvexAgentType("codecast")).toBe("codecast");
    expect(AGENT_CLIENTS.codecast.displayName).toBe("Cast");
    expect(Object.keys(AGENT_CLIENTS).filter((id) => isHostedAgentType(id))).toEqual(["codecast"]);
    expect(isHostedAgentType("claude_code")).toBe(false);
    expect(isHostedAgentType(undefined)).toBe(false);
  });

  it("stays out of every local path: pickers, pins, execution and local lookups", () => {
    expect("codecast" in LOCAL_AGENT_CLIENTS).toBe(false);
    expect(AGENT_LAUNCH_OPTIONS.some((o) => o.id === ("codecast" as string))).toBe(false);
    expect(pinnedLaunchOptions(["codecast", "claude"], "codecast").map((o) => o.id)).toEqual(["claude"]);
    expect(() => parseExecutionAgentClientId("codecast")).toThrow(InvalidExecutionAgentTypeError);
    expect(() => localAgentClient("codecast")).toThrow(HostedAgentClientError);
    expect(localAgentClient("codex")).toBe(LOCAL_AGENT_CLIENTS.codex);
    expect(agentSupportsExecutionTransport("codecast", "hosted")).toBe(true);
    expect(agentSupportsExecutionTransport("codecast", "tmux")).toBe(false);
    expect(agentSupportsFork("codecast")).toBe(false);
    expect(agentForksNatively("codecast")).toBe(false);
    expect(capabilitySupport("skill", "codecast")).toBe("unsupported");
  });
});

// Antigravity CLI (agy 1.5.14): the facts measured on a live pane and install.
describe("antigravity descriptor", () => {
  const agy = AGENT_CLIENTS.antigravity;

  it("launches agy and resumes a conversation by id", () => {
    expect(agy.binary).toBe("agy");
    expect(agy.resumeCmd("42733a6f-f5ef-48ca-9f08-d571bd62efdd")).toBe("agy --conversation 42733a6f-f5ef-48ca-9f08-d571bd62efdd");
    expect(agy.transcriptRoots).toEqual(["~/.gemini/antigravity-cli/brain"]);
    expect(agy.tmuxPrefix).toBe("ag");
  });

  it("reads the composer under its rule, never the trust dialog or a shell continuation", () => {
    const idle = "────────────────\n> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n────────────────\n? for shortcuts      auto · Gemini 4 Argon · high";
    const empty = "────────────────\n>\n────────────────";
    const trust = "Do you trust the contents of this project?\nAntigravity CLI requires permission to read, edit, and execute files here.\n> Yes, I trust this folder\n  No, exit\n  ↑/↓ Navigate · enter Confirm";
    const shell = "$ echo 'unterminated\n> ";
    expect(agy.promptReadyPattern.test(idle)).toBe(true);
    expect(agy.promptReadyPattern.test(empty)).toBe(true);
    expect(agy.promptReadyPattern.test(trust)).toBe(false);
    expect(agy.promptReadyPattern.test(shell)).toBe(false);
    expect(agy.paneReadiness?.frameCompleteAfter?.test(idle)).toBe(true);
    expect(agy.paneReadiness?.frameCompleteAfter?.test(trust)).toBe(false);
  });

  it("forks and reconstitutes nothing, so moves into it are refused up front", () => {
    expect(agy.capabilities.fork).toBeFalsy();
    expect(agy.capabilities.reconstitute).toBeFalsy();
    expect(agy.forkCmd).toBeUndefined();
  });
});

describe("isSessionStartedRefusal", () => {
  it("matches reconfigureSession's refusal inside a convCommand-wrapped dispatch error, and nothing else", () => {
    expect(isSessionStartedRefusal(new Error(
      "[CONVEX M(dispatch:dispatch)] [Request ID: 926b1a8176375ed2] Server Error\n" +
      `Uncaught Error: convCommand reconfigureSession conv=c user=u: Uncaught Error: ${SESSION_STARTED_REFUSAL}`,
    ))).toBe(true);
    expect(isSessionStartedRefusal(SESSION_STARTED_REFUSAL)).toBe(true);
    expect(isSessionStartedRefusal(new Error("convCommand reconfigureSession conv=c user=u: Uncaught Error: Not found"))).toBe(false);
    expect(isSessionStartedRefusal(null)).toBe(false);
    expect(isSessionStartedRefusal(undefined)).toBe(false);
  });
});
