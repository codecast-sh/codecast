"use client";
// The project a session works in, on its inbox card (session-projects.md SP1):
// put there, bound to its task or plan, or started by a session in it. Click
// it to filter the inbox to that project (alt excludes, shift adds), the same
// gestures its chip takes. Silent when the inbox already shows only it.
//
// The card reads `workProjectSig` (lib/workProjectSig) inside its one tracked subscription and
// hands the string down, so the pill costs no subscription of its own.
import { workProjectChipKey } from "../../store/workProjects";
import { WORK_PROJECT_SEP } from "../../lib/workProjectSig";
import { clickProjectChip } from "../../store/chipFilterClicks";
import { ProjectMark } from "./ProjectMark";
import { cn } from "../../lib/utils";

export function SessionWorkProject({ sig, className }: { sig: string; className?: string }) {
  if (!sig) return null;
  const [pid, color, title, icon] = sig.split(WORK_PROJECT_SEP);
  return (
    <>
      <span aria-hidden className="flex-shrink-0 text-meta text-sol-text-dim/50">·</span>
      <button
        type="button"
        data-session-work-project={pid}
        title={`In ${title}. Click to show only this project's sessions`}
        onClick={(e) => { e.stopPropagation(); clickProjectChip(workProjectChipKey(pid), null, e.altKey, e.shiftKey); }}
        className={cn("inline-flex min-w-0 max-w-[12rem] items-center gap-1 -m-0.5 p-0.5 rounded-sm text-meta font-medium text-sol-text-muted transition-colors hover:bg-sol-bg-highlight/60 hover:text-sol-text", className)}
      >
        <ProjectMark icon={icon} color={color} title={title} />
        <span className="truncate">{title}</span>
      </button>
    </>
  );
}
