import { describe, expect, test } from "bun:test";
import { agentAncestor, descendantRows, findOtherDaemonPids, findStaleTmuxServers, isAgentCommand, isDaemonCommand, liveTmuxServerPid, parseProcessTable, processGroupTree, snapshotProcessTableAsync, staleTmuxServerKillPlan, tmuxServerRows, type ProcRow } from "./processTable.js";
import { hasTmux } from "./tmux.js";

const table = parseProcessTable(`
    1     0 /sbin/launchd
 45451     1 tmux new-session -d -x 220 -y 50 -s cc-resume-a -c /Users/x/src/codecast
 90449     1 tmux new-session -d -x 220 -y 50 -s cc-resume-b -c /Users/x/src/codecast
 70000     1 tmux -L other new-session -d -s sidecar
 80000   700 tmux attach -t main
   700   600 -bash
 91000 45451 -bash
 91001 91000 claude --resume abc --model opus
 92000 90449 -bash
 92001 92000 /Users/x/.local/share/claude/versions/2.1.237 --agent-id reader@session-1
 92002 90449 -bash
 92003 92002 node /Users/x/.bin/tsc --noEmit
 92004 92002 /opt/homebrew/bin/codex resume 123
`);

describe("processTable", () => {
  test("parseProcessTable folds a multi-line command back onto its row", () => {
    const procs = parseProcessTable("  10  1 /sbin/launchd\n 41719 53695 /bin/bash -c eval 'cd /a\nnpm run dev' < /dev/null\n 42 10 tail -f x\n");
    expect(procs.map((p) => p.pid)).toEqual([10, 41719, 42]);
    expect(procs[1].command).toBe("/bin/bash -c eval 'cd /a\nnpm run dev' < /dev/null");
  });

  test("descendantRows walks the whole subtree, root excluded", () => {
    expect(descendantRows(table, 90449).map((p) => p.pid).sort()).toEqual([92000, 92001, 92002, 92003, 92004].sort());
    expect(descendantRows(table, 92003)).toEqual([]);
  });

  test("processGroupTree: the group, every descendant, and every group a descendant left for", () => {
    // 100 is the group; 103 left it with setsid, 104 is 103's child; 105 sits in 100 under init; 200 is
    // unrelated; 50 is the caller, whose own group 50 holds 106, a child of 101 that joined it.
    const at = "Tue Aug 25 05:04:18 2026";
    const procs = parseProcessTable([
      "    50     1    50 501 ?? " + at + " runner", "   100    50   100 501 ?? " + at + " bash -c check",
      "   101   100   100 501 ?? " + at + " bash", "   102   101   100 501 ?? " + at + " sleep 600",
      "   103   101   103 501 ?? " + at + " perl", "   104   103   103 501 ?? " + at + " sleep 600",
      "   105     1   100 501 ?? " + at + " sleep 600", "   106   101    50 501 ?? " + at + " sleep 600",
      "   200     1   200 501 ?? " + at + " other",
    ].join("\n"));
    expect(processGroupTree(procs, 100, 50).map((p) => p.pid).sort()).toEqual([100, 101, 102, 103, 104, 105, 106]);
    expect(processGroupTree(procs, 50, 50)).toEqual([]);
  });

  test("tmuxServerRows: daemonized tmux on the default socket only", () => {
    // clients (ppid = a shell) and servers on another socket (-L/-S) are not candidates
    expect(tmuxServerRows(table).map((p) => p.pid)).toEqual([45451, 90449]);
  });

  test("tmuxServerRows: a socket flag counts alone, with its value attached, or grouped with other flags", () => {
    const listed = (command: string) => tmuxServerRows([{ pid: 7, ppid: 1, command } as ProcRow]).length === 1;
    for (const args of ["-L p", "-Lp", "-S /t/p", "-S/t/p", "-uL p", "-uLp", "-uS /t/p", "-2uvS/t/p", "-u -f /c -L p"]) expect([args, listed(`tmux ${args} new-session -d`)]).toEqual([args, false]);
    for (const args of ["", "-u ", "-2u ", "-f /etc/L ", "-f/etc/S "]) expect([args, listed(`tmux ${args}new-session -d -s LS`)]).toEqual([args, true]);
  });

  test("isAgentCommand: registry binaries and claude's versioned binaries, not interpreters", () => {
    expect(isAgentCommand("claude --resume abc")).toBe(true);
    expect(isAgentCommand("/Users/x/.local/share/claude/versions/2.1.237 --agent-id r")).toBe(true);
    expect(isAgentCommand("/opt/homebrew/bin/codex resume 123")).toBe(true);
    expect(isAgentCommand("node /Users/x/.bin/tsc --noEmit")).toBe(false);
    expect(isAgentCommand("-bash")).toBe(false);
  });

  test("findStaleTmuxServers: every default-socket server except the live one, with tree counts", () => {
    const stale = findStaleTmuxServers(table, 45451);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ pid: 90449, command: table.find((p) => p.pid === 90449)!.command, agents: 2 });
    expect(stale[0].tree.map((p) => p.pid).sort((a, b) => a - b)).toEqual([92000, 92001, 92002, 92003, 92004]);
    expect(findStaleTmuxServers(table, 90449).map((s) => s.pid)).toEqual([45451]);
  });

  test("findStaleTmuxServers: tmux unreachable reports every server", () => {
    expect(findStaleTmuxServers(table, null).map((s) => s.pid)).toEqual([45451, 90449]);
  });
});

