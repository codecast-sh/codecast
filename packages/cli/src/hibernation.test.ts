// The hibernation policy decides which live sessions the daemon kills the pane
// of, so every rule that keeps a session alive is worth a test of its own: a
// rule that silently stops blocking costs a working agent its turn.

import { describe, expect, test } from "bun:test";
import { MID_TURN_AGENT_STATUSES, type AgentStatus } from "@codecast/shared/contracts";
import {
  DEFAULT_HIBERNATE_IDLE_MS,
  DEFAULT_MAX_LIVE_SESSIONS,
  DEFAULT_SDK_IDLE_PARK_MS,
  HIBERNATE_MAX_PER_PASS,
  HIBERNATE_RESUME_GRACE_MS,
  HIBERNATE_SUBAGENT_QUIET_MS,
  MACHINE_STRAIN_FRESH_MS,
  STRAIN_HIBERNATE_IDLE_MS,
  agentForeignDescendants,
  hibernationBlockReason,
  hibernationPolicyFor,
  machineStrainReason,
  requestedParkIdleMs,
  parkTargetsBeyondAgent,
  sdkHibernationPolicy,
  selectHibernationCandidates,
  type HibernationCandidate,
} from "./hibernation.js";
import { reapTargets, type ProcRow } from "./processTable.js";

const candidate = (over: Partial<HibernationCandidate> = {}): HibernationCandidate => ({
  sessionId: over.sessionId ?? "s1",
  tmux: over.tmux ?? `cc-resume-${over.sessionId ?? "s1"}`,
  conversationId: "conv1",
  status: "idle",
  awakeIdleMs: 0,
  statusDwellMs: 0,
  attachedClients: 0,
  sharedPane: false,
  subagentActiveAgoMs: Infinity,
  resumedAgoMs: Infinity,
  messagesInFlight: false,
  ...over,
});

const fleet = (n: number, over: (i: number) => Partial<HibernationCandidate> = () => ({})): HibernationCandidate[] =>
  Array.from({ length: n }, (_, i) => candidate({ sessionId: `s${String(i).padStart(3, "0")}`, ...over(i) }));

const policy = (over: Partial<{ maxLive: number; idleMs: number; maxPerPass: number }> = {}) => ({
  maxLive: 0,
  idleMs: 0,
  maxPerPass: HIBERNATE_MAX_PER_PASS,
  ...over,
});

describe("hibernationBlockReason", () => {
  test("nothing to object to reads null", () => {
    expect(hibernationBlockReason(candidate())).toBeNull();
  });

  for (const status of ["working", "thinking", "compacting", "permission_blocked"] as const) {
    test(`${status} blocks: parking it would kill the turn, not park it`, () => {
      expect(hibernationBlockReason(candidate({ status }))).toBe("status-working");
    });
  }

  test("every mid-turn status blocks, so a new one is covered the day it lands", () => {
    for (const status of MID_TURN_AGENT_STATUSES) {
      expect(hibernationBlockReason(candidate({ status: status as AgentStatus }))).toBe("status-working");
    }
  });

  test("waiting blocks: the pane's tree holds the background work it waits on", () => {
    expect(hibernationBlockReason(candidate({ status: "waiting" }))).toBe("open-background-work");
  });

  for (const status of ["resuming", "starting"] as const) {
    test(`${status} blocks: the session is still coming up`, () => {
      expect(hibernationBlockReason(candidate({ status }))).toBe("status-resuming");
    });
  }

  test("an attached tmux client blocks: a human has the pane open", () => {
    expect(hibernationBlockReason(candidate({ attachedClients: 1 }))).toBe("attached");
  });

  test("a shared pane blocks: a parent runs its subagent in that pane", () => {
    expect(hibernationBlockReason(candidate({ sharedPane: true }))).toBe("shared-pane");
  });

  test("a parent whose subagent wrote inside the quiet window blocks", () => {
    // The child has no pane of its own: it is a process inside this pane's
    // tree, so the teardown would kill it mid-turn.
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: 9 * 60_000 }))).toBe("live-subagents");
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: HIBERNATE_SUBAGENT_QUIET_MS - 1 })))
      .toBe("live-subagents");
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: 0 }))).toBe("live-subagents");
  });

  test("a subagent quiet past the window no longer protects its parent", () => {
    // The regression (2026-11-24): any subagent the daemon ever saw write kept
    // its parent awake forever, and 14 of 48 live sessions could never park.
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: 11 * 60_000 }))).toBeNull();
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: HIBERNATE_SUBAGENT_QUIET_MS }))).toBeNull();
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: Infinity }))).toBeNull();
  });

  test("lost subagent coverage blocks: the teardown kills the whole tree", () => {
    expect(hibernationBlockReason(candidate({ subagentActiveAgoMs: NaN }))).toBe("live-subagents");
  });

  test("a resume inside the grace window blocks", () => {
    expect(hibernationBlockReason(candidate({ resumedAgoMs: HIBERNATE_RESUME_GRACE_MS - 1 }))).toBe("recently-resumed");
    expect(hibernationBlockReason(candidate({ resumedAgoMs: HIBERNATE_RESUME_GRACE_MS }))).toBeNull();
  });

  test("messages on their way block: parking would buy a resume next tick", () => {
    expect(hibernationBlockReason(candidate({ messagesInFlight: true }))).toBe("in-flight-messages");
  });

  test("a quiet session does not block — that is exactly what to park", () => {
    // "waiting" is deliberately absent: it is a settle verdict, but the one
    // that names live background work inside the pane.
    for (const status of ["idle", "dormant", "done"] as const) {
      expect(hibernationBlockReason(candidate({ status }))).toBeNull();
    }
  });
});

