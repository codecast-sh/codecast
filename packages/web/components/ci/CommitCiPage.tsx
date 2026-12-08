"use client";
// One commit's CI: is it green, and if not, why. Our own runner's verdict beside GitHub's CI with whether they agree,
// each failing test with its assertion, every job with its state and time, a job's log one click away (its own address,
// `?run=&job=`), live while the runner is still on it, and the machine that ran it. Reads the store (commitCi, commits);
// useCommitCi and useSyncCommit feed it.
import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { ExternalLink, FileText } from "lucide-react";
import { useCommitCi } from "../../hooks/useCommitCi";
import { useCommit, useSyncCommit } from "../../hooks/useSyncTimeline";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { commitPageHref, repoHomeHref, splitCommitMessage } from "../../lib/repoView";
import {
  agreement, commitCiHref, duration, failureTitle, failureWhere, failures, githubCi, isPartial, jobTone, jobsInOrder, liveClock, otherRuns, ourRuns, runTone,
  type Agreement, type CiTone, type CommitCiJob, type CommitCiRun,
} from "../../lib/ci/commitCi";
import { ShareControl } from "../ShareControl";
import { LoadingSkeleton } from "../LoadingSkeleton";
import { CiGlyph } from "./CiMark";
import { JobLog } from "./JobLog";
import "./ci.css";

const TONE_WORD: Record<CiTone, string> = { passed: "Passed", failed: "Failed", running: "Running", stopped: "Did not finish" };
const AGREE: Record<Agreement, { sign: string; word: string }> = {
  agree: { sign: "=", word: "agree" },
  disagree: { sign: "≠", word: "disagree" },
  pending: { sign: "…", word: "waiting" },
  unjudged: { sign: "·", word: "not comparable" },
};
const ago = (ms: number) => (ms < 60_000 ? "just now" : `${duration(ms / 1000).split(" ")[0]} ago`);

