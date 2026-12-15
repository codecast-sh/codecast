import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { DEPLOY_OUTPUT_TAIL_MAX } from "@codecast/shared/contracts/deploys";
import { formatDeploy } from "./lineDeploy.js";
import { exitReportBackoffMs, postExitReport, reportUntilTaken, runClaimedDeploy, startLineDeploy, type ExitReport, type ExitReportAnswer, type RunCast } from "./lineDeployRunner.js";
import * as os from "node:os";

// ct-112105: the daemon that claimed dp-5862 logged "exit 1" and nothing else, and the exit never reached the deploy
// because the backend was shedding load. The runner now reports the exit with the output's tail until the server takes
// it, and logs the same tail.

const refused = (retry = true): ExitReportAnswer => ({ ok: false, retry, why: "HTTP 500 ExpiredInQueue: Too many concurrent requests" });

describe("reportUntilTaken", () => {
  test("tries again through refusals, waiting longer each time, until the server takes it", async () => {
    const answers = [refused(), refused(), refused(), { ok: true } as const];
    const waits: number[] = [];
    const log: string[] = [];
    const r = await reportUntilTaken(async () => answers.shift()!, { log: (l) => log.push(l), what: "dp-1 exit report", sleep: async (ms) => { waits.push(ms); } });
    expect(r).toEqual({ taken: true, attempts: 4 });
    expect(waits).toEqual([2_000, 4_000, 8_000]);
    expect(log.at(-1)).toBe("dp-1 exit report: taken on try 4");
  });

  test("a thrown fetch (no answer at all) is tried again too", async () => {
    let n = 0;
    const r = await reportUntilTaken(async () => { if (n++ < 2) throw new Error("fetch failed"); return { ok: true }; }, { log: () => {}, what: "x", sleep: async () => {} });
    expect(r).toEqual({ taken: true, attempts: 3 });
  });

  test("its backoff outlasts minutes of load shedding: it is still trying 25 minutes in", async () => {
    let clock = 0;
    const r = await reportUntilTaken(async () => (clock >= 25 * 60_000 ? { ok: true } : refused()), { log: () => {}, what: "x", now: () => clock, sleep: async (ms) => { clock += ms; } });
    expect(r.taken).toBe(true);
    expect(exitReportBackoffMs(20)).toBe(60_000);
  });

  test("stops on a refusal that says trying again cannot help, and at the deadline", async () => {
    let calls = 0;
    const once = await reportUntilTaken(async () => { calls++; return refused(false); }, { log: () => {}, what: "x", sleep: async () => {} });
    expect(once).toEqual({ taken: false, attempts: 1 });
    expect(calls).toBe(1);
    let clock = 0;
    const late = await reportUntilTaken(async () => refused(), { log: () => {}, what: "x", now: () => clock, sleep: async (ms) => { clock += ms; }, deadlineMs: 60_000 });
    expect(late.taken).toBe(false);
    expect(clock).toBeLessThanOrEqual(60_000);
  });
});

