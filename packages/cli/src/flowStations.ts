// The change flow's stations as `cast flow` subcommands (flows.md FL4). Each is
// a script a station of the library change flow runs; its exit code is the
// route the graph takes.
import type { Command } from "commander";
import { spawnSync } from "./proc.js";
import type { FlowDeps } from "./flowCommand.js";
import type { MergeProof } from "./workflow/prStation.js";
import { changeRefOf } from "@codecast/shared/contracts/codeChange";
import { choiceOption } from "./argChecks.js";
import { fileFindings, findingLines } from "./reviewFindings.js";
import { stdinText } from "./sendBody.js";
import { sayOnRun, type RunCall } from "./workflow/runChange.js";
import { runSpeakingOn } from "./workflow/runNoteCmd.js";

/** cliPost as sayOnRun takes it: null for a refusal, whose words go in `said`. */
const quietPost = (deps: Pick<FlowDeps, "cliPost">, said: string[] = []): RunCall => (route, body) =>
  deps.cliPost(route, body, { throwOnError: true }).catch((err) => { said.push(err instanceof Error ? err.message : String(err)); return null; });

/**
 * A waiting station's lines on its card. A post that fails is logged and the wait goes on: without throwOnError the
 * CLI's cliPost exits the process on any error reply, and one bad gateway must not end a four-hour wait.
 */
export function stationProgress(deps: Pick<FlowDeps, "cliPost">, run: string | undefined, node: string | undefined): (line: string) => void {
  return (line) => {
    if (!run || !node) return console.error(line);
    void deps.cliPost("/cli/workflow-runs/progress", { run_id: run, current_node_id: node, node_id: node, node_status: "running", result_preview: line }, { throwOnError: true })
      .catch((err) => console.error(`${line} (not posted to the run: ${err instanceof Error ? err.message : String(err)})`));
  };
}

/** A station script's report to its run. One that fails is logged and the station goes on. */
async function reportToRun(deps: Pick<FlowDeps, "cliPost">, what: string, route: string, body: { run_id?: string } & Record<string, unknown>): Promise<void> {
  if (!body.run_id) return console.error(`${what} was not recorded on the run: no run ($run_id)`);
  await deps.cliPost(route, body, { throwOnError: true })
    .catch((err) => console.error(`${what} was not recorded on the run: ${err instanceof Error ? err.message : String(err)}`));
}

/**
 * The run's pull request and the head pushed, on the server: the first one is what a Ship press approves
 * (convex changeApprovals.ts), and a pull request no run reported reads as a bot's. A failed report costs the
 * approval status a wait, never the station.
 */
export async function recordRunPr(deps: Pick<FlowDeps, "cliPost">, pr: { run_id?: string; repository?: string | null; number: number; head_sha: string }): Promise<void> {
  if (!pr.repository) return console.error("the pull request was not recorded on the run: no repository");
  await reportToRun(deps, "the pull request", "/cli/workflow-runs/pr", { run_id: pr.run_id, repository: pr.repository, number: pr.number, head_sha: pr.head_sha });
}

/**
 * The run's landing commit, on the server: the one commit a station pushed for CI that main is fast-forwarded to, with
 * no pull request (convex orgLineMerge.recordRunLanding). The first one is what a Ship press approves, and each report
 * works the approval status out again on that commit. A failed report costs the status a wait, never the station.
 */
export async function recordRunLanding(deps: Pick<FlowDeps, "cliPost">, landing: { run_id?: string; repository?: string | null; sha: string }): Promise<void> {
  if (!landing.repository) return console.error("the landing commit was not recorded on the run: no repository");
  await reportToRun(deps, "the landing commit", "/cli/workflow-runs/landing", { run_id: landing.run_id, repository: landing.repository, sha: landing.sha });
}

