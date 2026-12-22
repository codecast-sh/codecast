import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { registerFlowCommands, type FlowDeps } from "./flowCommand";
import { stationProgress } from "./flowStations";
import { sessionIdFromEnv } from "./sessionIdentity";
import { readRebaseChain } from "./workflow/rebaseRecord";

// The change flow's station commands as `cast flow` parses them. The reviewer's
// prompt (templates/change/review.md) has its spawned session run one literal
// line, with the run's $vars expanded and nothing else: no run, no node.

// The line as change/review.md writes it.
const REVIEW_MD_LINE = `cast flow review-verdict --verdict changes --head "$pr.json.head_sha" --round "$pr.json.round"`;

function cast(env: NodeJS.ProcessEnv, cliPost?: FlowDeps["cliPost"]) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const refuse = (what: string) => () => { throw new Error(`the review verdict should not reach ${what}`); };
  const deps: FlowDeps = {
    cliPost: cliPost ?? (async (path, body) => { posts.push({ path, body: structuredClone(body) }); return { run_id: "run_1", node_id: "review__review", attempt: 1 }; }),
    // How `cast` names the session it runs inside: from the agent's own environment.
    callingSession: () => sessionIdFromEnv(env) ?? undefined,
    subjectSession: refuse("subjectSession"),
    realCwd: () => process.cwd(),
    readWorkspace: refuse("readWorkspace"),
    directoryWorkspace: refuse("directoryWorkspace"),
    writeWorkspace: refuse("writeWorkspace"),
    requireFlows: refuse("requireFlows"),
  };
  const program = new Command("cast").exitOverride();
  registerFlowCommands(program, deps);
  return { program, posts };
}

/** The line as the session's shell runs it: the runner expands the prompt's $vars first, then bash splits it. */
function argv(line: string, vars: Record<string, string>): string[] {
  const expanded = line.replace(/\$([a-z_]+(?:\.[a-z_]+)*)/g, (m, name) => vars[name] ?? m);
  const out = spawnSync("bash", ["-c", `printf '%s\\0' ${expanded.replace(/^cast /, "")}`], { encoding: "utf-8" }).stdout;
  return out.split("\0").filter(Boolean);
}

/** Runs `fn` with each of `vars` set (unset when undefined), then puts them back. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const was = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const put = (values: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(values)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  put(vars);
  try { await fn(); } finally { put(was); }
}

/** Runs `fn` with $run_id set to `value` (unset when undefined), then puts it back. */
const withRunId = (value: string | undefined, fn: () => Promise<void>) => withEnv({ run_id: value }, fn);

describe("cast flow review-verdict", () => {
  test("review.md's literal line, from a spawned reviewer session, records the verdict naming only the session", async () => {
    const head = "c".repeat(40);
    const { program, posts } = cast({ CLAUDE_CODE_SESSION_ID: "rev-agent-uuid" });
    await withRunId(undefined, () => program.parseAsync(["node", "cast", ...argv(REVIEW_MD_LINE, { "pr.json.head_sha": head, "pr.json.round": "r2" })]).then(() => {}));
    expect(posts).toEqual([{ path: "/cli/workflow-runs/review-verdict", body: { session_id: "rev-agent-uuid", verdict: "changes", head_sha: head, round: "r2" } }]);
  });

  test("a session with $run_id names its run, and --run wins over it", async () => {
    const head = "c".repeat(40);
    const { program, posts } = cast({ CLAUDE_CODE_SESSION_ID: "rev-agent-uuid" });
    await withRunId("run_7", async () => {
      await program.parseAsync(["node", "cast", "flow", "review-verdict", "--verdict", "ship", "--head", head]);
      await program.parseAsync(["node", "cast", "flow", "review-verdict", "--verdict", "ship", "--head", head, "--run", "run_9"]);
    });
    expect(posts.map((p) => p.body.run_id)).toEqual(["run_7", "run_9"]);
  });

  test("--run and --node pass through when a session must name them", async () => {
    const { program, posts } = cast({ CODECAST_SESSION_ID: "rev-agent-uuid" });
    await program.parseAsync(["node", "cast", "flow", "review-verdict", "--verdict", "ship", "--head", "d".repeat(40), "--run", "run_9", "--node", "review__review"]);
    expect(posts[0].body).toEqual({ session_id: "rev-agent-uuid", verdict: "ship", head_sha: "d".repeat(40), run_id: "run_9", node_id: "review__review" });
  });
});

