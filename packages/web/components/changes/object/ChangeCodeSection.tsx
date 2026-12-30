"use client";
// The code of a change, where it stands today (docs/architecture/changes.md CH12): the author's guide first when there is
// one, then every file with its counts, opening to its diff in place. A pass groups them by the session that wrote them.
// Code nothing here can show says why, with its commits as links.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { UNREAD_LINE, type UnreadCause } from "@codecast/shared/changeLifecycle";
import type { ChangeGuideStep } from "@codecast/shared/contracts/changeGuide";
import { useCommit, usePullRequestDetail, useSyncCommit, useSyncPullRequestDetail } from "../../../hooks/useSyncTimeline";
import { useSyncTaskEvidence, useTaskEvidence } from "../../../hooks/useSyncTaskEvidence";
import { useRepoAccess } from "../../../hooks/useRepoAccess";
import { useRepoCompare } from "../../../hooks/useRepoBrowse";
import { useT } from "../../../hooks/useI18n";
import { codeSourceOf, commitsOf, groupFiles, isPass, unseenWriters, type CodeFile, type CodeGroup } from "../../../lib/changes/page";
import type { CodeChangeView } from "../../../lib/changes/record";
import { formatDiffHash, prViewHref } from "../../../lib/prView";
import { commitPageHref } from "../../../lib/repoView";
import { FileDiffView } from "../../FileDiffView";
import { ChangeGuideWalkthrough } from "../../tasks/ChangeGuideWalkthrough";
import { Button } from "../../ui/button";
import { Skeleton } from "../../ui/skeleton";

/** Files listed before the rest wait behind a press. */
const FILES_SHOWN = 60;

/** Why there is no code to draw. `empty`: it was read, and holds no file. `error`: the read failed, and another may not. */
type Why = Exclude<UnreadCause, "loading"> | "empty" | "large" | "error";
type Read = { change: CodeChangeView; retry: () => void };

export function ChangeCodeSection({ change }: { change: CodeChangeView }) {
  // A second try is a fresh read: the part that reads mounts again.
  const [tries, setTries] = useState(0);
  return <Code key={tries} change={change} retry={() => setTries((n) => n + 1)} />;
}

function Code({ change, retry }: Read) {
  const source = codeSourceOf(change);
  switch (source.kind) {
    case "none": return null;
    case "loading": return <Frame><Reading /></Frame>;
    case "unknown": return source.why === "loading" ? <Frame><Reading /></Frame> : <NoCode change={change} why={source.why} />;
    case "pull": return <PullCode id={source.id} change={change} retry={retry} />;
    case "compare": return <CompareCode {...source} change={change} retry={retry} />;
    case "commits": return <CommitsCode repository={source.repository} shas={source.shas} change={change} />;
  }
}

function PullCode({ id, change, retry }: { id: string } & Read) {
  const feed = useSyncPullRequestDetail(id);
  const files = usePullRequestDetail(id)?.files as CodeFile[] | undefined;
  if (files?.length) return <Files files={files} change={change} />;
  if (feed.error) return <NoCode change={change} why="error" retry={retry} />;
  return feed.ready ? <NoCode change={change} why={files ? "empty" : "none"} /> : <Frame><Reading /></Frame>;
}

function CompareCode({ repository, base, head, change, retry }: { repository: string; base: string; head: string } & Read) {
  const { data, missing, pending, ready, error } = useRepoCompare(repository, base, head);
  // A reader the repository is closed to gets no answer at all, so the wait would never end.
  const access = useRepoAccess(repository);
  const closed = access.allowed === false && !access.error;
  if (data?.files?.length) return <Files files={data.files as CodeFile[]} change={change} />;
  if (closed) return <NoCode change={change} why="unreadable" />;
  if (data) return <NoCode change={change} why={data.truncated ? "large" : "empty"} />;
  return missing || error || access.error || (ready && !pending) ? <NoCode change={change} why="error" retry={retry} /> : <Frame><Reading /></Frame>;
}

function CommitsCode({ repository, shas, change }: { repository: string; shas: string[]; change: CodeChangeView }) {
  const t = useT();
  const named = new Map(commitsOf(change).map((c) => [c.sha, c]));
  // Some of a pass is a session's this reader may not see: it is said to be there, and nothing is counted.
  const hidden = isPass(change) ? unseenWriters(change) : 0;
  return (
    <Frame aside={!hidden && shas.length > 1 ? t("{count, plural, one {# commit} other {# commits}}", { count: shas.length }) : null}>
      <Guide change={change} />
      <ul className="cho-list">
        {shas.map((sha) => <LandedCommit key={sha} repository={repository} sha={sha} change={change} subject={named.get(sha)?.subject ?? null} open={shas.length === 1} />)}
        {Array.from({ length: hidden }, (_, i) => <li key={`unseen-${i}`} className="cho-row cho-dim" data-change-commit="unseen">{t("Private session")}</li>)}
      </ul>
    </Frame>
  );
}

function LandedCommit({ repository, sha, change, subject, open: first }: { repository: string; sha: string; change: CodeChangeView; subject: string | null; open: boolean }) {
  const [open, setOpen] = useState(first);
  return (
    <li data-change-commit={sha}>
      <button type="button" className="cho-row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight className="cho-chevron" aria-hidden /><code>{sha.slice(0, 7)}</code>{subject ? <span className="cho-cut">{subject}</span> : null}
      </button>
      {open ? <CommitFiles repository={repository} sha={sha} change={change} /> : null}
    </li>
  );
}

