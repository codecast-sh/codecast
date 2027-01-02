// What was done for a task, under its status: the code changes made for it, then its flow runs that no change holds. On
// a server with no change records, the flow its run goes through, every station one tap away.
import { FlowContext } from '@/components/flow/FlowContext';
import { Spacing } from '@/constants/Theme';
import type { useTaskChangeView } from '@codecast/web/hooks/useTaskChangeView';
import { LinkedChanges } from './ChangeObjectRow';
import { LooseRuns } from './LooseRuns';

export function TaskChanges({ view, runId }: { view: ReturnType<typeof useTaskChangeView>; runId?: string | null }) {
  return (
    <>
      {!view.replaces && runId ? <FlowContext runId={runId} style={{ marginBottom: Spacing.md }} /> : null}
      <LinkedChanges changes={view.changes} pending={view.pending} />
      {view.replaces ? <LooseRuns runs={view.looseRuns} /> : null}
    </>
  );
}