describe("selectHibernationCandidates: the shipping defaults do nothing", () => {
  test("no cap and no idle bar picks nothing, however large the fleet", () => {
    const { picked } = selectHibernationCandidates(
      fleet(200, () => ({ awakeIdleMs: 99 * 3600_000 })),
      policy({ maxLive: DEFAULT_MAX_LIVE_SESSIONS, idleMs: DEFAULT_HIBERNATE_IDLE_MS }),
    );
    expect(picked).toEqual([]);
  });
});

describe("selectHibernationCandidates: cap math", () => {
  test("a fleet at or under the cap with nobody past the bar picks nothing", () => {
    const { picked } = selectHibernationCandidates(fleet(10), policy({ maxLive: 10, idleMs: 3600_000 }));
    expect(picked).toEqual([]);
  });

  test("the overage is exactly how many get parked, even when all are fresh", () => {
    const { picked } = selectHibernationCandidates(fleet(13), policy({ maxLive: 10 }));
    expect(picked.length).toBe(3);
  });

  test("maxLive 0 means no cap, so only the idle bar fires", () => {
    const under = fleet(3, (i) => ({ awakeIdleMs: i === 0 ? 3 * 3600_000 : 1000 }));
    const { picked } = selectHibernationCandidates(under, policy({ maxLive: 0, idleMs: 2 * 3600_000 }));
    expect(picked.map((c) => c.sessionId)).toEqual(["s000"]);
  });

  test("the bar and the overage together never exceed maxPerPass", () => {
    const all = fleet(40, () => ({ awakeIdleMs: 9 * 3600_000 }));
    const { picked, skips } = selectHibernationCandidates(all, policy({ maxLive: 10, idleMs: 3600_000 }));
    expect(picked.length).toBe(HIBERNATE_MAX_PER_PASS);
    expect(skips.filter((s) => s === "pass-cap").length).toBe(all.length - HIBERNATE_MAX_PER_PASS);
  });

  test("a blocked session counts toward the fleet size but can never fill the overage", () => {
    // Twelve live sessions against a cap of ten, but every one of them is
    // working: the machine is over its cap and the pass still parks nobody.
    const all = fleet(12, () => ({ status: "working" as const }));
    const { picked, skips } = selectHibernationCandidates(all, policy({ maxLive: 10 }));
    expect(picked).toEqual([]);
    expect(skips.filter((s) => s === "status-working").length).toBe(12);
  });

  test("blocked sessions still make the fleet over its cap, so the eligible ones go", () => {
    const all = [
      ...fleet(8, () => ({ status: "working" as const })),
      candidate({ sessionId: "z1", awakeIdleMs: 5000 }),
      candidate({ sessionId: "z2", awakeIdleMs: 9000 }),
    ];
    const { picked } = selectHibernationCandidates(all, policy({ maxLive: 8 }));
    expect(picked.map((c) => c.sessionId)).toEqual(["z2", "z1"]);
  });
});

