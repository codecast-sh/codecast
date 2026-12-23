/**
 * The body of `cast check`: which projects to ask about, then one shared
 * checker's answer for each (checkBun.ts). Kept off index.ts's static import
 * graph; index.ts loads it when the command runs.
 */

import { fmt } from "./colors.js";

/** Stand-ins for the watchers and the hosts, for a test that runs the whole command. */
export interface StandIn {
  ask?: typeof import("./checkBun.js").askCheck;
  hosts?: typeof import("./checkElsewhere.js").realDeps;
}

export async function runCheckCommand(projects: string[], o: { fresh?: boolean; json?: boolean; changedSince?: string; all?: boolean; elsewhere?: boolean }, standIn: StandIn = {}): Promise<void> {
  const { logWatcherEvent, repoRoot, resolveProjects, watchDir } = await import("./check.js");
  const askCheck = standIn.ask ?? (await import("./checkBun.js")).askCheck;
  const { gitPaths, projectsForAsk, projectsTouching } = await import("./checkAffected.js");
  const root = repoRoot();
  // What the ask named against what it resolved to, so an audit can tell a bare ask from a named one.
  const mode = o.changedSince ? "changed-since" : projects.length ? "named" : o.all ? "all" : "bare";
  const logAsk = (resolved: Array<{ name: string }>) => logWatcherEvent("ask", { project: resolved.map((p) => p.name).join(",") || "-", root }, `mode=${mode} named=${projects.join(",") || "-"}`);
  let wanted;
  try {
    if (o.all && o.changedSince) throw new Error("--all checks every project and --changed-since only those a change reaches: pass one");
    if (o.changedSince) wanted = resolveProjects(root, projects);
    else {
      const ask = projectsForAsk(root, projects, { all: o.all });
      if (ask.why && !o.json) console.error(fmt.muted(`  ${ask.why}`));
      wanted = ask.projects;
      if (!wanted.length) {
        logAsk(wanted);
        if (o.json) console.log("[]");
        else console.log(`${fmt.success("✓")} nothing to check`);
        return;
      }
    }
    if (o.changedSince) {
      const changed = [
        ...gitPaths(root, ["diff", "--name-only", o.changedSince, "--"]),
        ...gitPaths(root, ["ls-files", "--others", "--exclude-standard"]),
      ].filter(Boolean);
      wanted = projectsTouching(root, wanted, changed, (line) => { if (!o.json) console.error(fmt.muted(`  ${line}`)); });
      if (!wanted.length) {
        logAsk(wanted);
        if (o.json) console.log("[]");
        else console.log(`${fmt.success("✓")} no project's program changed since ${o.changedSince}`);
        return;
      }
    }
    logAsk(wanted);
  } catch (err) {
    console.error(`${fmt.error("✗")} ${(err as Error).message}`);
    process.exit(2);
  }
  const { CheckFailure, hasRealErrors, summarize, unjudgedOf } = await import("./checkOutcome.js");
  const { printHint } = await import("./infraExit.js");
  const results = [];
  const outcomes: import("./checkOutcome.js").ProjectOutcome[] = [];
  const phantomExamples: string[] = [];
  // A wait that lasts says so every few minutes, so a long one is never taken for a hang (checkHeartbeat.ts).
  const { quietHeartbeat } = await import("./checkHeartbeat.js");
  const muted = (line: string) => console.error(fmt.muted(`  ${line}`));
  const beat = o.json ? null : quietHeartbeat(muted);
  const note = (line: string) => { beat?.said(line); if (!o.json) muted(line); };
  // This run needs all of these programs: making room for one never stops another.
  const protect = new Set(wanted.map((t) => watchDir(root, t.name)));
  const elsewhere = await import("./checkElsewhere.js");
  const { checkRefusedElsewhere, sendUnfit, waitHere } = elsewhere;
  const realDeps = standIn.hosts ?? elsewhere.realDeps;
  const { learnedP95, repoOf, shortHere } = await import("./checkCapacity.js");
  const { readChecker } = await import("./checkConfig.js");
  const checker = readChecker(root);
  const needOf = (project: string) => learnedP95(repoOf(root), project);
  const { readWatchState } = await import("./check.js");
  const { queueMark, STILL_RUNNING, STILL_ON_HOST } = await import("./stationQueue.js");
  // A pass under way in this tree for a project asked about, this ask's or an earlier one's.
  const noteRunning = async () => {
    const { isPidAlive } = await import("./pidAlive.js");
    const on = wanted.map((t) => t.name).filter((p) => { const s = readWatchState(watchDir(root, p)); return !!s?.inProgress && isPidAlive(s.pid); });
    if (on.length) queueMark.leftRunning();
    return on;
  };
  const began = Date.now();
  // What this machine could not hold even with every watcher stopped waits in no line here: it goes to a host now.
  const unfit: import("./checkOutcome.js").ProjectOutcome[] = [];
  if (o.elsewhere && !o.json && checker === "tsc") {
    for (const t of wanted) {
      const short = shortHere(root, t);
      if (short) unfit.push({ project: t.name, failure: new CheckFailure(`this machine cannot hold the ${t.name} typecheck`, "no-room", { short }) });
    }
  }
  const over = new AbortController();
  const sent = unfit.length ? sendUnfit(root, unfit, realDeps(root, note, over.signal), needOf) : null;
  const orEnd = sent?.orEnd ?? (<T>(ask: () => Promise<T>) => ask());
  for (const target of wanted) {
    const project = target.name;
    if (unfit.some((x) => x.project === project)) continue;
    await noteRunning();
    try {
      // With hosts to turn to, this machine gets a share of the time, not all of it (HERE_BUDGET_MS).
      let budgetMs: number | undefined;
      if (o.elsewhere && !o.json) {
        const s = readWatchState(watchDir(root, project));
        const wait = waitHere(Date.now() - began, checker === "tsc" && !o.fresh && !s?.checker && !!s?.finishedAt && !s.inProgress);
        if (wait === null) throw new CheckFailure(`${project} was not asked here: the projects before it took ${Math.round((Date.now() - began) / 60_000)} min`, "wait-elapsed", { unasked: true });
        budgetMs = wait;
      }
      const r = await orEnd(() => askCheck(target, root, { fresh: o.fresh, protect, note, budgetMs }));
      results.push(r);
      // A watcher's first pass (whoever started it) was built from the tree as it is, so errors
      // that look phantom there are real: suggesting --fresh again would only restart it in a loop.
      const phantomCount = r.started || o.fresh || r.firstPass ? 0 : r.phantom;
      outcomes.push({ project, errors: r.errors, phantom: phantomCount, globalTsc: r.globalTsc });
      if (r.errors === 0) queueMark.pass(project);
      // Type errors are the verdict: the rest of the ask is no longer a check that only waits.
      if (hasRealErrors(outcomes.at(-1)!)) queueMark.work();
      // The change has its verdict: what was sent to a host is waited for no longer, and no host is added for it.
      if (sent && hasRealErrors(outcomes.at(-1)!) && !over.signal.aborted) {
        note(`${project} has type errors, so ${unfit.map((x) => x.project).join(" ")} is not waited for`);
        over.abort();
      }
      if (phantomCount) phantomExamples.push(...r.phantomExamples);
      if (!o.json) {
        if (r.diagnostics.trim()) console.log(r.diagnostics.trimEnd());
        const age = r.passAgeMs < 60_000 ? `${Math.round(r.passAgeMs / 1000)}s` : `${Math.round(r.passAgeMs / 60_000)}m`;
        const phantom = phantomCount ? `, ${phantomCount} name${phantomCount === 1 ? "s" : ""} what exists on disk` : "";
        const how = r.checker ? `bun check ${(r.runMs! / 1000).toFixed(1)}s${r.started ? "" : ", shared"}` : `pass ${age} old${r.started ? ", watcher started by this call" : ""}${phantom}`;
        beat?.said(`${project} checked`);
        console.log(`${r.errors === 0 ? fmt.success("✓") : fmt.error("✗")} ${project}: ${r.errors} error${r.errors === 1 ? "" : "s"} ${fmt.muted(`(${how})`)}`);
      }
    } catch (err) {
      const failure = err instanceof CheckFailure ? err : new CheckFailure((err as Error).message, "infra");
      outcomes.push({ project, failure });
      if (o.json) results.push({ project, error: failure.message, kind: failure.kind });
      else { beat?.said(`${project}: ${failure.message}`); console.error(`${fmt.error("✗")} ${project}: ${failure.message}`); }
    }
  }
  // --elsewhere: what this machine's admission refused, or could not finish (too slow, or its watcher died), goes to
  // a machine with room, and its verdict is the answer.
  // JSON stays this machine's own answer: another machine's output streams as text.
  let nowhere: import("./checkElsewhere.js").Nowhere | null = null;
  if (o.elsewhere && !o.json) {
    nowhere = sent ? await sent.done : null;
    // With no machine for those the rest cannot make a verdict.
    if (!nowhere?.unfit && !unfit.some(hasRealErrors)) {
      const rest = await checkRefusedElsewhere(root, outcomes, realDeps(root, note), needOf);
      nowhere = nowhere && rest ? { words: `${nowhere.words}. Also: ${rest.words}`, exit: nowhere.exit } : nowhere ?? rest;
    }
    outcomes.push(...unfit);
    // Type errors anywhere are the verdict, whatever the hosts said of the rest: flow-check.sh would ask again for the
    // unjudged ones alone and pass the change on their answer.
    if (outcomes.some(hasRealErrors)) nowhere = null;
  }
  beat?.stop();
  const { exit, hint } = summarize(outcomes, phantomExamples);
  if (o.json) console.log(JSON.stringify(results, null, 2));
  // No machine gave a verdict: its one hint names every machine tried, and its exit says whether asking again could help.
  const said = nowhere?.words ?? hint;
  if (said) printHint(said);
  const code = nowhere?.exit ?? exit;
  // With no verdict, every project still without one, on a line a script can read: the hint names one kind only.
  const unjudged = code !== 0 && code !== 1 ? unjudgedOf(outcomes) : [];
  if (unjudged.length && !o.json) console.error(`cast: unjudged: ${unjudged.join(" ")}`);
  // A pass that runs on is no check that only waits: flow-check.sh puts no mark up for it (stationQueue.ts).
  const here = await noteRunning();
  for (const [line, on] of [[STILL_RUNNING, here], [STILL_ON_HOST, [...queueMark.onHost]]] as const) {
    const left = unjudged.filter((p) => on.includes(p));
    if (left.length && !o.json) console.error(`${line}${left.join(" ")}`);
  }
  // No machine could hold these even when empty: flow-check.sh stops rather than wait for room.
  if (nowhere?.unfit) console.error(`cast: no fit: ${unfit.map((x) => x.project).join(" ")}`);
  process.exit(code);
}