// `ps -o pid=,ppid=,uid=,command=` since the daemon started killing stale
// servers unattended: on a shared agent box another account's server on the
// default socket is not this daemon's to touch.
const ownedTable = parseProcessTable(`
 45451     1   501 tmux new-session -d -s cc-resume-a
 90449     1   501 tmux new-session -d -s cc-resume-b
 91500     1   502 tmux new-session -d -s someone-elses
 91501 91500   502 claude --resume zzz
`);

describe("process owners", () => {
  test("parseProcessTable reads the owner column when ps carries it", () => {
    expect(ownedTable.map((p) => [p.pid, p.ppid, p.uid])).toEqual([
      [45451, 1, 501], [90449, 1, 501], [91500, 1, 502], [91501, 91500, 502],
    ]);
    expect(ownedTable[3].command).toBe("claude --resume zzz");
  });

  test("parseProcessTable still reads a table with no owner column", () => {
    expect(table.find((p) => p.pid === 45451)!.uid).toBeUndefined();
    expect(table.find((p) => p.pid === 91001)!.command).toBe("claude --resume abc --model opus");
  });

  test("tmuxServerRows: an owner filters the list; no owner reports every server", () => {
    expect(tmuxServerRows(ownedTable, 501).map((p) => p.pid)).toEqual([45451, 90449]);
    expect(tmuxServerRows(ownedTable, 502).map((p) => p.pid)).toEqual([91500]);
    expect(tmuxServerRows(ownedTable).map((p) => p.pid)).toEqual([45451, 90449, 91500]);
  });

  test("a row with no owner is never a kill candidate for an owned sweep", () => {
    // Fail closed: the unattended sweep kills process trees, so a table that
    // cannot say who owns a server must not produce one.
    expect(tmuxServerRows(table, 501)).toEqual([]);
  });
});

/** Every server in the table sat on the default socket. */
const everywhere = () => true;

