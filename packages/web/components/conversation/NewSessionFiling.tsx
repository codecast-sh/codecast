"use client";

// Where a new session is filed: its label, and whether it starts a project of its own (session-projects.md SP4). One menu in
// the composer foot, a bare tag until something is picked. A session already started inside a project starts none, and a
// person with no labels is offered none; with neither, nothing is drawn.
import { useMemo } from "react";
import { ChevronDown, Tag } from "lucide-react";
import { convBucketMap, isConvexId, useInboxStore, type BucketItem } from "../../store/inboxStore";
import { withoutUndo } from "../../store/undoStack";
import { getLabelColor } from "../../lib/labelColors";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useT } from "../../hooks/useI18n";
import { FOOT_PICK } from "../ModelEffortPicker";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { useNewProjectInfo } from "../../hooks/useLaunchModes";
import { LaunchModeItem } from "./launchModes";

/** The session's label, filing a pre-warmed blank under the focused label chip on the way. */
function useNewSessionLabel(convId: string): { offered: boolean; assigned: BucketItem | null } {
  const buckets = useInboxStore((st) => st.buckets);
  const bucketAssignments = useInboxStore((st) => st.bucketAssignments);
  // Auto-filing applies only to an INCLUDE label chip: an excluded label must never claim new blanks.
  const activeBucketFilter = useInboxStore((st) => (st.bucketFilterExclude ? null : st.activeBucketFilter));
  const offered = useMemo(() => (Object.values(buckets) as BucketItem[]).some((b) => !b.archived_at), [buckets]);
  const assigned = useMemo(() => {
    const bucketId = convBucketMap(bucketAssignments)[convId];
    return bucketId ? (buckets[bucketId] ?? null) : null;
  }, [bucketAssignments, buckets, convId]);

  // A pre-warmed blank opened while a label chip is focused files itself there (the create-time stamp in
  // beginOptimisticSession covers fresh creates; this covers blanks that existed before the filter was set).
  useWatchEffect(() => {
    if (!activeBucketFilter || assigned) return;
    const store = useInboxStore.getState();
    const real = store.getConvexId(convId) ?? convId;
    if (!isConvexId(real)) return;
    if (Object.values(store.bucketAssignments).some((row) => row.conversation_id === real)) return;
    withoutUndo(() => store.assignSessionToBucket(real, activeBucketFilter));
  }, [convId, activeBucketFilter, assigned]);
  return { offered, assigned };
}

export function NewSessionFiling({ conversationId }: { conversationId: string }) {
  const t = useT();
  const { offered, assigned } = useNewSessionLabel(conversationId);
  const startsProject = useInboxStore((st) => !!st.sessions[conversationId]?._newProject);
  const inProject = useInboxStore((st) => !!st.sessions[conversationId]?.project_id);
  const project = useNewProjectInfo();
  const projectOffered = !isConvexId(conversationId) && !inProject;
  if (!offered && !projectOffered) return null;

  // The palette's own picker, which the Ctrl+Shift+M chord opens too.
  const openPicker = () => {
    const store = useInboxStore.getState();
    const session = store.sessions[conversationId];
    if (session) store.openPalette({ targets: [session], targetType: "session", mode: "bucket" });
  };
  const color = assigned ? getLabelColor(assigned.name) : null;
  const on = startsProject && projectOffered;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={FOOT_PICK} aria-label={t("Label and project")} title={assigned || on ? undefined : t("Label and project")} data-new-session-filing>
          {assigned && color && <><span className={`h-1.5 w-1.5 rounded-[2px] ${color.dot}`} /><span className={color.text}>{assigned.name}</span></>}
          {on && <span className={`inline-flex items-center gap-1.5 ${project.tone}`}><project.Icon className="h-3.5 w-3.5" />{project.label}</span>}
          {assigned || on ? <ChevronDown className="h-3 w-3 opacity-50" /> : <Tag className="h-3.5 w-3.5" />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[15rem]">
        {offered && (
          <DropdownMenuItem onSelect={openPicker} className="flex items-center gap-2 text-xs" data-filing-label>
            <span className="w-3" /><Tag className="h-3.5 w-3.5 text-sol-text-dim" />{t("Label")}
            {assigned && color && <span className={`ml-auto pl-3 text-meta ${color.text}`}>{assigned.name}</span>}
          </DropdownMenuItem>
        )}
        {projectOffered && <LaunchModeItem id="project" info={project} on={on} onToggle={() => useInboxStore.getState().setSessionNewProject(conversationId, !on)} />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