describe("selectHibernationCandidates: a refused head does not starve the pass", () => {
  // The regression (2026-09-21): the five longest idle sessions were refused by
  // the daemon's durable gates, the order is deterministic, and ten passes in a
  // row offered the same five while 24 to 36 parkable sessions waited.
  const bar = 8 * 3600_000;
  const fleetPastBar = Array.from({ length: 12 }, (_, i) =>
    candidate({ sessionId: `s${String(i).padStart(2, "0")}`, tmux: `t${i}`, awakeIdleMs: bar + (12 - i) * 60_000 }));

  test("the first pass picks the longest idle, and the next pass moves past the ones it refused", () => {
    const first = selectHibernationCandidates(fleetPastBar, policy({ idleMs: bar }));
    expect(first.picked.map((c) => c.sessionId)).toEqual(["s00", "s01", "s02", "s03", "s04"]);
    const refused = new Map(first.picked.map((c) => [c.sessionId, "open-background-work"]));
    const second = selectHibernationCandidates(fleetPastBar, policy({ idleMs: bar }), refused);
    expect(second.picked.map((c) => c.sessionId)).toEqual(["s05", "s06", "s07", "s08", "s09"]);
    expect(second.skips.filter((r) => r === "refused-recently(open-background-work)")).toHaveLength(5);
  });

  test("each backing-off session's skip names the reason it was refused", () => {
    const refused = new Map([["s00", "pending-question"], ["s01", "pinned"]]);
    const { skips } = selectHibernationCandidates(fleetPastBar, policy({ idleMs: bar }), refused);
    expect(skips).toContain("refused-recently(pending-question)");
    expect(skips).toContain("refused-recently(pinned)");
  });

  test("a refused session still counts toward the fleet size for the cap", () => {
    const refused = new Map([["s00", "pinned"]]);
    const { picked } = selectHibernationCandidates(fleetPastBar, policy({ maxLive: 10 }), refused);
    expect(picked.map((c) => c.sessionId)).toEqual(["s01", "s02"]);
  });
});

describe("selectHibernationCandidates: ordering", () => {
  test("longest awake idle first", () => {
    const all = [
      candidate({ sessionId: "a", awakeIdleMs: 1000 }),
      candidate({ sessionId: "b", awakeIdleMs: 9000 }),
      candidate({ sessionId: "c", awakeIdleMs: 5000 }),
    ];
    const { picked } = selectHibernationCandidates(all, policy({ maxLive: 1 }));
    expect(picked.map((c) => c.sessionId)).toEqual(["b", "c"]);
  });

  test("equal idle falls to the longer status dwell", () => {
    const all = [
      candidate({ sessionId: "a", awakeIdleMs: 1000, statusDwellMs: 10 }),
      candidate({ sessionId: "b", awakeIdleMs: 1000, statusDwellMs: 900 }),
    ];
    const { picked } = selectHibernationCandidates(all, policy({ maxLive: 1 }));
    expect(picked.map((c) => c.sessionId)).toEqual(["b"]);
  });

  test("both equal falls to the session id, so a shuffled fleet picks the same sessions", () => {
    const all = fleet(9);
    const shuffled = [...all].reverse();
    const one = selectHibernationCandidates(all, policy({ maxLive: 6 }));
    const two = selectHibernationCandidates(shuffled, policy({ maxLive: 6 }));
    expect(one.picked.map((c) => c.sessionId)).toEqual(two.picked.map((c) => c.sessionId));
    expect(one.picked.map((c) => c.sessionId)).toEqual(["s000", "s001", "s002"]);
  });
});