describe("staleTmuxServerKillPlan", () => {
  test("only a server shown to have sat on the default socket is killed or handed the socket", () => {
    // 90449 runs under a TMUX_TMPDIR of its own: same command line, more agents
    // than the live server, and neither a leftover nor the fleet.
    const mixed = parseProcessTable(`
 45451     1   501 tmux new-session -d -s cc-resume-live
 70000     1   501 tmux new-session -d -s cc-resume-leftover
 90449     1   501 tmux new-session -d -s test-backend
 90450 90449   501 claude --resume a
`);
    const plan = staleTmuxServerKillPlan(mixed, 45451, 501, (pid) => pid !== 90449);
    expect(plan.kill.map((s) => s.pid)).toEqual([70000]);
    expect([...plan.restore, ...plan.selfHosted]).toEqual([]);
    expect(staleTmuxServerKillPlan(mixed, 45451, 501, () => false)).toEqual({ kill: [], restore: [], selfHosted: [], refused: null });
  });

  test("no live pid kills nothing, whatever the table holds", () => {
    const plan = staleTmuxServerKillPlan(ownedTable, null, 501, everywhere);
    expect(plan.kill).toEqual([]);
    expect(plan.refused).toBe("tmux-unreachable");
  });

  test("with a live pid it kills the other servers this user owns", () => {
    const plan = staleTmuxServerKillPlan(ownedTable, 45451, 501, everywhere);
    expect(plan.refused).toBeNull();
    expect(plan.kill.map((s) => s.pid)).toEqual([90449]);
  });

  // A non-atomic `ps` can show one pid twice after a rollover. The tree walk
  // then has no root it can trust, so "holds nothing" is indistinguishable from
  // "holds this daemon" and the sweep must spare the server.
  test("a server the table reports twice is spared, not killed", () => {
    const doubled = [...ownedTable, { ...ownedTable[1], command: "tmux new-session -d -s recycled" }];
    const plan = staleTmuxServerKillPlan(doubled, 45451, 501, everywhere);
    expect(plan.kill).toEqual([]);
    expect(plan.selfHosted.map((s) => s.pid)).toEqual([90449, 90449]);
  });

  // 2026-10-06: a `tmux new-session` against an overloaded server replaced the
  // socket, and the sweep killed the unreachable side with 87 working agents.
  test("a stale server holding more agents than the live one is restored, never killed", () => {
    const fleet = parseProcessTable(`
 45451     1   501 tmux new-session -d -s cc-resume-newcomer
 45452 45451   501 claude --resume one
 90449     1   501 tmux new-session -d -s cc-resume-fleet
 90450 90449   501 claude --resume a
 90451 90449   501 claude --resume b
 70000     1   501 tmux new-session -d -s cc-resume-leftover
`);
    const plan = staleTmuxServerKillPlan(fleet, 45451, 501, everywhere);
    expect(plan.restore.map((s) => s.pid)).toEqual([90449]);
    expect(plan.kill).toEqual([]);
    // Once the fleet holds the socket again, the newcomer and the leftover go.
    const after = staleTmuxServerKillPlan(fleet, 90449, 501, everywhere);
    expect(after.restore).toEqual([]);
    expect(after.kill.map((s) => s.pid)).toEqual([45451, 70000]);
  });

  test("a stale server with no more agents than the live one is still killed", () => {
    const even = parseProcessTable(`
 45451     1   501 tmux new-session -d -s cc-resume-live
 45452 45451   501 claude --resume one
 90449     1   501 tmux new-session -d -s cc-resume-old
 90450 90449   501 claude --resume a
`);
    const plan = staleTmuxServerKillPlan(even, 45451, 501, everywhere);
    expect(plan.restore).toEqual([]);
    expect(plan.kill.map((s) => s.pid)).toEqual([90449]);
  });

  test("another user's stale server is not in the plan", () => {
    // 91500 is a server on the default socket, is not the live one, and holds
    // an agent — everything the detector looks for except the owner.
    expect(staleTmuxServerKillPlan(ownedTable, 45451, 501, everywhere).kill.map((s) => s.pid)).not.toContain(91500);
    // Theirs alone under their own uid (it out-holds the live server, so it is restored).
    const theirs = staleTmuxServerKillPlan(ownedTable, 45451, 502, everywhere);
    expect([...theirs.kill, ...theirs.restore].map((s) => s.pid)).toEqual([91500]);
  });
});

