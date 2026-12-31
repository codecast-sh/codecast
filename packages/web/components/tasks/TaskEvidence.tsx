"use client";

import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { useMemo } from "react";
import Link from "next/link";
import { ArrowUpRight, Columns2, FileCode, FileText, GitPullRequest, Image as ImageIcon, Paperclip } from "lucide-react";
import { useTeamTaskStatusList } from "../../lib/taskStatuses";
import { openBrowserPane } from "../../lib/stage";
import { pageFrameSrc, pageOpenUrl } from "../../lib/publishedPageUrls";
import { TaskStatusBadge } from "../TaskStatusBadge";
import { ImageGalleryProvider, useImageGallery } from "../ImageGallery";
import { useSyncTaskEvidence, useTaskEvidence, type TaskEvidencePage, type TaskEvidenceRow } from "../../hooks/useSyncTaskEvidence";
import { stationLabel, stationOf, type LineTask } from "../../lib/taskLine";
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { normalizeRepository, parsePrRef } from "@codecast/shared/contracts";
import { ReviewVerdictChip } from "./StationStrip";
import { ChangeGuideWalkthrough } from "./ChangeGuideWalkthrough";

// Evidence attaches at the station (docs/architecture/the-line.md L6, L10):
// the pages a station produced, grouped by station with thumbnails; the
// images a bound session captured; the docs that name the task; the handoff's
// files, PR and verification text; the execution status and the verdict.
// One store row per task (taskEvidence), fed here, painted from cache first.
// A task whose code changes have records of their own (docs/architecture/changes.md
// CH13) leaves the verdict, the files and the pull request to those changes, and
// keeps here what no change holds.

type EvidenceTask = LineTask & {
  team_id?: string;
  files_changed?: string[];
  verification_evidence?: string;
  execution_status?: string;
};

const holdsPull = (c: Pick<CodeChangeRow, "pr_number" | "repository">, url: string) => {
  const pull = parsePrRef(url);
  return !!pull?.number && c.pr_number === pull.number && normalizeRepository(c.repository) === pull.repository;
};

function PageCard({ page }: { page: TaskEvidencePage }) {
  return (
    <div className="group flex flex-col w-[152px] shrink-0 rounded-lg border border-sol-border/40 bg-sol-card/40 overflow-hidden hover:border-sol-border transition-colors" data-evidence-page={page.slug}>
      <a href={pageOpenUrl(page.slug)} target="_blank" rel="noopener noreferrer" className="block h-[88px] bg-sol-bg-highlight/60" title="Open in full">
        {page.thumbnail_url ? (
          <img src={page.thumbnail_url} alt="" className="w-full h-full object-cover object-top" loading="lazy" />
        ) : (
          <span className="flex items-center justify-center w-full h-full text-sol-text-dim"><FileText className="w-5 h-5" /></span>
        )}
      </a>
      <div className="px-2 py-1.5 min-w-0">
        <div className="text-meta text-sol-text truncate" title={page.title}>{page.title}</div>
        <div className="mt-1 flex items-center gap-1 text-meta text-sol-text-dim">
          <span className="font-mono">v{page.version}</span>
          <button
            type="button"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); openBrowserPane({ kind: "url", url: pageFrameSrc(page.slug) }); }}
            className="ml-auto inline-flex items-center gap-0.5 hover:text-sol-violet"
            title="Open beside your work, as a pane"
            aria-label="Open in a pane"
          >
            <Columns2 className="w-3 h-3" />pane
          </button>
          <a href={pageOpenUrl(page.slug)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 hover:text-sol-blue" title="Open in full">
            <ArrowUpRight className="w-3 h-3" />open
          </a>
        </div>
      </div>
    </div>
  );
}