describe("selectHibernationCandidates: the idle bar", () => {
  test("past the bar parks whatever the fleet size", () => {
    const all = [
      candidate({ sessionId: "old", awakeIdleMs: 3 * 3600_000 }),
      candidate({ sessionId: "new", awakeIdleMs: 60_000 }),
    ];
    const { picked } = selectHibernationCandidates(all, policy({ maxLive: 100, idleMs: 2 * 3600_000 }));
    expect(picked.map((c) => c.sessionId)).toEqual(["old"]);
  });

  test("exactly at the bar parks; one millisecond short does not", () => {
    const bar = 2 * 3600_000;
    const at = selectHibernationCandidates([candidate({ awakeIdleMs: bar })], policy({ idleMs: bar }));
    const under = selectHibernationCandidates([candidate({ awakeIdleMs: bar - 1 })], policy({ idleMs: bar }));
    expect(at.picked.length).toBe(1);
    expect(under.picked).toEqual([]);
  });

  test("a blocked session past the bar is still blocked", () => {
    const all = [candidate({ awakeIdleMs: 99 * 3600_000, attachedClients: 2 })];
    const { picked, skips } = selectHibernationCandidates(all, policy({ maxLive: 1, idleMs: 1000 }));
    expect(picked).toEqual([]);
    expect(skips).toEqual(["attached"]);
  });
});

describe("agentForeignDescendants", () => {
  // The shapes `ps -o pid,ppid,pgid` showed under a live Claude Code agent on
  // 2026-11-01: the agent leads its own group, its MCP servers stay in it, and
  // each Bash tool shell is detached into a group of its own.
  const AGENT = 98132;
  const row = (pid: number, ppid: number, pgid: number | undefined, command: string): ProcRow => ({ pid, ppid, pgid, command });
  const agent = row(AGENT, 97474, AGENT, "claude --session-id s1");
  const shell = row(97474, 97347, 97474, "-bash");
  const gmail = row(98248, AGENT, AGENT, "npm exec @gongrzhe/server-gmail-autoauth-mcp");
  const gmailNode = row(99411, 98248, AGENT, "node /Users/x/.npm/_npx/9524/node_modules/.bin/gmail-mcp");
  const imessage = row(98250, AGENT, AGENT, "node /Users/x/code/imessage-mcp-server/build/index.js");
  const bash = row(1154, AGENT, 1154, "/usr/local/bin/bash -c source snapshot.sh && eval 'sleep 120'");
  const sleep = row(1160, 1154, 1154, "sleep 120");

  test("MCP children only: nothing foreign, the agent may park", () => {
    expect(agentForeignDescendants([shell, agent, imessage], AGENT)).toEqual([]);
  });

  test("a nested MCP server (npm exec, then node) is the agent's own", () => {
    expect(agentForeignDescendants([shell, agent, gmail, gmailNode], AGENT)).toEqual([]);
  });

  test("MCP children plus a Bash tool shell: the shell and its work are foreign", () => {
    expect(agentForeignDescendants([shell, agent, gmail, gmailNode, imessage, bash, sleep], AGENT)).toEqual([bash, sleep]);
  });

  test("a dev server under a Bash shell is foreign even when it outlives the shell's command", () => {
    const server = row(1170, 1154, 1154, "node vite --port 3200");
    expect(agentForeignDescendants([agent, bash, server], AGENT)).toEqual([bash, server]);
  });

  test("a table read without process groups fails closed", () => {
    expect(agentForeignDescendants([row(AGENT, 1, undefined, "claude"), row(98248, AGENT, undefined, "npm exec x")], AGENT)).toHaveLength(1);
    expect(agentForeignDescendants([agent, row(98248, AGENT, undefined, "npm exec x")], AGENT)).toHaveLength(1);
  });

  test("an absent agent yields nothing to judge", () => {
    expect(agentForeignDescendants([shell, gmail], AGENT)).toEqual([]);
  });

  describe("Claude Code's git fsmonitor daemon", () => {
    // The shape `ps -o pid,ppid,pgid,command` showed under live agents on
    // 2026-12-15 (173 of 214 on one Mac): a stdin-watcher shell leading its
    // own group, the daemon, and the shell's forked stopper subshell.
    const gitArgv = "/opt/homebrew/bin/git -c protocol.ext.allow=never -c core.alternateRefsCommand=f() { git --git-dir=\"$1\" for-each-ref --format='%(objectname)'; }; f -c submodule.recurse=false -c gc.auto=0 -c maintenance.auto=false --literal-pathspecs -c core.hooksPath=/dev/null -c core.fsmonitor= -c core.askPass= -c core.quotePath=false -c core.safecrlf=false fsmonitor--daemon run";
    const wrapperCmd = `/bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh ${gitArgv}`;
    const wrapper = row(22865, AGENT, 22865, wrapperCmd);
    const daemon = row(22868, 22865, 22865, gitArgv);
    const stopper = row(22869, 22865, 22865, wrapperCmd);

    test("is the agent's own: an agent with only it may park", () => {
      expect(agentForeignDescendants([shell, agent, imessage, wrapper, daemon, stopper], AGENT)).toEqual([]);
    });

    test("does not hide real work beside it: a background bun test still blocks", () => {
      const bunBash = row(1200, AGENT, 1200, "/bin/zsh -c source snapshot.sh && eval 'bun test ./src/ &'");
      const bunTest = row(1201, 1200, 1200, "bun test ./src/");
      expect(agentForeignDescendants([agent, wrapper, daemon, stopper, bunBash, bunTest], AGENT)).toEqual([bunBash, bunTest]);
    });

    test("anything else inside its group keeps the whole group foreign", () => {
      const extra = row(22870, 22865, 22865, "node server.js");
      expect(agentForeignDescendants([agent, wrapper, daemon, stopper, extra], AGENT)).toEqual([wrapper, daemon, stopper, extra]);
      const underDaemon = row(22871, 22868, 22865, "sleep 999");
      expect(agentForeignDescendants([agent, wrapper, daemon, underDaemon], AGENT)).toHaveLength(3);
    });

    test("is recognized by shape, not by being git", () => {
      // The same wrapper started by a Bash tool shell is not the agent's child.
      const viaBash = row(22865, 1154, 22865, wrapperCmd);
      expect(agentForeignDescendants([agent, bash, viaBash, { ...daemon }], AGENT)).toHaveLength(3);
      // A git daemon of another kind, or a bare fsmonitor without the wrapper.
      const otherCmd = wrapperCmd.replace("fsmonitor--daemon run", "gc --auto");
      expect(agentForeignDescendants([agent, row(22865, AGENT, 22865, otherCmd), row(22868, 22865, 22865, gitArgv.replace("fsmonitor--daemon run", "gc --auto"))], AGENT)).toHaveLength(2);
      expect(agentForeignDescendants([agent, row(22868, AGENT, 22868, gitArgv)], AGENT)).toHaveLength(1);
    });
  });
});