// The split brain sweep kills whatever this matches, so the negatives matter
// as much as the positives. The daemon row is copied from a real ps run on the
// founder's laptop; the rest are the other two install shapes and the
// neighbours that carry the same tokens without being a daemon.
const daemonTable = parseProcessTable(`
 59965     1 /Users/dev/.bun/bin/bun /Users/dev/src/codecast/packages/cli/src/daemon.ts _daemon
 59966     1 node /Users/x/.codecast/dist/daemon.js
 59967     1 /Users/x/.local/bin/codecast -- _daemon
 59968     1 /Users/x/.local/bin/cast _daemon
 70001     1 /bin/sh /Users/x/.codecast/daemon-launcher.sh
 70002     1 /Users/x/.local/bin/codecast _watchdog
 70003     1 /Users/x/.local/bin/codecast _worker probe
 70004  1234 bun /Users/x/src/codecast/packages/cli/src/index.ts sessions
 70005  1234 grep _daemon src/daemon.ts
 70006  1234 bun test src/daemon.pid.test.ts
 70007     1 nginx: master process /opt/homebrew/bin/nginx -g daemon off;
 70008     1 /usr/sbin/distnoted daemon
 70009  1234 /Users/x/.local/bin/cast send jx7c6zk restart the _daemon now
 70010  1234 /Users/x/.local/bin/cast task create fix _daemon crash
 70011  1234 /Users/x/.local/bin/cast blame packages/cli/src/daemon.ts
`);

// Interpreter flags before the entry point are normal, so they must not hide
// a daemon from the sweep.
const flaggedDaemonTable = parseProcessTable(`
 80001     1 /Users/x/.bun/bin/bun --smol /Users/x/src/codecast/packages/cli/src/daemon.ts _daemon
 80002     1 node --enable-source-maps /Users/x/.codecast/dist/daemon.js
 80003     1 /Users/x/.bun/bin/bun run /Users/x/src/codecast/packages/cli/src/daemon.ts _daemon
`);

// `bun run x` is a package script, not a daemon, unless x is the daemon file.
const bunRunScriptTable = parseProcessTable(`
 80101  1234 /Users/x/.bun/bin/bun run daemon
 80102  1234 /Users/x/.bun/bin/bun run scripts/stamp-daemon-build-id.ts
`);

describe("agentAncestor", () => {
  // pid -> [ppid, comm (clipped the way macOS clips it), args]
  const rows: Record<number, [number, string, string]> = {
    50: [40, "/bin/bash", "/bin/bash -c cast vault save-signin x --from-chrome"],
    40: [30, "/Users/x/.co", "/Users/x/.codecast/bin/claude --session-id abc"],
    30: [1, "tmux", "tmux new-session -d"],
    60: [55, "/bin/zsh", "-zsh"],
    55: [1, "Terminal", "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal"],
    70: [65, "cast", "cast vault save-signin x --from-chrome"],
    65: [40, "bun", "bun /Users/x/src/codecast/packages/cli/src/daemon.ts"],
    80: [75, "/bin/sh", "/bin/sh -c x"],
    75: [1, "2.1.237", "/Users/x/.local/share/claude/versions/2.1.237 --resume abc"],
  };
  const rowOf = (pid: number) => (rows[pid] ? { ppid: rows[pid][0], comm: rows[pid][1], args: rows[pid][2] } : null);

  test("finds the agent above a shell, by argv when comm is clipped", () => {
    expect(agentAncestor(50, rowOf)).toEqual({ pid: 40, bin: "claude", args: "/Users/x/.codecast/bin/claude --session-id abc" });
    expect(agentAncestor(80, rowOf)?.bin).toBe("claude");
  });

  test("a person's terminal has none, and the walk stops at stopAt", () => {
    expect(agentAncestor(60, rowOf)).toBeNull();
    expect(agentAncestor(70, rowOf)?.pid).toBe(40);
    expect(agentAncestor(70, rowOf, 65)).toBeNull();
  });
});