export function registerFlowStations(flow: Command, deps: FlowDeps): Command {
  // What the server holds for the run's attempt (orgLineMerge.mergeProofCore), or null without a run or an answer:
  // then nothing is carried, and the round is reviewed.
  const mergeProof = async (runId: string | undefined): Promise<MergeProof | null> => {
    if (!runId) return null;
    try { return await deps.cliPost("/cli/workflow-runs/merge-proof", { run_id: runId }, { throwOnError: true }); } catch { return null; }
  };
  // Land's check that the change is on main (workflow/landed.ts): run by templates/line/ship.sh after the land command.
  flow
    .command("landed")
    .description("Find the commit on origin's default branch that carries a change's branch and write it as merge.json; exit 1 when nothing was merged")
    .option("--branch <name>", "The change's branch")
    .option("--base <name>", "The default branch it lands on", "main")
    .option("--files <paths>", "The change's files, space-separated (the run's $change_files); else read from git")
    .option("--out <file>", "Where to write { sha, files } (the run's $run_dir/merge.json)")
    .option("--since <sha>", "Where the change started (its fork from the default branch before it landed): a branch with nothing of its own since is never landed")
    .option("--wait <seconds>", "Wait this long for the branch to merge (a pull request Ship's session merges); exit 2 when it has not")
    .option("--interval <seconds>", "How often to look again while waiting", "30")
    .option("--as <name>", "The branch's name on the run's merge record, when --branch is a commit")
    .option("--run <id>", "The run whose station this is: the landed commit is recorded as its merge, and each waiting line goes on the station")
    .option("--node <id>", "That station's id in the run")
    .action(async (opts: import("./workflow/landed.js").LandedOptions) => {
      const { runLanded } = await import("./workflow/landed.js");
      process.exit(await runLanded(deps.realCwd(), opts, (p, b) => deps.cliPost(p, b, { throwOnError: true })));
    });

  // Rebase's look at what the change would undo on the default branch (templates/line/rebase.sh), before it joins the line.
  flow
    .command("set-back")
    .description("Say which of the default branch's recent changes this tree's HEAD, already rebased on it, would undo; exit 5 when it would undo any")
    .requiredOption("--branch <name>", "The change's branch")
    .option("--base <name>", "The default branch it lands on", "main")
    .action(async (opts: { branch: string; base: string }) => {
      const { defaultExec, setBackLine } = await import("./lineMerge.js");
      const line = setBackLine(defaultExec, deps.realCwd(), { branch: opts.branch, into: opts.base, onto: `origin/${opts.base}`, tip: "HEAD" });
      if (!line) return;
      console.log(line);
      process.exit(5);
    });

  // The personal flow's Check station (workflow/personalCheck.ts): runs what Find check read from the docs.
  flow
    .command("check")
    .description("Run the check commands a personal flow's Find check read from the project's docs, each in the change's tree; prints and writes check.json {outcome: pass|fail|skipped, note, results: [{run, cwd, source, exit, tail}]}; exits 0 once it ran them, 2 when the answer cannot be read")
    .requiredOption("--spec <json>", "Find check's answer: {outcome: found|skipped, note, commands: [{run, cwd, source}]}")
    .requiredOption("--tree <path>", "The change's tree, where each command's directory resolves")
    .requiredOption("--dir <path>", "The run's directory: check.json and each command's check-<n>.log go there")
    .action(async (opts: { spec: string; tree: string; dir: string }) => {
      const { runCheck } = await import("./workflow/personalCheck.js");
      const r = runCheck(opts);
      if (typeof r === "string") { console.log(r); process.exit(2); }
      console.log(JSON.stringify(r));
    });

  // The change flow's CI station (workflow/ciStation.ts): parks on the pull request's checks.
  flow
    .command("ci")
    .description("Wait for a pull request's CI, rerun failed jobs once, and write ci.json: green only when GitHub's runs and every outside check passed, red failures split by whether main has them too; always exits 0")
    .requiredOption("--pr <number>", "The pull request")
    .requiredOption("--dir <path>", "The run's directory, where ci.json is written")
    .option("--deadline <duration>", "How long to wait for the checks (90s, 60m, 2h, 1h30m)", "60m")
    .option("--head <sha>", "Judge only this head: wait until the pull request's head is it")
    .option("--pushed", "Judge only the head pr.json in --dir holds now (the PR station's push, or a retest's rebase)")
    .option("--run <id>", "The run whose station this is: each new line goes on the station while it waits, and the verdict to the run (default: $run_id)")
    .option("--node <id>", "That station's id in the run (default: $station_id)")
    .action(async (opts: { pr: string; dir: string; deadline: string; head?: string; pushed?: boolean; run?: string; node?: string }) => {
      if (opts.pushed && !opts.head) {
        const head = (await import("./workflow/prStation.js")).readPr(opts.dir)?.head_sha;
        // No head to judge: no ci.json, which Verdicts reads as CI that never reported.
        if (!head) return console.error(`--pushed: no pr.json with a head_sha in ${opts.dir}`);
        opts.head = head;
      }
      await (await import("./workflow/ciStation.js")).ciCommand(opts, deps.cliPost);
    });

  // The change flow's PR station (workflow/prStation.ts, flows.md FL4).
  flow
    .command("pr")
    .description("Start a round: clear the last round's verdicts, push the change's branch and open its pull request, or update the open one; writes pr.json {url, number, head_sha, branch} in --dir and prints it")
    .option("--branch <name>", "The change's branch")
    .requiredOption("--dir <path>", "The run's directory")
    .option("--base <name>", "The branch it merges into", "main")
    .option("--title <text>", "The title of a pull request it opens (else the change's title)")
    .option("--body <text>", "The body of a pull request it opens", "")
    .option("--refresh", "Merge pushed the branch rebased for a retest: take origin's branch as the head, keep the review")
    .option("--rebase", "Main went green again: put origin's branch onto --base, push it, and keep the review")
    .option("--run <id>", "The run whose station this is (default: $run_id): --rebase records its rebase on it, as Merge does, and the pull request and its head are recorded on it")
    .action(async (opts: { branch?: string; dir: string; base: string; title?: string; body: string; refresh?: boolean; rebase?: boolean; run?: string }) => {
      const { prStation, rebasePr, refreshPr } = await import("./workflow/prStation.js");
      if (!opts.refresh && !opts.rebase && !opts.branch) throw new Error("--branch is required unless --refresh or --rebase");
      const cwd = deps.realCwd();
      const runId = opts.run ?? process.env.run_id;
      // A new round on a head the reviewer said ship on keeps that ship, as the server holds it for the run's attempt.
      const proof = !opts.refresh && !opts.rebase ? await mergeProof(runId) : null;
      const r = opts.refresh ? refreshPr({ cwd, dir: opts.dir }) : opts.rebase ? await rebasePr({ cwd, dir: opts.dir, base: opts.base, runId: opts.run ?? "", post: (route, body) => deps.cliPost(route, body, { throwOnError: true }) }) : prStation({ cwd, ...opts, branch: opts.branch!, proof });
      if (!r.ok) {
        console.log(r.reason);
        // 4: someone else moved origin's branch, so the run starts a new round at PR.
        process.exit(r.new_round ? 4 : 1);
      }
      const repository = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(r.pr.url)?.[1];
      if (runId && repository) await recordRunPr(deps, { run_id: runId, repository, number: r.pr.number, head_sha: r.pr.head_sha });
      console.log(JSON.stringify(r.pr));
    });

  // The same report from a repository's own PR station script, one that opens its pull request without `cast flow pr`.
  flow
    .command("record-pr")
    .description("From a PR station's script: record the pull request it opened or updated, and the head it pushed, on the run. A report that fails is printed and exits 0, so it never fails the station")
    .requiredOption("--number <n>", "The pull request's number")
    .requiredOption("--head <sha>", "The head the station pushed")
    .option("--repository <owner/name>", "The pull request's repository (default: this checkout's origin)")
    .option("--run <id>", "The run whose station this is (default: $run_id)")
    .action(async (opts: { number: string; head: string; repository?: string; run?: string }) => {
      const repository = opts.repository ?? (await import("./prCommand.js")).readLocalGitContext(deps.realCwd()).repository;
      await recordRunPr(deps, { run_id: opts.run ?? process.env.run_id, repository, number: Number(opts.number), head_sha: opts.head });
    });

  // A landing with no pull request: the station pushed the change as one commit, which main is fast-forwarded to.
  flow
    .command("record-landing")
    .description("From a station's script: record the landing commit it pushed (the change squashed onto main's tip, or carried onto a newer main), on the run, so codecast posts its approval status on that commit. A report that fails is printed and exits 0, so it never fails the station")
    .requiredOption("--head <sha>", "The landing commit the station pushed")
    .option("--repository <owner/name>", "The repository (default: this checkout's origin)")
    .option("--run <id>", "The run whose station this is (default: $run_id)")
    .action(async (opts: { head: string; repository?: string; run?: string }) => {
      const repository = opts.repository ?? (await import("./prCommand.js")).readLocalGitContext(deps.realCwd()).repository;
      await recordRunLanding(deps, { run_id: opts.run ?? process.env.run_id, repository, sha: opts.head });
    });

  // And its rebases: a review of the head before covers the head after only once the run holds the link (orgLineMerge.coversHead).
  flow
    .command("record-rebase")
    .description("From a station's script: record that it rebased the pull request's head (or the landing commit) from one commit to another, before it pushes the rebase, so the review of the first covers the second and a refreeze of the change takes the rebased worktree as the run's own. A report that fails is printed and exits 0, so it never fails the station")
    .requiredOption("--from <sha>", "The head before the rebase")
    .requiredOption("--to <sha>", "The rebased head it is about to push")
    .option("--run <id>", "The run whose station this is (default: $run_id)")
    .action(async (opts: { from: string; to: string; run?: string }) => {
      // The run's own copy, which its refreeze reads (frozenUnder): written only from this run's station, never for a --run naming another.
      const runDir = process.env.run_dir;
      if (runDir && (!opts.run || opts.run === process.env.run_id)) {
        try { (await import("./workflow/rebaseRecord.js")).noteRebase(runDir, { from: opts.from, to: opts.to }); }
        catch (err) { console.error(`the rebase was not kept in ${runDir}: ${err instanceof Error ? err.message : String(err)}`); }
      }
      await reportToRun(deps, "the rebase", "/cli/workflow-runs/rebase", { run_id: opts.run ?? process.env.run_id, from: opts.from, to: opts.to });
    });

  // The change flow's Wait for main station (workflow/waitMain.ts): run by a parked station.
  flow
    .command("wait-main")
    .description("Wait until the default branch's own CI is green at its head; exits 1, naming main's red jobs, when the deadline passes first")
    .option("--base <name>", "The default branch", "main")
    .option("--deadline <duration>", "How long to wait (30m, 4h)", "4h")
    .option("--interval <seconds>", "How often to look again", "60")
    .option("--run <id>", "The run whose station this is: each new line goes on the station while it waits")
    .option("--node <id>", "That station's id in the run")
    .action(async (opts: { base: string; deadline: string; interval: string; run?: string; node?: string }) => {
      const [{ waitForMain }, { parseDuration }] = await Promise.all([import("./workflow/waitMain.js"), import("@codecast/shared/time")]);
      const r = await waitForMain({ cwd: deps.realCwd(), base: opts.base, deadlineMs: parseDuration(opts.deadline), intervalMs: Math.max(5, Number(opts.interval) || 60) * 1000, say: stationProgress(deps, opts.run, opts.node) });
      console.log(r.line);
      if (!r.ok) process.exit(1);
    });

  // What a station's own script is waiting on, for the run's page (scripts/flow-check.sh). It returns once the line is
  // posted: one landing after the station ended would show it running again.
  flow
    .command("waiting <line>", { hidden: true })
    .description("Say on a running station what it waits on")
    .requiredOption("--run <id>", "The run")
    .requiredOption("--node <id>", "The station's id in the run")
    .option("--at <id>", "The fan-out the station is a branch of, where the run stands (default: the station)")
    .action(async (line: string, opts: { run: string; node: string; at?: string }) => {
      await deps.cliPost("/cli/workflow-runs/progress", { run_id: opts.run, current_node_id: opts.at ?? opts.node, node_id: opts.node, node_status: "running", result_preview: line }, { throwOnError: true });
    });

  // The change flow's Verdicts station (workflow/changeVerdicts.ts): where a round's CI and review send the run.
  flow
    .command("verdicts")
    .description("Read this round's pr.json and ci.json in --dir and the reviewer's pinned verdict, and print where the change flow goes: {next: merge|brief|rejected|rerun_ci|rerun_review|no_ci|wait_main|decide, why, ci, review}; writes review.json only for a verdict it accepts")
    .requiredOption("--dir <path>", "The run's directory")
    .option("--review <json>", "The reviewer's pinned verdict, {verdict, findings, round}; it counts only with this round's nonce from pr.json")
    .option("--run <id>", "The run whose station this is (default: $run_id): a ship carried in pr.json counts only as the server holds it")
    .action(async (opts: { dir: string; review?: string; run?: string }) => {
      const [{ changeVerdicts, needsProof }, { readPr }] = await Promise.all([import("./workflow/changeVerdicts.js"), import("./workflow/prStation.js")]);
      // Where origin's branch stands now: a push since this round's would make every verdict about another head.
      const branch = readPr(opts.dir)?.branch;
      const ls = branch ? spawnSync("git", ["ls-remote", "origin", `refs/heads/${branch}`], { cwd: deps.realCwd(), encoding: "utf-8" }) : null;
      const originHead = ls?.status === 0 ? String(ls.stdout).trim().split(/\s/)[0] || null : null;
      const runId = opts.run ?? process.env.run_id;
      const proof = needsProof(opts.dir) ? await mergeProof(runId) : null;
      // A CI-edit card asked again shows how the CI files the approval did not cover read since the head it was given on.
      const ciDiff = (from: string, to: string, files: string[]) => {
        const r = spawnSync("git", ["diff", from, to, "--", ...files], { cwd: deps.realCwd(), encoding: "utf-8" });
        return r.status === 0 ? String(r.stdout) : null;
      };
      console.log(JSON.stringify(changeVerdicts(opts.dir, opts.review, originHead, proof, { ciDiff })));
    });

  flow
    .command("merge")
    .description("A change flow's Merge station: clears the merge on green CI of the PR's head and a ship review, rebases it onto the default branch, runs the before-merge deploy steps from the rebased tree, then squash-merges that head. Exits 0 merged (the last line is the sha on the default branch, merge.json written), 1 conflict, 2 refused, 3 retest")
    .requiredOption("--pr <number>", "The pull request")
    .requiredOption("--branch <name>", "The change's branch")
    .requiredOption("--dir <run_dir>", "The run's directory: ci.json and review.json are read from it, merge.json written to it")
    .option("--run <id>", "The run whose station this is (default: $run_id from the station's environment)")
    .action(async (opts: { pr: string; branch: string; dir: string; run?: string }) => {
      // bun exits 1 on an uncaught error, and the graph reads exit 1 as a conflict: a crash refuses instead.
      const crashed = (err: unknown) => { console.log(`station crashed: ${String(err instanceof Error ? `${err.name}: ${err.message}` : err).split("\n")[0]}`); process.exit(2); };
      process.on("uncaughtException", crashed);
      process.on("unhandledRejection", crashed);
      try {
        const { mergeCommand } = await import("./workflow/mergeStation.js");
        const post = (p: string, body: Record<string, unknown>) => deps.cliPost(p, body, { throwOnError: true, timeoutMs: 300_000 });
        process.exit(await mergeCommand({ ...opts, cwd: deps.realCwd(), post }));
      } catch (err) {
        crashed(err);
      }
    });

  flow
    .command("review-verdict")
    .description("From a change flow's reviewer session: record the verdict and the head it read on the run, which a merge's clearance needs. The session names itself from its environment; the server finds the run and reviewer station it runs as")
    .requiredOption("--verdict <verdict>", "ship, changes or rejected (approve and reject read as ship and rejected)")
    .requiredOption("--head <sha>", "The commit the review read (40 hex characters)")
    .option("--note <text>", stdinText("The review itself, kept on the run's change beside the verdict"))
    .option("--round <id>", "The review round, as pr.json names it")
    .option("--run <id>", "The run, when this session reviews for more than one (default: $run_id)")
    .option("--node <id>", "The reviewer station's id, when the session runs more than one")
    .option("--mechanism <answer>", "true or false: whether the change is a mechanism (a mistake that reaches many people and cannot be undone). Left out, the review has not said, and an approval status waits on it")
    .action(async (opts: { verdict: string; head: string; round?: string; run?: string; node?: string; note?: string; mechanism?: string }) => {
      if (opts.mechanism !== undefined && opts.mechanism !== "true" && opts.mechanism !== "false") { console.error("--mechanism is true or false"); process.exit(1); }
      const session = deps.callingSession();
      if (!session) { console.error("no session: the review verdict is recorded from inside the reviewer station's own session"); process.exit(1); }
      // The run read by its id, when the station knows it: the server's fallback reads the session's own run pointers.
      const runId = opts.run ?? process.env.run_id;
      const verdict = opts.verdict === "approve" ? "ship" : opts.verdict === "reject" ? "rejected" : opts.verdict;
      try {
        const r = await deps.cliPost("/cli/workflow-runs/review-verdict", {
          ...(opts.note ? { note: opts.note } : {}), session_id: session, verdict, head_sha: opts.head,
          ...(opts.round ? { round: opts.round } : {}), ...(runId ? { run_id: runId } : {}), ...(opts.node ? { node_id: opts.node } : {}),
          ...(opts.mechanism !== undefined ? { mechanism: opts.mechanism === "true" } : {}),
        }, { throwOnError: true });
        const { said, warned } = findingLines(await fileFindings((route, body) => deps.cliPost(route, body, { throwOnError: true }), opts.note, { task_id: r.task_id, change_id: r.change_id, run_id: r.run_id, conversation_id: session, cwd: deps.realCwd() }), "the change");
        console.log(`recorded ${verdict} on ${opts.head.slice(0, 10)} for ${r?.node_id ?? "the reviewer station"}`);
        for (const line of [...(said ? [said] : []), ...warned]) console.log(line);
      } catch (err) {
        console.error(`the review verdict was not recorded: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
    });

  // What a run says of its work (convex lib/runNotes.ts noteOnRun): on its change, and on its task what followers hear.
  flow
    .command("note <text>")
    .description("From a run's station: say something on the change the run carries, with a copy of a blocker or a review on its task; a run with no change says it on its task")
    .option("-t, --type <type>", "Kind: blocker, progress, review, note", choiceOption(["blocker", "progress", "review", "note"]), "note")
    .option("--on <ref>", "The change (chg-N) or task (ct-N) to say it on (default: the run's own, $change_id and $task_id)")
    .option("--run <id>", "The run that says it (default: $run_id, for its own change)")
    .action(async (text: string, opts: { type: "blocker" | "progress" | "review" | "note"; on?: string; run?: string }) => {
      const fail = (why: string): never => { console.error(why); process.exit(1); };
      const change = opts.on ? changeRefOf(opts.on) : process.env.change_id;
      const task = opts.on ? (/^ct-\d+$/i.test(opts.on) ? opts.on : undefined) : process.env.task_id;
      if (!change && !task) return fail(opts.on ? `${opts.on} is not a change or a task` : "no change or task to say it on: outside a run's station name one with --on chg-N");
      const from = deps.callingSession();
      const said: string[] = [];
      const at = await sayOnRun(quietPost(deps, said), { changeId: change || undefined, taskId: task || undefined, runId: opts.run ?? (opts.on ? runSpeakingOn(opts.on) : process.env.run_id) }, { kind: opts.type, text, ...(from ? { from } : {}) });
      if (!at) return fail(`Not said: ${said.at(-1) ?? "the server did not take it"}`);
      console.log(`Noted on ${at === "both" ? `${change} and its task` : at === "change" ? change : task}`);
    });
  return flow;
}