describe("what the park kills", () => {
  // The kill set comes from the real reapTargets, rooted at the pane shell the
  // way tmuxSessionReapPlan roots it, so these tests judge exactly what a park
  // would signal.
  const PANE = 97474;
  const AGENT = 98132;
  const T = "Sun Nov  1 21:00:00 2026";
  const row = (pid: number, ppid: number, pgid: number, command: string): ProcRow => ({ pid, ppid, pgid, uid: 501, startedAt: T, command });
  const shell = row(PANE, 97347, PANE, "-bash");
  const agent = row(AGENT, PANE, AGENT, "claude --session-id s1");
  const npmExec = row(98248, AGENT, AGENT, "npm exec ios-simulator-mcp");
  const mcpNode = row(99411, 98248, AGENT, "node ios-simulator-mcp");
  const caffeinate = row(98253, AGENT, AGENT, "caffeinate -i -t 300");
  const kill = (procs: ProcRow[], descendsFrom?: (p: ProcRow) => boolean) =>
    reapTargets(procs, [PANE], { selfPid: 4_000_000, uid: 501, descendsFrom: descendsFrom && (p => descendsFrom(p)) }).targets;
  const scope = { panePid: PANE, agentPid: AGENT };

  test("the agent with nested MCP servers and caffeinate: the kill reaches nothing beyond it", () => {
    const procs = [shell, agent, npmExec, mcpNode, caffeinate];
    expect(kill(procs)).toHaveLength(5);
    expect(parkTargetsBeyondAgent(kill(procs), procs, scope)).toEqual([]);
  });

  test("a dev server reparented to pid 1 inside the agent's group is in the kill set, so it refuses", () => {
    const devServer = row(1170, 1, AGENT, "node next-server");
    const procs = [shell, agent, npmExec, mcpNode, devServer];
    expect(kill(procs)).toContainEqual(devServer);
    expect(parkTargetsBeyondAgent(kill(procs), procs, scope)).toEqual([devServer]);
  });

  test("a dev server whose tool shell exited, found by lineage, refuses", () => {
    const devServer = row(1170, 1, 1154, "node vite --port 3200");
    const procs = [shell, agent, npmExec, mcpNode, devServer];
    expect(kill(procs, p => p.pid === devServer.pid)).toContainEqual(devServer);
    expect(parkTargetsBeyondAgent(kill(procs, p => p.pid === devServer.pid), procs, scope)).toEqual([devServer]);
  });

  test("a Bash tool shell under the agent refuses here too", () => {
    const bash = row(1154, AGENT, 1154, "bash -c sleep 120");
    const procs = [shell, agent, npmExec, bash];
    expect(parkTargetsBeyondAgent(kill(procs), procs, scope)).toEqual([bash]);
  });

  test("a target the table cannot match to the same process is beyond", () => {
    const procs = [shell, agent, npmExec];
    expect(parkTargetsBeyondAgent([{ ...npmExec, startedAt: "Sun Nov  1 22:00:00 2026" }], procs, scope)).toHaveLength(1);
    expect(parkTargetsBeyondAgent([{ ...npmExec, startedAt: undefined }], procs, scope)).toHaveLength(1);
  });

  test("a second process beside the agent in the pane refuses", () => {
    const vim = row(5000, PANE, 5000, "vim");
    const procs = [shell, agent, npmExec, mcpNode, vim, row(5001, 5000, 5000, "x")];
    expect(parkTargetsBeyondAgent(kill(procs), procs, scope).map(p => p.pid).sort()).toEqual([5000, 5001]);
  });

  describe("a session on a tmux server of its own", () => {
    // The plan roots at the server as well as at every pane on it, sparing the
    // server itself (tmuxSessionReapPlan), so the server's whole tree is killed.
    const SERVER = 97300;
    const server = row(SERVER, 1, SERVER, "tmux -L cc-x new-session");
    const paneShell = { ...shell, ppid: SERVER };
    const ownKill = (procs: ProcRow[]) => reapTargets(procs, [SERVER, PANE], { spare: [SERVER], selfPid: 4_000_000, uid: 501 }).targets;
    const ownScope = { ...scope, server: { pid: SERVER, panes: [PANE] } };
    // What tmux-plugins run: `run-shell -b` forks a child of the server in the
    // server's own group, under no pane (measured with `ps -o pid,ppid,pgid`).
    const plugin = row(5100, SERVER, SERVER, "/bin/sh -c ~/.tmux/plugins/aw-watcher-tmux/scripts/monitor-session-activity.sh");
    const pluginSleep = row(5101, 5100, SERVER, "sleep 10");

    test("a plugin helper in the server's group parks with the server", () => {
      const procs = [server, paneShell, agent, npmExec, mcpNode, plugin, pluginSleep];
      expect(ownKill(procs)).toEqual(expect.arrayContaining([plugin, pluginSleep]));
      expect(parkTargetsBeyondAgent(ownKill(procs), procs, ownScope)).toEqual([]);
    });

    test("without the server in scope the same helper refuses", () => {
      const procs = [server, paneShell, agent, plugin];
      expect(parkTargetsBeyondAgent(ownKill(procs), procs, scope)).toEqual([plugin]);
    });

    test("another pane on the server, and anything under it, still refuses", () => {
      const side = row(6000, SERVER, 6000, "-bash");
      const devServer = row(6001, 6000, 6000, "node vite");
      const procs = [server, paneShell, agent, plugin, side, devServer];
      const targets = reapTargets(procs, [SERVER, PANE, 6000], { spare: [SERVER], selfPid: 4_000_000, uid: 501 }).targets;
      expect(parkTargetsBeyondAgent(targets, procs, { ...scope, server: { pid: SERVER, panes: [PANE, 6000] } }).map(p => p.pid).sort()).toEqual([6000, 6001]);
    });

    test("a process in the server's group under a pane is not a helper", () => {
      const odd = row(6100, AGENT, SERVER, "node something");
      const procs = [server, paneShell, agent, odd];
      expect(parkTargetsBeyondAgent(ownKill(procs), procs, ownScope)).toEqual([odd]);
    });
  });
});