describe("isDaemonCommand", () => {
  test("matches every install shape", () => {
    for (const pid of [59965, 59966, 59967, 59968]) {
      const row = daemonTable.find((p) => p.pid === pid)!;
      expect(isDaemonCommand(row.command)).toBe(true);
    }
  });

  test("rejects the launcher, the watchdog, a worker and look-alikes", () => {
    for (const pid of [70001, 70002, 70003, 70004, 70005, 70006, 70007, 70008]) {
      const row = daemonTable.find((p) => p.pid === pid)!;
      expect(isDaemonCommand(row.command)).toBe(false);
    }
  });

  // ps flattens quoting, so a message body arrives as bare argv tokens. Before
  // the argv position test these three matched and the sweep killed them.
  test("rejects a cast command whose own arguments mention the daemon", () => {
    for (const pid of [70009, 70010, 70011]) {
      const row = daemonTable.find((p) => p.pid === pid)!;
      expect(isDaemonCommand(row.command)).toBe(false);
    }
  });

  // `bun run file.ts` executes the file in this process, so it is a daemon like
  // any other shape; `run` just sits where the entry point normally does.
  test("matches through interpreter flags and bun run", () => {
    for (const row of flaggedDaemonTable) {
      expect(isDaemonCommand(row.command)).toBe(true);
    }
  });

  test("matches the isolated source-run and host-wrapper daemons", () => {
    const shapes = [
      "/Users/x/.bun/bin/bun --no-env-file --cwd /Users/x/src/codecast/packages/cli/src /Users/x/src/codecast/packages/cli/src/daemon.ts",
      "/home/ubuntu/.bun/bin/bun --no-env-file --cwd /usr/local/lib/codecast/dist /usr/local/lib/codecast/dist/daemon.js",
      "/home/ubuntu/.bun/bin/bun --no-env-file --cwd /usr/local/lib/codecast /usr/local/lib/codecast/index.js _daemon",
      "bun --no-env-file --cwd=/Users/x/src /Users/x/src/main.ts _daemon",
    ];
    for (const command of shapes) expect(isDaemonCommand(command)).toBe(true);
    for (const command of [
      "/home/ubuntu/.bun/bin/bun --no-env-file --cwd /usr/local/lib/codecast /usr/local/lib/codecast/index.js _watchdog",
      "/home/ubuntu/.bun/bin/bun --no-env-file --cwd /usr/local/lib/codecast /usr/local/lib/codecast/index.js send jx7 _daemon",
      "/home/ubuntu/.bun/bin/bun --no-env-file --cwd /x/src /x/src/main.ts _worker probe",
    ]) expect(isDaemonCommand(command)).toBe(false);
  });

  test("rejects a bun run of anything else", () => {
    for (const row of bunRunScriptTable) {
      expect(isDaemonCommand(row.command)).toBe(false);
    }
  });

  test("findOtherDaemonPids skips this process", () => {
    expect(findOtherDaemonPids(daemonTable, 59966)).toEqual([59965, 59967, 59968]);
  });
});

// The daemon's hourly stale-generation sweep kills every process under a server
// this does not name, so "which server is live" has to be a real answer on a
// real machine, not just a parse.
describe.skipIf(!hasTmux())("liveTmuxServerPid", () => {
  test("names a running server, and that server is not reported stale", async () => {
    const pid = await liveTmuxServerPid();
    if (pid === null) return; // no server running on this machine right now
    expect(pid).toBeGreaterThan(0);
    const procs = await snapshotProcessTableAsync({ timeout: 30_000 });
    expect(findStaleTmuxServers(procs, pid).map((s) => s.pid)).not.toContain(pid);
  }, 60_000);
});

test("stale server plan refuses missing or invalid current UID", () => {
  for (const uid of [undefined, NaN, -1]) {
    expect(staleTmuxServerKillPlan(ownedTable, 45451, uid, everywhere)).toEqual({ kill: [], restore: [], selfHosted: [], refused: "owner-unknown" });
  }
});

test("stale server plan preserves its own whole hosting tree", () => {
  const procs = parseProcessTable("100 1 501 tmux new-session\n200 1 501 tmux new-session\n201 200 501 bash\n202 201 501 bun doctor");
  const plan = staleTmuxServerKillPlan(procs, 100, 501, everywhere, 202);
  expect(plan.kill).toEqual([]);
  expect(plan.selfHosted.map(s => s.pid)).toEqual([200]);
});