describe("cast flow record-pr and record-rebase", () => {
  test("a repository's own station scripts record its pull request and rebases on $run_id, and a failed report only prints", async () => {
    const head = "e".repeat(40);
    const rebased = "f".repeat(40);
    const line = ["node", "cast", "flow", "record-pr", "--number", "4923", "--head", head, "--repository", "Acme-AI/Acme-Mobile"];
    const rebaseLine = ["node", "cast", "flow", "record-rebase", "--from", head, "--to", rebased];
    const { program, posts } = cast({});
    const logged: string[] = [];
    const error = console.error;
    console.error = (l: string) => { logged.push(l); };
    // No run directory: run inside a station (Local CI), $run_dir is that live run's.
    try {
      await withEnv({ run_id: "run_7", run_dir: undefined }, async () => {
        await program.parseAsync(line);
        await program.parseAsync(rebaseLine);
        expect(posts).toEqual([
          { path: "/cli/workflow-runs/pr", body: { run_id: "run_7", repository: "Acme-AI/Acme-Mobile", number: 4923, head_sha: head } },
          { path: "/cli/workflow-runs/rebase", body: { run_id: "run_7", from: head, to: rebased } },
        ]);

        const refused = cast({}, async (path) => { throw new Error(`${path} answered 502`); });
        await refused.program.parseAsync(line);
        await refused.program.parseAsync(rebaseLine);
        expect(logged).toEqual([
          "the pull request was not recorded on the run: /cli/workflow-runs/pr answered 502",
          "the rebase was not recorded on the run: /cli/workflow-runs/rebase answered 502",
        ]);
      });
    } finally {
      console.error = error;
    }
  });

  // ct-112390: the refreeze after a fix reads the run's own copy to tell its landing station's squash from a reset.
  test("record-rebase keeps the link in $run_dir/rebase.json for the run's refreeze, even when the report fails; a --run naming another run keeps nothing there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-record-rebase-"));
    const [frozen, squashed, rebased, other] = ["e", "a", "b", "c"].map((x) => x.repeat(40));
    const logged: string[] = [];
    const error = console.error;
    console.error = (l: string) => { logged.push(l); };
    try {
      await withEnv({ run_id: "run_7", run_dir: dir }, async () => {
        const refused = cast({}, async (route) => { throw new Error(`${route} answered 502`); });
        await refused.program.parseAsync(["node", "cast", "flow", "record-rebase", "--from", frozen, "--to", squashed]);
        // Merge rebases the squash onto a newer main: the chain grows.
        const { program, posts } = cast({});
        await program.parseAsync(["node", "cast", "flow", "record-rebase", "--from", squashed, "--to", rebased]);
        expect(posts).toEqual([{ path: "/cli/workflow-runs/rebase", body: { run_id: "run_7", from: squashed, to: rebased } }]);
        expect(readRebaseChain(dir)).toEqual([{ from: frozen, to: squashed }, { from: squashed, to: rebased }]);
        await cast({}).program.parseAsync(["node", "cast", "flow", "record-rebase", "--from", rebased, "--to", other, "--run", "run_8"]);
        expect(readRebaseChain(dir)).toEqual([{ from: frozen, to: squashed }, { from: squashed, to: rebased }]);
      });
      expect(logged).toEqual(["the rebase was not recorded on the run: /cli/workflow-runs/rebase answered 502"]);
    } finally {
      console.error = error;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cast flow record-landing", () => {
  test("Union's land script records each push of its landing commit and the rebase before it, naming the run, and a failed report only prints", async () => {
    const squashed = "e".repeat(40);
    const carried = "f".repeat(40);
    // The lines backend/scripts/line.ts runs: the rebase before the push of a replacing commit, the landing after each push.
    const lines = [
      ["node", "cast", "flow", "record-landing", "--head", squashed, "--repository", "Acme-AI/Acme-Mobile", "--run", "run_9"],
      ["node", "cast", "flow", "record-rebase", "--from", squashed, "--to", carried, "--run", "run_9"],
      ["node", "cast", "flow", "record-landing", "--head", carried, "--repository", "Acme-AI/Acme-Mobile", "--run", "run_9"],
    ];
    const logged: string[] = [];
    const error = console.error;
    console.error = (l: string) => { logged.push(l); };
    try {
      await withRunId(undefined, async () => {
        const { program, posts } = cast({});
        for (const line of lines) await program.parseAsync(line);
        expect(posts).toEqual([
          { path: "/cli/workflow-runs/landing", body: { run_id: "run_9", repository: "Acme-AI/Acme-Mobile", sha: squashed } },
          { path: "/cli/workflow-runs/rebase", body: { run_id: "run_9", from: squashed, to: carried } },
          { path: "/cli/workflow-runs/landing", body: { run_id: "run_9", repository: "Acme-AI/Acme-Mobile", sha: carried } },
        ]);
        const refused = cast({}, async (path) => { throw new Error(`${path} answered 502`); });
        await refused.program.parseAsync(lines[0]);
        expect(logged).toEqual(["the landing commit was not recorded on the run: /cli/workflow-runs/landing answered 502"]);
      });
    } finally {
      console.error = error;
    }
  });
});