describe("runClaimedDeploy", () => {
  test("a non-zero exit is reported with the output's tail and its cause, and the tail goes to the daemon log", async () => {
    const sent: ExitReport[] = [];
    const log: string[] = [];
    const filler = "progress line\n".repeat(600);
    const r = await runClaimedDeploy({
      deploy: "dp-5862",
      run: async (onOutput) => { onOutput(filler); onOutput("Running ./outreach/deploy.sh\n"); onOutput("Error: wrangler: command not found\n"); return 1; },
      report: async (body) => { sent.push(structuredClone(body)); return { ok: true }; },
      log: (l) => log.push(l),
      sleep: async () => {},
    });
    expect(r).toMatchObject({ code: 1, reported: true });
    expect(sent).toHaveLength(1);
    expect(sent[0].exited).toBe(1);
    expect(sent[0].output).toHaveLength(DEPLOY_OUTPUT_TAIL_MAX);
    expect(sent[0].output.endsWith("Running ./outreach/deploy.sh\nError: wrangler: command not found\n")).toBe(true);
    expect(sent[0].note).toContain("wrangler: command not found");
    expect(log[0]).toBe("[LINE] Deploy dp-5862: exit 1");
    expect(log[1]).toContain("  | Error: wrangler: command not found");
  });

  test("a token in the output arrives masked, in the report and in the daemon log, even one straddling the cut", async () => {
    // Built at runtime so no token-shaped literal sits in the source (convex/CLAUDE.md, push protection).
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const sent: ExitReport[] = [];
    const log: string[] = [];
    // The 4,000-character cut falls 20 characters before the first token ends, so a raw cut would keep its last 20.
    const after = `\n${"y".repeat(DEPLOY_OUTPUT_TAIL_MAX - 103)}\nexport GITHUB_TOKEN=${token}\nError: push refused\n`;
    expect(after.length).toBe(DEPLOY_OUTPUT_TAIL_MAX - 20);
    await runClaimedDeploy({
      deploy: "dp-7",
      run: async (onOutput) => { onOutput("start\n"); onOutput(`token ${token}`); onOutput(after); return 1; },
      report: async (body) => { sent.push(structuredClone(body)); return { ok: true }; },
      log: (l) => log.push(l),
    });
    const tokenTail = token.slice(-12);
    expect(sent[0].output).not.toContain(tokenTail);
    expect(sent[0].output).toContain("export GITHUB_TOKEN=[redacted:github-token]");
    expect(sent[0].output.length).toBeLessThanOrEqual(DEPLOY_OUTPUT_TAIL_MAX);
    expect(log.join("\n")).not.toContain(tokenTail);
    expect(log.join("\n")).toContain("[redacted:github-token]");
  });

  test("a clean exit reports nothing", async () => {
    let sent = 0;
    const r = await runClaimedDeploy({ deploy: "dp-1", run: async () => 0, report: async () => { sent++; return { ok: true }; }, log: () => {} });
    expect(r.reported).toBeNull();
    expect(sent).toBe(0);
  });

  test("a run killed by a signal (no code) counts as a failure", async () => {
    const sent: ExitReport[] = [];
    await runClaimedDeploy({ deploy: "dp-1", run: async (o) => { o("killed\n"); return null; }, report: async (b) => { sent.push(b); return { ok: true }; }, log: () => {} });
    expect(sent[0]?.exited).toBe(1);
  });
});

describe("the runner against a server that sheds load", () => {
  test("a real child's exit report is refused three times over HTTP, then lands with the tail", async () => {
    const bodies: any[] = [];
    let refusals = 3;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json();
        bodies.push(structuredClone(body));
        if (refusals-- > 0) return new Response(JSON.stringify({ error: "ExpiredInQueue: Too many concurrent requests" }), { status: 500 });
        return new Response(JSON.stringify({ short_id: body.deploy, status: "failed" }), { status: 200 });
      },
    });
    const log: string[] = [];
    try {
      const r = await runClaimedDeploy({
        deploy: "dp-5862",
        run: (onOutput) => new Promise((resolve) => {
          const child = spawn("bash", ["-c", "echo 'Running ./outreach/deploy.sh'; echo 'step one ok'; echo 'Error: outreach/deploy.sh: line 12: wrangler: command not found' >&2; exit 1"], { stdio: ["ignore", "pipe", "pipe"] });
          child.stdout.on("data", (b) => onOutput(String(b)));
          child.stderr.on("data", (b) => onOutput(String(b)));
          child.on("close", (code) => resolve(code));
        }),
        report: postExitReport(`http://127.0.0.1:${server.port}`, "token-x"),
        log: (l) => log.push(l),
        sleep: async () => {},
      });
      expect(r).toMatchObject({ code: 1, reported: true });
      expect(bodies).toHaveLength(4);
      for (const b of bodies) {
        expect(b).toMatchObject({ api_token: "token-x", deploy: "dp-5862", exited: 1 });
        expect(b.output).toContain("Running ./outreach/deploy.sh\n");
        expect(b.output).toContain("wrangler: command not found");
      }
      expect(bodies[3].note).toContain("wrangler: command not found");
      expect(log.filter((l) => l.includes("not taken"))).toHaveLength(3);
      expect(log.at(-1)).toContain("taken on try 4");
      if (process.env.SHOW_RUNNER_LOG) console.log(log.join("\n"));
    } finally {
      server.stop(true);
    }
  });
});

