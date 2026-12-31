import { useState } from "react";
import { useT } from "../hooks/useI18n";
import { FilePatchDiff } from "./DiffView";

// One changed file inside a pull request or a commit: the status as one letter, the
// path, the +/- counts, and the patch behind a click. PRCard, CommitCard and
// the shared-object card all show the same rows, so the row lives once here.

export type DiffFile = {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
};

/** A status as git's own letter, in one width so the paths line up; its word is the letter's title and what a screen reader says. */
const STATUS_MARK: Record<string, { letter: string; tone: string; word: string }> = {
  added: { letter: "A", tone: "text-sol-green", word: "Added" },
  removed: { letter: "D", tone: "text-sol-red", word: "Removed" },
  renamed: { letter: "R", tone: "text-sol-yellow", word: "Renamed" },
  modified: { letter: "M", tone: "text-sol-text-dim", word: "Modified" },
};

export function FileDiffView({ file }: { file: DiffFile }) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const mark = STATUS_MARK[file.status] ?? STATUS_MARK.modified!;

  return (
    <div className="border-t border-sol-border/30">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={(e) => {
          e.stopPropagation();
          setExpanded(!expanded);
        }}
        className="w-full px-3 py-2 flex items-center justify-between gap-3 hover:bg-sol-bg-alt/30 transition-colors text-left"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-4 shrink-0 text-center font-mono text-meta font-semibold ${mark.tone}`} title={t(mark.word)} data-file-status={file.status}>
            <span aria-hidden>{mark.letter}</span><span className="sr-only">{t(mark.word)}</span>
          </span>
          <span className="font-mono text-xs text-sol-text-secondary truncate" title={file.filename}>{file.filename}</span>
        </div>
        <div className="flex items-center gap-2 text-meta font-mono flex-shrink-0">
          {file.additions > 0 && <span className="text-sol-green">+{file.additions}</span>}
          {file.deletions > 0 && <span className="text-sol-red">−{file.deletions}</span>}
          <svg
            className={`w-3 h-3 text-sol-text-dim transition-transform ${expanded ? "rotate-180" : ""}`}
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          </svg>
        </div>
      </button>

      {expanded && (
        file.patch ? (
          <div className="px-1 pb-1">
            <FilePatchDiff patch={file.patch} fileName={file.filename} showLineNumbers maxLines={200} />
          </div>
        ) : (
          // A binary file, a pure rename, or a diff too large to have been read.
          <p className="px-3 pb-2 text-meta text-sol-text-dim" data-no-patch>{t("No diff to show")}</p>
        )
      )}
    </div>
  );
}

/** The changed-files section: a count header and one FileDiffView per file, or the empty note. */
export function FileDiffList({ files, emptyText, className = "" }: { files?: DiffFile[] | null; emptyText?: string; className?: string }) {
  if (!files || files.length === 0) {
    return emptyText ? <div className={`px-3 py-3 text-xs text-sol-text-dim text-center ${className}`}>{emptyText}</div> : null;
  }
  return (
    <div className={`divide-y divide-sol-border/30 ${className}`}>
      <div className="px-3 py-1.5 bg-sol-bg/20 text-meta text-sol-text-dim font-medium">Changed files ({files.length})</div>
      {files.map((file, idx) => (
        <FileDiffView key={idx} file={file} />
      ))}
    </div>
  );
}