// ct-107595: strain turns a bar on by itself, on the transcript clock.
describe("strain parking policy", () => {
  const NOW = 1_000_000_000_000;
  test("elevated or critical memory pressure is strain", () => {
    expect(machineStrainReason({ pressure: "elevated", onBattery: false, at: NOW }, NOW)).toBe("memory-pressure");
    expect(machineStrainReason({ pressure: "critical", onBattery: null, at: NOW }, NOW)).toBe("memory-pressure");
  });
  test("running on battery is strain", () => {
    expect(machineStrainReason({ pressure: "normal", onBattery: true, at: NOW }, NOW)).toBe("battery");
  });
  test("normal pressure on mains, or a machine that cannot say, is not", () => {
    expect(machineStrainReason({ pressure: "normal", onBattery: false, at: NOW }, NOW)).toBeNull();
    expect(machineStrainReason({ pressure: "unknown", onBattery: null, at: NOW }, NOW)).toBeNull();
    expect(machineStrainReason(null, NOW)).toBeNull();
  });
  test("a stale reading is not strain", () => {
    expect(machineStrainReason({ pressure: "critical", onBattery: true, at: NOW - MACHINE_STRAIN_FRESH_MS }, NOW)).toBeNull();
  });
  test("strain turns the bar on with no knob set, and nothing else", () => {
    expect(hibernationPolicyFor({}, { pressure: "normal", onBattery: true, at: NOW }, NOW)).toEqual({
      maxLive: DEFAULT_MAX_LIVE_SESSIONS, idleMs: DEFAULT_HIBERNATE_IDLE_MS, maxPerPass: HIBERNATE_MAX_PER_PASS, dryRun: false,
      strainIdleMs: STRAIN_HIBERNATE_IDLE_MS, strainReason: "battery", sdkIdleMs: DEFAULT_SDK_IDLE_PARK_MS,
    });
    expect(hibernationPolicyFor({}, null, NOW).strainIdleMs).toBeUndefined();
    expect(hibernationPolicyFor({ hibernate_strain_idle_ms: 0 }, { pressure: "critical", onBattery: true, at: NOW }, NOW).strainIdleMs).toBeUndefined();
  });
  test("a person's press parks at the strain bar, its default when the bar is off", () => {
    expect(requestedParkIdleMs({})).toBe(STRAIN_HIBERNATE_IDLE_MS);
    expect(requestedParkIdleMs({ hibernate_strain_idle_ms: 0 })).toBe(STRAIN_HIBERNATE_IDLE_MS);
    expect(requestedParkIdleMs({ hibernate_strain_idle_ms: 2 * 3600_000 })).toBe(2 * 3600_000);
  });
  test("the transcript clock clears the bar where the awake clock, held by CPU, never does", () => {
    const strained = { ...policy(), strainIdleMs: STRAIN_HIBERNATE_IDLE_MS };
    const spinning = candidate({ sessionId: "spin", awakeIdleMs: 0, transcriptIdleMs: 4 * 86_400_000 });
    const fresh = candidate({ sessionId: "fresh", awakeIdleMs: 0, transcriptIdleMs: 3600_000 });
    const unknown = candidate({ sessionId: "unknown", awakeIdleMs: 0 });
    expect(selectHibernationCandidates([fresh, spinning, unknown], strained).picked.map((c) => c.sessionId)).toEqual(["spin"]);
    expect(selectHibernationCandidates([fresh, spinning, unknown], policy()).picked).toEqual([]);
  });
  test("under strain, the longest silent goes first", () => {
    const strained = { ...policy(), strainIdleMs: STRAIN_HIBERNATE_IDLE_MS, maxPerPass: 1 };
    const fleet3 = [5, 9, 7].map((d, i) => candidate({ sessionId: `s${i}`, transcriptIdleMs: d * 86_400_000 }));
    expect(selectHibernationCandidates(fleet3, strained).picked.map((c) => c.sessionId)).toEqual(["s1"]);
  });
});