describe("cast line deploy show", () => {
  test("names the machine that claimed a line deploy and prints its runner's last lines", () => {
    const text = formatDeploy({
      short_id: "dp-5862", target: "production", status: "failed", source: "line", trigger: "schedule", started_by: { name: "Ashot" },
      machine: "intern-box-m4pro", note: "The deploy's runner on intern-box-m4pro exited 1 before its first step: wrangler: command not found",
      output_tail: "Running ./outreach/deploy.sh\nError: wrangler: command not found\n", carries: [], commits: [],
    });
    expect(text).toContain("run on intern-box-m4pro");
    expect(text).not.toContain("pushed on");
    expect(text).toContain("runner output, last lines\n  | Running ./outreach/deploy.sh\n  | Error: wrangler: command not found");
  });
});

describe("startLineDeploy (the daemon's line_deploy command)", () => {
  async function withStub(answer: (body: any) => number, fn: (siteUrl: string, bodies: any[]) => Promise<void>) {
    const bodies: any[] = [];
    const server = Bun.serve({ port: 0, async fetch(req) { const b = await req.json(); bodies.push(structuredClone(b)); return new Response("{}", { status: answer(b) }); } });
    try { await fn(`http://127.0.0.1:${server.port}`, bodies); } finally { server.stop(true); }
  }

  test("runs `cast line deploy run dp-N` in the checkout and reports its failed exit with the output", async () => {
    await withStub(() => 200, async (siteUrl, bodies) => {
      const calls: any[] = [];
      const runCast: RunCast = async (argv, o) => { calls.push({ argv, cwd: o.cwd, env: o.env }); o.onOutput("Error: deploy.sh failed\n"); return { code: 1, stderr: "" }; };
      const root = os.tmpdir();
      expect(startLineDeploy(JSON.stringify({ deploy: "dp-12", root }), { siteUrl, token: "t", log: () => {}, runCast })).toEqual({ accepted: "dp-12" });
      for (let i = 0; i < 200 && bodies.length === 0; i++) await Bun.sleep(5);
      expect(calls).toEqual([{ argv: ["line", "deploy", "run", "dp-12"], cwd: root, env: { CODECAST_CWD: root } }]);
      expect(bodies[0]).toMatchObject({ api_token: "t", deploy: "dp-12", exited: 1, output: "Error: deploy.sh failed\n" });
    });
  });

  test("a child that never started reports its spawn error as the output", async () => {
    await withStub(() => 200, async (siteUrl, bodies) => {
      startLineDeploy(JSON.stringify({ deploy: "dp-13", root: os.tmpdir() }), { siteUrl, token: "t", log: () => {}, runCast: async () => ({ code: -1, stderr: "Error: spawn cast ENOENT" }) });
      for (let i = 0; i < 200 && bodies.length === 0; i++) await Bun.sleep(5);
      expect(bodies[0]).toMatchObject({ deploy: "dp-13", exited: -1, output: "Error: spawn cast ENOENT" });
    });
  });

  test("no checkout here: the command is refused and the deploy hears it, instead of waiting at requested", async () => {
    await withStub(() => 200, async (siteUrl, bodies) => {
      const runCast: RunCast = async () => { throw new Error("must not run"); };
      expect(() => startLineDeploy(JSON.stringify({ deploy: "dp-14", root: "/nonexistent/ct112105" }), { siteUrl, token: "t", log: () => {}, runCast })).toThrow("No checkout at /nonexistent/ct112105 on this machine");
      for (let i = 0; i < 200 && bodies.length === 0; i++) await Bun.sleep(5);
      expect(bodies[0]).toMatchObject({ deploy: "dp-14", exited: 1, output: "No checkout at /nonexistent/ct112105 on this machine\n" });
    });
  });

  test("a command without a deploy ref is refused and reports nothing", () => {
    expect(() => startLineDeploy("{}", { siteUrl: "http://127.0.0.1:1", token: "t", log: () => {}, runCast: async () => ({ code: 0, stderr: "" }) })).toThrow("line_deploy needs the deploy's ref (dp-N)");
  });
});
