"use client";
// The project page scopes the inbox beside it to the project
// (session-projects.md SP5): while the page is open the inbox carries the
// project's own chip, so the panel lists this project's sessions and nothing
// else. Leaving the page hands back the view the inbox had before, unless the
// person changed the chip meanwhile; then their pick stays. The chip in the
// panel is the control: its × shows everything again. The scope is never saved
// as the person's filter (setRailPageScope): a reload here restores, and
// leaving then hands back, the filter from before the page.
import { useLayoutEffect } from "react";
import { chipBucketFilters, chipProjectFilters, useInboxStore } from "../../store/inboxStore";
import { workProjectChipKey } from "../../store/workProjects";
import { withApplyingViewHistory } from "../../lib/inboxViewHistory";
import { setRailPageScope } from "../../store/railFilterPersist";

export function useProjectInboxScope(projectId: string | undefined) {
  useLayoutEffect(() => {
    if (!projectId) return;
    const key = workProjectChipKey(projectId);
    const s = useInboxStore.getState();
    const prev = { labels: chipBucketFilters(s), projects: chipProjectFilters(s) };
    // Whether the whole filter is just this project, included.
    const scoped = (st: typeof s) => !st.activeBucketFilter && st.activeProjectFilter === key && !st.projectFilterExclude && !(st.extraProjectFilters?.length);
    if (scoped(s)) return;
    setRailPageScope({ imposed: scoped as (st: unknown) => boolean, underneath: prev });
    // The page's own scope, not a step the person took: no back-button entry.
    withApplyingViewHistory(() => s.setActiveProjectFilter(key, null));
    return () => {
      const now = useInboxStore.getState();
      if (scoped(now)) withApplyingViewHistory(() => now.setChipFilter(prev.labels, prev.projects));
      setRailPageScope(null);
    };
  }, [projectId]);
}
