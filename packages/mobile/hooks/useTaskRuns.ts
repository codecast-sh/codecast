// Every run on one task (the web's useCauseRuns, which sits in a web component
// file the phone cannot import): fed by the runs feed for that task, read from
// the store's workflowRuns, newest first.

import { useMemo } from 'react';
import { useSyncRuns } from '@codecast/web/hooks/useSyncRuns';
import { useWorkflowRuns } from '@codecast/web/hooks/useSyncWorkflows';

export function useTaskRuns<R = any>(taskId: string | null | undefined): R[] {
  useSyncRuns(taskId ? { task_id: taskId, limit: 20 } : {}, !!taskId);
  const where = useMemo(() => (r: any) => !!taskId && r.task_id === taskId, [taskId]);
  return useWorkflowRuns(where) as R[];
}