describe("a waiting station's progress", () => {
  test("a station script's own wait goes on its station, and a branch of a fan-out leaves the run standing at the fan-out", async () => {
    const { program, posts } = cast({});
    await program.parseAsync(["flow", "waiting", "--run", "run_1", "--node", "direct_typecheck", "--at", "direct_checks", "Waiting for a machine with room"], { from: "user" });
    expect(posts).toEqual([{ path: "/cli/workflow-runs/progress", body: { run_id: "run_1", current_node_id: "direct_checks", node_id: "direct_typecheck", node_status: "running", result_preview: "Waiting for a machine with room" } }]);
  });

  test("a post the server answers with a 502 is logged, and the wait goes on", async () => {
    const asked: Array<{ throwOnError?: boolean }> = [];
    // As the CLI's cliPost does: without throwOnError an error reply exits the process.
    const cliPost: FlowDeps["cliPost"] = async (_path, _body, opts) => {
      asked.push({ throwOnError: opts?.throwOnError });
      if (!opts?.throwOnError) throw new Error("process.exit(1)");
      throw new Error("/cli/workflow-runs/progress answered 502 with a page that is not JSON");
    };
    const logged: string[] = [];
    const error = console.error;
    console.error = (line: string) => { logged.push(line); };
    try {
      const say = stationProgress({ cliPost }, "run_1", "wait_main");
      say("Main CI is red at 9f8e7d6: test-web; looking again in 60s");
      say("Main CI is still red");
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      console.error = error;
    }
    expect(asked).toEqual([{ throwOnError: true }, { throwOnError: true }]);
    expect(logged).toEqual([
      "Main CI is red at 9f8e7d6: test-web; looking again in 60s (not posted to the run: /cli/workflow-runs/progress answered 502 with a page that is not JSON)",
      "Main CI is still red (not posted to the run: /cli/workflow-runs/progress answered 502 with a page that is not JSON)",
    ]);
  });
});

describe("cast flow verdicts and a carried ship", () => {
  test("a ship carried in pr.json counts only as the server's merge-proof for the run holds it", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-flow-verdicts-"));
    const head = "a".repeat(40);
    // No branch: Verdicts asks origin nothing.
    fs.writeFileSync(path.join(dir, "pr.json"), JSON.stringify({ url: "u", number: 7, head_sha: head, round: "r2", reviewed: { verdict: "ship", head_sha: head } }, null, 2));
    fs.writeFileSync(path.join(dir, "ci.json"), JSON.stringify({ green: true, head_sha: head, failing: [], preexisting: [], pending: [], timed_out: false }));
    const said: string[] = [];
    const log = console.log;
    console.log = (l: string) => { said.push(l); };
    try {
      for (const held of [{ verdict: "ship", head_sha: head }, { verdict: "changes", head_sha: head }]) {
        const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
        const { program } = cast({}, async (p, body) => { posts.push({ path: p, body }); return { review: held, rebases: [] }; });
        await program.parseAsync(["node", "cast", "flow", "verdicts", "--dir", dir, "--run", "run_3"]);
        expect(posts).toEqual([{ path: "/cli/workflow-runs/merge-proof", body: { run_id: "run_3" } }]);
      }
    } finally {
      console.log = log;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(said.map((l) => JSON.parse(l).next)).toEqual(["merge", "rerun_review"]);
  });
});

// ct-102368: a round reviewed afresh (a conflict fix, a retest) fetched no proof, so a CI edit a person already let
// merge was asked again every round.
describe("cast flow verdicts and an approved CI edit", () => {
  test("a fresh review of a CI edit reads the server's proof, and merges while a person's approval holds", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-flow-verdicts-ci-"));
    const head = "a".repeat(40);
    fs.writeFileSync(path.join(dir, "pr.json"), JSON.stringify({ url: "u", number: 7, head_sha: head, round: "r2" }));
    fs.writeFileSync(path.join(dir, "ci.json"), JSON.stringify({ green: true, head_sha: head, failing: [], preexisting: [], pending: [], timed_out: false, ci_changed: true, ci_edit: "e1" }));
    const review = JSON.stringify({ round: "r2", head_sha: head, verdict: "ship", findings: [] });
    const said: string[] = [];
    const log = console.log;
    console.log = (l: string) => { said.push(l); };
    try {
      for (const held of [true, false]) {
        const posts: string[] = [];
        const { program } = cast({}, async (p) => { posts.push(p); return { review: null, rebases: [], ci_held: { held, why: "w" } }; });
        await program.parseAsync(["node", "cast", "flow", "verdicts", "--dir", dir, "--review", review, "--run", "run_3"]);
        expect(posts).toEqual(["/cli/workflow-runs/merge-proof"]);
      }
    } finally {
      console.log = log;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(said.map((l) => JSON.parse(l).next)).toEqual(["merge", "decide"]);
  });
});
