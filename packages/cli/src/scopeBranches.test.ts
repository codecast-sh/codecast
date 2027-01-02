import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync, spawn } from "./proc.js";
import { chooseBranch, describeEnded, endBranch, scopeBranches, scopeMembers, stillThere, type Member } from "./scopeBranches.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const MiB = 1024 ** 2;
const soft = 2048 * MiB;
/** An invented process: in a group of its own unless it is given one, and started in the order of its pid. */
const row = (pid: number, ppid: number, name: string, mb: number, more: Partial<Member> = {}): Member => ({
  pid, ppid, pgid: pid, tty: "?", command: name, name, born: pid, client: ["claude", "codex"].includes(name) ? name : null, memory: mb * MiB, ...more,
});
const shell = row(10, 1, "bash", 2, { tty: "tty" });
const agent = row(11, 10, "claude", 500, { tty: "tty" });
const mcp = row(12, 11, "node", 120);
const loop = (parent: number, count = 6) => [row(20, parent, "bash", 2), ...Array.from({ length: count }, (_, i) => row(21 + i, 20, "python3", 300, { pgid: 20 }))];
const pids = (members?: Iterable<Member>) => [...members ?? []].map((m) => m.pid).sort((a, b) => a - b);
const ended = (members: Member[]) => { const choice = chooseBranch(members, soft); return "end" in choice ? pids(choice.end.members) : choice.spare; };

test("a loop goes with its shell, and a small MCP server beside it stays", () => {
  const members = [shell, agent, mcp, ...loop(11)];
  expect(pids(scopeBranches(members)!.agent)).toEqual([10, 11]);
  expect(ended(members)).toEqual([20, 21, 22, 23, 24, 25, 26]);
});

test("a loop that lost its parent is one branch, and so is what a gone shell left behind", () => {
  expect(ended([shell, agent, mcp, ...loop(1)])).toEqual([20, 21, 22, 23, 24, 25, 26]);
  const left = loop(1).slice(1).map((m) => ({ ...m, ppid: 1 }));
  expect(ended([shell, agent, mcp, ...left])).toEqual([21, 22, 23, 24, 25, 26]);
  // Left behind while the shell that started them still runs.
  expect(ended([shell, agent, mcp, loop(11)[0]!, ...left])).toEqual([20, 21, 22, 23, 24, 25, 26]);
});

test("the heaviest branch goes first, counted as a whole", () => {
  const one = row(40, 11, "chrome", 900);
  expect(ended([shell, agent, mcp, one, ...loop(11)])).toEqual([20, 21, 22, 23, 24, 25, 26]);
  expect(ended([shell, agent, mcp, one, ...loop(11, 2)])).toEqual([40]);
});

test("nothing ends when the agent is the largest, cannot be told, or only small programs are left", () => {
  expect(ended([shell, { ...agent, memory: 1900 * MiB }, mcp, row(40, 11, "python3", 300)])).toBe("agent");
  expect(ended([shell, mcp, ...loop(10)])).toBe("no agent");
  expect(ended([])).toBe("no agent");
  expect(ended([shell, { ...agent, memory: 100 * MiB }, mcp, row(13, 11, "node", 130)])).toBe("small");
});

test("the agent keeps what it runs under and its own launcher, and an agent it started is a branch", () => {
  const launcher = row(11, 10, "node", 50, { client: "codex" });
  const native = row(12, 11, "codex", 800);
  const nested = [row(30, 12, "bash", 2), row(31, 30, "codex", 1200)];
  expect(pids(scopeBranches([shell, launcher, native, ...nested])!.agent)).toEqual([10, 11, 12]);
  expect(ended([shell, launcher, native, ...nested])).toEqual([30, 31]);
  // Agents a lost loop runs are not the session's agent.
  const lost = [row(30, 1, "bash", 2), row(31, 30, "claude", 900), row(32, 30, "claude", 900)];
  expect(ended([shell, agent, ...lost])).toEqual([30, 31, 32]);
});

test("a tmux server and Codex's shared server stay, because other sessions live in them", () => {
  const server = row(50, 1, "tmux: server", 900);
  const pane = [row(51, 50, "bash", 2), row(52, 51, "python3", 1800)];
  expect(ended([shell, agent, server, ...pane])).toBe("small");
  // Its parent in the pane has gone, and only the environment still says where it came from.
  const lost = row(53, 1, "python3", 1700, { tmuxServer: 50 });
  expect(ended([shell, agent, server, lost])).toBe("small");
  // The agent's own pane is on a server outside the scope.
  expect(ended([shell, agent, server, ...pane, ...loop(11).map((m) => ({ ...m, tmuxServer: 7 }))])).toEqual([20, 21, 22, 23, 24, 25, 26]);
  const shared = row(60, 11, "codex", 900, { client: null, command: "/opt/codex app-server --listen x --managed-daemon" });
  expect(ended([shell, agent, shared, row(61, 60, "python3", 3000)])).toBe("small");
});

test("the words name programs and never their arguments", () => {
  const members = loop(11).map((m) => ({ ...m, command: m.name + " --token hunter2" }));
  expect(describeEnded(members)).toBe("Codecast ended 7 programs that used 1.76 GiB together, most of it python3");
  expect(describeEnded([row(9, 1, "a\nb`c", 512)])).toBe("Codecast ended a?b?c, which used 0.50 GiB");
});