function CommitFiles({ repository, sha, change }: { repository: string; sha: string; change: CodeChangeView }) {
  const t = useT();
  const feed = useSyncCommit(sha);
  const files = useCommit(sha)?.files as CodeFile[] | undefined;
  // One commit of a pass may hold a private session's files too: only what the reader's own sessions wrote is listed.
  const shown = files && unseenWriters(change) ? groupFiles(change, files)?.flatMap((g) => g.files) ?? files : files;
  if (shown?.length) return <FileRows files={shown} />;
  return feed.ready || feed.error ? <Link href={commitPageHref(repository, sha)} className="cho-link">{t("Open the commit")}</Link> : <Reading />;
}

function Files({ files, change }: { files: CodeFile[]; change: CodeChangeView }) {
  const t = useT();
  const groups = groupFiles(change, files);
  // A pass with a session this reader may not see has files they are not told of, so it has no count.
  const counted = groups?.some((g) => g.unseen) ? null : files;
  return (
    <Frame aside={counted ? <Counts files={counted} /> : null}>
      <Guide change={change} />
      {groups
        ? groups.map((g) => (
            <section key={g.key} className="cho-group" data-change-group={g.unseen ? "unseen" : g.key}>
              {g.unseen ? <p className="cho-row cho-dim">{t("Private session")}</p> : <><h3><GroupName group={g} /></h3><FileRows files={g.files} /></>}
            </section>
          ))
        : <FileRows files={files} />}
      {groups && !groups.length ? <p className="cho-note-line">{t("No files")}</p> : null}
    </Frame>
  );
}

function GroupName({ group }: { group: CodeGroup }) {
  const t = useT();
  if (!group.writer) return <>{t("Other files")}</>;
  return <>{group.writer.commit_subject || group.writer.title || group.writer.short_id || t("a session")}</>;
}

function FileRows({ files }: { files: CodeFile[] }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const shown = all ? files : files.slice(0, FILES_SHOWN);
  return (
    <div className="cho-files">
      {shown.map((f) => <FileDiffView key={f.filename} file={f} />)}
      {shown.length < files.length ? <button type="button" className="cho-quiet" onClick={() => setAll(true)}>{t("{count, plural, one {# more file} other {# more files}}", { count: files.length - shown.length })}</button> : null}
    </div>
  );
}

function Counts({ files }: { files: CodeFile[] }) {
  const t = useT();
  const sum = (k: "additions" | "deletions") => files.reduce((n, f) => n + (f[k] ?? 0), 0);
  return (
    <>
      <span>{t("{count, plural, one {# file} other {# files}}", { count: files.length })}</span>
      <span className="cho-added">+{sum("additions")}</span>
      <span className="cho-gone">−{sum("deletions")}</span>
    </>
  );
}

/** The author's own tour of it, written at the task's handoff. Each step opens its place in the pull request's diff. */
function Guide({ change }: { change: CodeChangeView }) {
  useSyncTaskEvidence(change.task_id);
  const guide = useTaskEvidence(change.task_id)?.change_guide;
  // A pass is several authors' work: one task's guide does not speak for it.
  if (!guide?.steps?.length || change.checkout_key) return null;
  const { repository, pr_number } = change;
  const stepHref = repository && pr_number
    ? (step: ChangeGuideStep) => prViewHref(repository, pr_number, "files", "app", formatDiffHash({ file: step.file, ...(step.start !== undefined ? { anchor: { side: "RIGHT" as const, lineNumber: step.start, lineEnd: step.end ?? step.start } } : {}) }))
    : undefined;
  return <ChangeGuideWalkthrough guide={guide} stepHref={stepHref} className="mb-4" />;
}

const WHY: Record<Why, string> = { ...UNREAD_LINE, empty: "No files", large: "Too large to list here", error: "Didn't load" };

function NoCode({ change, why, retry }: { change: CodeChangeView; why: Why; retry?: () => void }) {
  const t = useT();
  const commits = commitsOf(change);
  return (
    <Frame aside={<span data-change-code-why={why}>{t(WHY[why])}</span>}>
      {retry ? <Button type="button" size="xs" variant="outline" onClick={retry}>{t("Try again")}</Button> : null}
      {commits.length ? (
        <ul className="cho-list" data-change-code-commits>
          {commits.map((c) => (
            <li key={c.sha} className="cho-row">
              {change.repository ? <Link href={commitPageHref(change.repository, c.sha)}><code>{c.sha.slice(0, 7)}</code></Link> : <code>{c.sha.slice(0, 7)}</code>}
              {c.subject ? <span className="cho-cut">{c.subject}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </Frame>
  );
}

function Reading() {
  const t = useT();
  return <div className="space-y-2 py-2" role="status" aria-label={t("Loading")}><Skeleton className="h-6" /><Skeleton className="h-6 w-2/3" /></div>;
}

function Frame({ aside, children }: { aside?: ReactNode; children: ReactNode }) {
  const t = useT();
  return (
    <section className="cho-section" data-change-code>
      <h2 className="cho-h">{t("Code")}{aside ? <span className="cho-aside">{aside}</span> : null}</h2>
      {children}
    </section>
  );
}
