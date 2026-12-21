// The inbox's priority tags and Priority sort (web's): in every view a row
// filed under one of the viewer's priorities says its rank and title, read off
// the viewer's ranks (one subscription, fed while any workspace has priorities
// on). While Priority is the sort, every group orders by that priority, and
// every workspace's priorities are fed with the same call as the Priorities
// list, polled (web's hooks/usePriorityFeeds: a live list re-runs on every
// streamed message), so a move re-sorts at once from the store and neither
// snapshot drops the other's workspaces; resolveInboxArrange allows it only
// in a workspace with them on.
import { useMemo } from 'react';
import { AppState } from 'react-native';
import { api } from '@codecast/convex/convex/_generated/api';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { prioritiesAnywhere } from '@codecast/web/store/priorityOrder';
import { useSyncCollection } from '@codecast/web/hooks/useSyncCollection';
import { usePollPriorities, type FocusSource } from '@codecast/web/hooks/usePriorityFeeds';
import { priorityInboxSig, priorityInboxView, type PriorityInboxView } from '@/lib/inboxPriorities';

/** The app coming back to the foreground reads the list again. */
export const appForeground: FocusSource = (poll) => {
  const sub = AppState.addEventListener('change', (state) => { if (state === 'active') poll(); });
  return () => sub.remove();
};

/** The rows' priority labels while any workspace has priorities on, and the
 *  standing the Priority sort orders by while it is the sort (`sorts`); else null. */
export function useInboxPriorityView(sorts: boolean): PriorityInboxView | null {
  const on = useInboxStore(prioritiesAnywhere);
  // The same call as the Priorities list, so neither one's snapshot drops the other's workspaces; skipped while that screen's live feeder runs.
  usePollPriorities(sorts, appForeground);
  // The viewer's ranks and titles in every workspace.
  useSyncCollection('priorityRanks', (api as any).priorityRanks.mine, on ? {} : 'skip');
  const sig = useInboxStore((s) => (on ? priorityInboxSig(s) : ''));
  return useMemo(() => (sig ? priorityInboxView(useInboxStore.getState(), sorts) : null), [sig, sorts]);
}