// ct-114263: an SDK host was never parked by anything, so each finished session
// kept its claude, MCP servers and host resident (128 on one Mac, 22 GB).
describe("SDK-hosted sessions park on their own bar", () => {
  const NOW = 1_000_000_000_000;
  test("the shipping defaults park an SDK session a quarter hour silent, and no pane", () => {
    const shipped = hibernationPolicyFor({}, null, NOW);
    expect(shipped.sdkIdleMs).toBe(DEFAULT_SDK_IDLE_PARK_MS);
    expect(DEFAULT_SDK_IDLE_PARK_MS).toBe(15 * 60_000);
    const sdk = sdkHibernationPolicy(shipped)!;
    expect(sdk).toMatchObject({ strainIdleMs: DEFAULT_SDK_IDLE_PARK_MS, strainReason: "sdk-idle", maxLive: 0, idleMs: 0 });
    const done = candidate({ sessionId: "done", transcriptIdleMs: DEFAULT_SDK_IDLE_PARK_MS });
    const recent = candidate({ sessionId: "recent", transcriptIdleMs: DEFAULT_SDK_IDLE_PARK_MS - 1 });
    const unread = candidate({ sessionId: "unread" });
    expect(selectHibernationCandidates([recent, done, unread], sdk).picked.map((c) => c.sessionId)).toEqual(["done"]);
    // The pane pass runs the same policy unchanged, so the SDK bar parks no pane.
    expect(selectHibernationCandidates([recent, done, unread], shipped).picked).toEqual([]);
  });
  test("a backlog of 340 silent hosts gets a bounded batch without raising the pane limit", () => {
    const policy = hibernationPolicyFor({}, null, NOW);
    const hosts = Array.from({ length: 340 }, (_, i) => candidate({
      sessionId: String(i), transcriptIdleMs: DEFAULT_SDK_IDLE_PARK_MS,
    }));
    const { picked, skips } = selectHibernationCandidates(hosts, sdkHibernationPolicy(policy)!);
    expect(picked).toHaveLength(32);
    expect(skips).toHaveLength(308);
    expect(policy.maxPerPass).toBe(5);
  });
  test("every gate still holds: an SDK session mid-turn, waiting or just resumed is never picked", () => {
    const sdk = sdkHibernationPolicy(hibernationPolicyFor({}, null, NOW))!;
    const silent = { transcriptIdleMs: 86_400_000 };
    const held = [
      candidate({ sessionId: "working", status: "working", ...silent }),
      candidate({ sessionId: "asking", status: "permission_blocked", ...silent }),
      candidate({ sessionId: "waiting", status: "waiting", ...silent }),
      candidate({ sessionId: "resumed", resumedAgoMs: HIBERNATE_RESUME_GRACE_MS - 1, ...silent }),
      candidate({ sessionId: "inflight", messagesInFlight: true, ...silent }),
      candidate({ sessionId: "subagent", subagentActiveAgoMs: 1_000, ...silent }),
    ];
    expect(selectHibernationCandidates(held, sdk).picked).toEqual([]);
  });
  test("0 turns the SDK bar off; strain or the knobs still park SDK sessions", () => {
    expect(sdkHibernationPolicy(hibernationPolicyFor({ hibernate_sdk_idle_ms: 0 }, null, NOW))).toBeNull();
    const strained = hibernationPolicyFor({ hibernate_sdk_idle_ms: 0 }, { pressure: "critical", onBattery: false, at: NOW }, NOW);
    expect(sdkHibernationPolicy(strained)).toMatchObject({ strainIdleMs: STRAIN_HIBERNATE_IDLE_MS, strainReason: "memory-pressure" });
    expect(sdkHibernationPolicy(hibernationPolicyFor({ hibernate_sdk_idle_ms: 0, hibernate_idle_ms: 3600_000 }, null, NOW))).toMatchObject({ idleMs: 3600_000, strainIdleMs: 0 });
  });
  test("the shorter of the SDK bar and the strain bar rules", () => {
    const strain = { pressure: "elevated" as const, onBattery: false, at: NOW };
    expect(sdkHibernationPolicy(hibernationPolicyFor({}, strain, NOW))).toMatchObject({ strainIdleMs: DEFAULT_SDK_IDLE_PARK_MS, strainReason: "sdk-idle" });
    expect(sdkHibernationPolicy(hibernationPolicyFor({ hibernate_sdk_idle_ms: 5 * 3600_000 }, strain, NOW))).toMatchObject({ strainIdleMs: STRAIN_HIBERNATE_IDLE_MS, strainReason: "memory-pressure" });
  });
});
