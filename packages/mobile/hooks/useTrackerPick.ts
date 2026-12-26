import { useCallback, useState } from 'react';
import { useTrackerPlaceReset } from '@codecast/web/hooks/useTrackerPlaceReset';
import type { TrackerPick } from '@/hooks/useTrackerMenu';

/** The Tasks list's Tracker pick. Switching workspace keeps the tracker and drops the place (web's rule, useTrackerPlaceReset). */
export function useTrackerPick(workspaceKey: string | null) {
  const [pick, setPick] = useState<TrackerPick>({ filter: '', scope: '' });
  useTrackerPlaceReset(workspaceKey, useCallback(() => setPick((p) => (p.scope ? { ...p, scope: '' } : p)), []));
  return [pick, setPick] as const;
}