function FilesChanged({ files }: { files: string[] }) {
  return (
    <div>
      <div className="flex items-center gap-1.5 text-xs font-medium text-sol-text-dim mb-2">
        <FileCode className="w-3.5 h-3.5" />
        Files changed ({files.length})
      </div>
      <div className="space-y-0.5 pl-1 border-l-2 border-sol-border/20">
        {files.map((f) => {
          const parts = f.split("/");
          const fileName = parts.pop();
          const dirPath = parts.join("/");
          return (
            <div key={f} className="flex items-center gap-1.5 text-xs font-mono py-0.5 pl-2 hover:bg-sol-bg-alt/20 rounded-r transition-colors min-w-0">
              <FileText className="w-3 h-3 text-sol-text-dim/50 flex-shrink-0" />
              {dirPath && <span className="text-sol-text-dim/50 truncate">{dirPath}/</span>}
              <span className="text-sol-text-muted truncate">{fileName}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** `changes`: the changes the page lists above, which hold their own review, files and pull request. */
export function TaskEvidence({ task, changes }: { task: EvidenceTask; changes?: ReadonlyArray<Pick<CodeChangeRow, "pr_number" | "repository">> }) {
  return (
    <ImageGalleryProvider key={task._id}>
      <TaskEvidenceContent task={task} changes={changes} />
    </ImageGalleryProvider>
  );
}

function TaskEvidenceContent({ task, changes }: Parameters<typeof TaskEvidence>[0]) {
  useSyncTaskEvidence(task._id);
  const row = useTaskEvidence(task._id);
  const gallery = useImageGallery();
  const statuses = useTeamTaskStatusList(task.team_id);
  // The task row already carries the handoff fields; the evidence row adds
  // pages, docs, images and the PR. Either paints alone.
  const files = changes ? [] : row?.files_changed ?? task.files_changed ?? [];
  const verification = row?.verification_evidence ?? task.verification_evidence ?? null;
  // A problem's execution status is its last run session's handoff, not the task's state:
  // "Blocked" beside an open problem contradicts its status, so a problem shows it only while it is blocked.
  const rawExecution = row?.execution_status ?? task.execution_status ?? null;
  const execution = (task as { cause?: unknown }).cause && task.status !== "blocked" ? null : rawExecution;
  const anyVerdict = row?.review_verdict ?? task.review_verdict ?? null;
  // A run's verdict is its change's; one somebody gave the task itself is said nowhere else.
  const verdict = changes && task.review_verdict?.run_id ? null : anyVerdict;
  const stations = row?.stations ?? [];
  const docs = row?.docs ?? [];
  const images = row?.images ?? [];
  const pr = row?.pr_url && !changes?.some((c) => holdsPull(c, row.pr_url!)) ? row.pr_url : null;
  const guide = row?.change_guide ?? null;
  const groups = useMemo(() => {
    const current = stationOf(task);
    // The current station first, then the rest in the order the server gave.
    return [...stations].sort((a, b) => Number(b.station === current) - Number(a.station === current));
  }, [stations, task.status, task.status_id]);
  const empty = !guide && stations.length === 0 && docs.length === 0 && images.length === 0 && files.length === 0 && !verification && !pr && !verdict && !execution;

  // The changes above are the evidence: a section saying nothing is attached would contradict them.
  if (empty && changes) return null;
  return (
    <div className="mb-6" data-task-evidence={empty ? "empty" : "filled"}>
      <h2 className="text-xs font-medium text-sol-text-dim uppercase tracking-wide mb-2 flex items-center gap-1.5">
        <Paperclip className="w-3.5 h-3.5" />
        Evidence
        {execution && <TaskStatusBadge status={execution as any} type="execution" className="normal-case tracking-normal" />}
        <ReviewVerdictChip verdict={verdict} className="normal-case tracking-normal" />
      </h2>
      {empty ? (
        <p className="text-xs text-sol-text-dim" data-evidence-empty>Nothing attached yet. A handoff, a published page or a review adds to this.</p>
      ) : (
        <div className="border border-sol-border/30 rounded-lg bg-sol-bg-alt/20 p-4 space-y-4 border-l-2 border-l-sol-cyan/30">
          {/* The author's tour reads first: it is how the change wants to be reviewed. */}
          {guide && <ChangeGuideWalkthrough guide={guide} />}
          {groups.map((g) => (
            <div key={g.station || "unfiled"} data-evidence-station={g.station}>
              <div className="text-xs font-medium text-sol-text-dim mb-2">
                {stationLabel(g.station, statuses)} <span className="text-sol-text-dim/60">· {g.pages.length} {g.pages.length === 1 ? "page" : "pages"}</span>
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]">
                {g.pages.map((p) => <PageCard key={p.id} page={p} />)}
              </div>
            </div>
          ))}
          {images.length > 0 && (
            <div>
              <div className="flex items-center gap-1.5 text-xs font-medium text-sol-text-dim mb-2"><ImageIcon className="w-3.5 h-3.5" />Images ({images.length})</div>
              <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:thin]">
                {images.map((img, index) => (
                  <button
                    key={`${img.message_id}:${img.url}`}
                    type="button"
                    onClick={() => gallery?.openList(images.map(({ url }) => ({ src: url, href: url })), index)}
                    className="block w-[104px] h-[72px] shrink-0 rounded-md border border-sol-border/40 overflow-hidden bg-sol-bg-highlight/60 hover:border-sol-border"
                    title="Open the image"
                    aria-label={`Open evidence image ${index + 1} of ${images.length}`}
                  >
                    <img src={img.url} alt="" className="w-full h-full object-cover" loading="lazy" />
                  </button>
                ))}
              </div>
            </div>
          )}
          {docs.length > 0 && (
            <div>
              <div className="text-xs font-medium text-sol-text-dim mb-1.5">Docs</div>
              <ul className="space-y-0.5">
                {docs.map((d) => (
                  <li key={d.id} className="text-xs min-w-0 flex items-center gap-1.5">
                    <FileText className="w-3 h-3 text-sol-text-dim shrink-0" />
                    <Link href={d.href} className="truncate text-sol-text-muted hover:text-sol-blue">{d.title}</Link>
                    <span className="text-meta text-sol-text-dim shrink-0">{d.doc_type}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {files.length > 0 && <FilesChanged files={files} />}
          {pr && (
            <div className="text-xs flex items-center gap-1.5 min-w-0">
              <GitPullRequest className="w-3.5 h-3.5 text-sol-text-dim shrink-0" />
              <a href={pr} target="_blank" rel="noopener noreferrer" className="truncate text-sol-cyan hover:underline">{pr}</a>
            </div>
          )}
          {verification && (
            <div>
              <div className="text-xs font-medium text-sol-text-dim mb-1.5">Verification</div>
              <MarkdownRenderer content={verification} className="text-sm text-sol-text-muted prose-sm prose-invert max-w-none" />
            </div>
          )}
          {verdict?.note && (
            <div>
              <div className="text-xs font-medium text-sol-text-dim mb-1.5">Review note</div>
              <MarkdownRenderer content={verdict.note} className="text-sm text-sol-text-muted prose-sm prose-invert max-w-none" />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export type { TaskEvidenceRow };