export function CommitCiPage({ repository, sha }: { repository: string; sha: string }) {
  const { row, ready } = useCommitCi(repository, sha);
  const fullSha = row?.sha ?? sha;
  useSyncCommit(fullSha.length === 40 ? fullSha : undefined);
  const commit = useCommit(fullSha);
  const now = useCoarseNow(15_000);
  const params = useSearchParams();
  const router = useRouter();
  const ours = useMemo(() => ourRuns(row), [row]);
  const [picked, setPicked] = useState<string | null>(params.get("run"));
  const run = ours.find((r) => r.name === picked) ?? ours[0] ?? null;
  const gh = githubCi(row);
  const others = otherRuns(row);
  const openJob = params.get("job");
  const openRun = params.get("run") ?? run?.name ?? null;
  const logRun = ours.find((r) => r.name === openRun) ?? run;
  const logJob = logRun?.jobs.find((j) => j.name === openJob) ?? null;
  const open = useCallback((r: CommitCiRun, j: CommitCiJob | null) => router.replace(commitCiHref(repository, fullSha, j ? { run: r.name, job: j.name } : null), { scroll: false }), [router, repository, fullSha]);
  const close = useCallback(() => logRun && open(logRun, null), [logRun, open]);
  const [owner, name] = repository.split("/");
  const subject = commit ? splitCommitMessage(commit.message).subject : null;
  const tone = run ? runTone(run) : null;
  const sharePath = commitCiHref(repository, fullSha, logRun && logJob ? { run: logRun.name, job: logJob.name } : null);
  return (
    <div className="ci-page" data-tone={tone ?? "none"} data-ci-page={fullSha}>
      <header className="ci-head">
        <div className="ci-head-main">
          <div className="ci-crumb">
            <Link href="/repo">{owner}</Link><span>/</span><Link href={repoHomeHref(repository)}>{name}</Link><span>/</span><span>CI</span>
          </div>
          <h1 className="ci-title">{subject ?? <code>{fullSha.slice(0, 12)}</code>}</h1>
          <div className="ci-head-meta">
            <Link href={commitPageHref(repository, fullSha)} className="ci-sha" title="The commit">{fullSha.slice(0, 7)}</Link>
            {commit?.author_login || commit?.author_name ? <span>{commit.author_login || commit.author_name}</span> : null}
            <a href={`https://github.com/${repository}/commit/${fullSha}`} target="_blank" rel="noreferrer" className="ci-ext">GitHub<ExternalLink aria-hidden /></a>
          </div>
        </div>
        <ShareControl label="commit CI" path={sharePath} />
      </header>

      {!row && !ready ? <LoadingSkeleton /> : (
        <>
          <Verdicts ours={run} gh={gh} now={now} />
          {ours.length > 1 ? (
            <div className="ci-runs" role="tablist" aria-label="Our runs on this commit">
              {ours.map((r) => (
                <button key={r.name} type="button" role="tab" aria-selected={r === run} onClick={() => setPicked(r.name)} data-tone={runTone(r)} data-ci-run={r.name}>
                  <CiGlyph tone={runTone(r)} />{r.name}
                </button>
              ))}
            </div>
          ) : null}
          {run ? <RunBody run={run} now={now} openJob={logRun === run ? openJob : null} onLog={(j) => open(run, j)} /> : null}
          {others.length ? (
            <section className="ci-sec">
              <h2 className="ci-sec-head">Other runs on this commit<span className="ci-num">{others.length}</span></h2>
              <ul className="ci-others">
                {others.map((r) => (
                  <li key={`${r.name}:${r.run_id}`} data-tone={runTone(r)}>
                    <CiGlyph tone={runTone(r)} />
                    {r.url ? <a href={r.url} target="_blank" rel="noreferrer">{r.name}<ExternalLink aria-hidden /></a> : <span>{r.name}</span>}
                    <span className="ci-dim">{TONE_WORD[runTone(r)].toLowerCase()}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </>
      )}
      {logRun && logJob ? <JobLog repository={repository} sha={fullSha} run={logRun.name} job={logJob.name} failing={logJob.failing} onClose={close} /> : null}
    </div>
  );
}

/** Ours and GitHub's side by side, the seam between them saying whether they agree. */
function Verdicts({ ours, gh, now }: { ours: CommitCiRun | null; gh: CommitCiRun | null; now: number }) {
  const agree = agreement(ours, gh);
  const clock = ours ? liveClock(ours, now) : null;
  const counted = ours?.jobs.filter((j) => j.counts) ?? [];
  const red = counted.filter((j) => jobTone(j) === "failed").length;
  return (
    <section className="ci-verdicts" data-agree={agree ?? "none"} data-ci-agree={agree ?? "none"}>
      <div className="ci-tile" data-tone={ours ? runTone(ours) : "none"} data-ci-ours={ours ? runTone(ours) : "none"}>
        <span className="ci-tile-k">codecast CI{ours && isPartial(ours) ? <em className="ci-tag">partial</em> : null}</span>
        {ours ? (
          <>
            <span className="ci-tile-v"><CiGlyph tone={runTone(ours)} />{TONE_WORD[runTone(ours)]}</span>
            <span className="ci-tile-facts">
              <span>{red ? `${red} of ${counted.length} jobs red` : `${ours.jobs.length} ${ours.jobs.length === 1 ? "job" : "jobs"}${clock?.running ? " done" : ""}`}</span>
              <span title="The machine that ran it">{ours.host ?? "unknown host"}</span>
              <span>{ours.run_kind === "landing" ? "landing run" : "main run"}</span>
              {clock?.running ? <span data-ci-live>{duration(clock.elapsed / 1000)} in</span> : <span title={new Date(ours.updated_at).toLocaleString()}>{ago(now - ours.updated_at)}</span>}
            </span>
            {clock?.running ? (
              <span className="ci-live" data-quiet={clock.quiet ? "" : undefined} data-ci-reported={Math.round(clock.since / 60_000)}>
                <i className="ci-pulse" aria-hidden />{clock.quiet ? `no report for ${duration(clock.since / 1000).split(" ")[0]}` : `reported ${ago(clock.since)}`}
              </span>
            ) : null}
          </>
        ) : <span className="ci-tile-v ci-dim">No run yet</span>}
      </div>
      <div className="ci-seam" data-agree={agree ?? "none"} aria-label={agree ? `ours and GitHub ${AGREE[agree].word}` : "nothing to compare"}>
        <b>{agree ? AGREE[agree].sign : "·"}</b>
        <span>{agree ? AGREE[agree].word : "—"}</span>
      </div>
      <div className="ci-tile" data-tone={gh ? runTone(gh) : "none"} data-ci-github={gh ? runTone(gh) : "none"}>
        <span className="ci-tile-k">GitHub Actions</span>
        {gh ? (
          <>
            <span className="ci-tile-v"><CiGlyph tone={runTone(gh)} />{TONE_WORD[runTone(gh)]}</span>
            <span className="ci-tile-facts">
              <span>{gh.name} workflow</span>
              {gh.url ? <a href={gh.url} target="_blank" rel="noreferrer" className="ci-ext">Open run<ExternalLink aria-hidden /></a> : null}
            </span>
          </>
        ) : <span className="ci-tile-v ci-dim">No CI run</span>}
      </div>
    </section>
  );
}

/** One of our runs: what failed and why, then every job with its time. */
function RunBody({ run, now, openJob, onLog }: { run: CommitCiRun; now: number; openJob: string | null; onLog: (j: CommitCiJob) => void }) {
  const failed = failures(run);
  const jobs = jobsInOrder(run.jobs);
  const longest = Math.max(1, ...run.jobs.map((j) => j.seconds));
  const clock = liveClock(run, now);
  return (
    <>
      {failed.length ? (
        <section className="ci-sec" data-ci-failing={failed.length}>
          <h2 className="ci-sec-head">Failing<span className="ci-num" data-tone="failed">{failed.length}</span></h2>
          <ul className="ci-fails">
            {failed.map(({ jobs: inJobs, failure: f }, i) => (
              <li key={`${inJobs[0].name}:${i}`} className="ci-fail">
                <div className="ci-fail-head">
                  <b className="ci-fail-test">{failureTitle(f, inJobs[0])}</b>
                  {inJobs.map((job) => (
                    job.has_log
                      ? <button key={job.name} type="button" className="ci-job-chip" aria-pressed={openJob === job.name} onClick={() => onLog(job)} title={`${job.name} log`} data-ci-log-open={job.name}><FileText aria-hidden />{job.name}</button>
                      : <span key={job.name} className="ci-job-chip">{job.name}</span>
                  ))}
                </div>
                {failureWhere(f) ? <code className="ci-where">{failureWhere(f)}</code> : null}
                {f.assertion ? <pre className="ci-assert">{f.assertion}</pre> : null}
                {f.excerpt && f.excerpt.trim() && f.excerpt.trim() !== f.assertion?.trim() ? (
                  <details className="ci-excerpt"><summary>Excerpt</summary><pre>{f.excerpt}</pre></details>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="ci-sec">
        <h2 className="ci-sec-head">
          Jobs<span className="ci-num">{run.jobs.length}</span>
          {clock.running ? <span className="ci-dim ci-sec-aside">more as they finish</span> : null}
        </h2>
        <ul className="ci-jobs">
          {jobs.map((j) => (
            <li key={j.name} className="ci-job" data-tone={jobTone(j)} data-counts={j.counts ? "" : undefined} data-open={openJob === j.name ? "" : undefined} data-ci-job={j.name}>
              <CiGlyph tone={jobTone(j)} />
              <span className="ci-job-name">{j.name}{j.counts || jobTone(j) === "skipped" ? null : <em className="ci-tag">advisory</em>}</span>
              <span className="ci-job-bar" aria-hidden><i style={{ width: `${Math.max(2, (j.seconds / longest) * 100)}%` }} /></span>
              <span className="ci-job-time">{duration(j.seconds)}</span>
              {j.has_log ? <button type="button" className="ci-log-btn" aria-pressed={openJob === j.name} onClick={() => onLog(j)} data-ci-log-open={j.name}><FileText aria-hidden />Log</button> : <span />}
              {j.note && jobTone(j) !== "failed" ? <span className="ci-job-note">{j.note}</span> : null}
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}