const linux = test.skipIf(process.platform !== "linux");
linux("a pid that another process took, or that left the scope, is not signalled", () => {
  const proc = mkdtempSync(join(tmpdir(), "fake-proc-"));
  try {
    const put = (born: number, scope: string) => {
      mkdirSync(join(proc, "77"), { recursive: true });
      writeFileSync(join(proc, "77", "stat"), `77 (python3) S 1 77 77 0 -1 ${"0 ".repeat(13)}${born} 0 0`);
      writeFileSync(join(proc, "77", "cgroup"), `0::/user.slice/x.slice/${scope}\n`);
    };
    const there = () => stillThere(row(77, 1, "python3", 1, { born: 500 }), "/sys/fs/cgroup/user.slice/x.slice/cast-agent-1.scope", proc);
    put(500, "cast-agent-1.scope");
    expect(there()).toBe(true);
    put(501, "cast-agent-1.scope");
    expect(there()).toBe(false);
    put(500, "cast-agent-2.scope");
    expect(there()).toBe(false);
    rmSync(join(proc, "77"), { recursive: true });
    expect(there()).toBe(false);
  } finally { rmSync(proc, { recursive: true, force: true }); }
});

linux("a loop that keeps starting programs ends whole, and the agent and its other program live", async () => {
  const root = mkdtempSync(join(tmpdir(), "branch-proof-"));
  // Named like this test's own cgroup, so the guard sees the real membership of what the test starts.
  const dir = join(root, basename(readFileSync("/proc/self/cgroup", "utf8").trim()) || "root");
  mkdirSync(dir);
  const started = spawn("bash", ["-c", `sleep 300 & (trap "" TERM; for i in $(seq 400); do sleep 300 & sleep .02; done) & exec -a claude sleep 300`], { stdio: "ignore", detached: true });
  const known = new Set([started.pid!]);
  const look = () => {
    for (const pid of known) try {
      for (const child of readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ")) if (child) known.add(Number(child));
    } catch {}
    writeFileSync(join(dir, "cgroup.procs"), [...known].join("\n"));
  };
  try {
    let members: Member[] = [];
    await pollUntil(async () => (look(), members = await scopeMembers(dir)).length > 12 && !!scopeBranches(members), "the loop");
    const branches = scopeBranches(members)!.branches;
    const branch = branches.find((b) => b.members.length > 1)!;
    const gone = await endBranch(branch, dir, 300, (d) => { look(); return scopeMembers(d); }); // the kernel's list is never old
    expect(gone.length).toBeGreaterThanOrEqual(branch.members.length);
    expect(gone.length).toBeLessThan(100); // it was stopped first: left running it starts all 400
    const quiet = branches.find((b) => b.members.length === 1)!.members[0]!;
    // A killed program takes a moment to go. One that was missed would sleep on for minutes.
    await pollUntil(async () => (look(), await scopeMembers(dir)).length === 2, "the loop to be gone");
    expect(pids(await scopeMembers(dir))).toEqual(pids([members.find((m) => m.client)!, quiet]));
  } finally {
    for (const pid of [...known].reverse()) try { process.kill(pid, "SIGKILL"); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

linux("another session's pane on a tmux server the agent started is never chosen, nor what lost its parent there", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tmux-proof-"));
  const socket = join(dir, "s");
  const env = { ...process.env, TMUX: "" };
  const agent = spawn("bash", ["-c", "exec -a claude sleep 300"], { stdio: "ignore" });
  const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], { encoding: "utf8", env }).trim();
  const fill = `x=$(head -c 30000000 /dev/zero | tr "\\0" x); echo $$ > ${dir}`;
  try {
    tmux("new-session", "-d", "-s", "own", "sleep 300");
    tmux("new-session", "-d", "-s", "other", `bash -c '(${fill}/lost; sleep 300; :) & disown; exec bash -c "${fill.replaceAll('"', '\\"').replaceAll("$", "\\$")}/pane; sleep 300; :"'`);
    const server = Number(tmux("display-message", "-p", "#{pid}"));
    const known = new Set([agent.pid!, server]);
    let members: Member[] = [];
    await pollUntil(async () => {
      for (const pid of known) try {
        for (const child of readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(" ")) if (child) known.add(Number(child));
      } catch {}
      writeFileSync(join(dir, "cgroup.procs"), [...known].join("\n"));
      members = await scopeMembers(dir);
      return members.filter((m) => m.name === "bash" && m.memory > 20 * MiB).length >= 2;
    }, "both programs of the other session");
    expect(members.find((m) => m.pid === server)?.tmuxServer).toBeUndefined();
    expect(pids(members.filter((m) => m.tmuxServer === server))).toEqual(pids(members.filter((m) => m.pid !== server && m.pid !== agent.pid)));
    expect(chooseBranch(members, 64 * MiB)).toEqual({ spare: "small" });
    // The same with every link to the server gone.
    expect(chooseBranch(members.map((m) => (m.ppid === server ? { ...m, ppid: 1 } : m)), 64 * MiB)).toEqual({ spare: "small" });
  } finally {
    try { tmux("kill-server"); } catch {}
    agent.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
