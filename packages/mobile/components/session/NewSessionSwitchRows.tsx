// The launch switches at the end of the new-session sheet's settings group: Temporary, then No memory. Independent: either, both or
// none, and neither changes what the other asks for.
import { NewSessionTemporaryRow } from './NewSessionTemporaryRow';
import { NewSessionNoMemoryRow } from './NewSessionNoMemoryRow';
import type { ReactNode } from 'react';
import type { LaunchSwitches } from './launchSwitches';

export function NewSessionSwitchRows({ launch, agentType, deviceId }: { launch: LaunchSwitches; agentType: string; deviceId?: string | null }) {
  return (
    <>
      <NewSessionTemporaryRow value={launch.temporary} onValueChange={launch.setTemporary} />
      <NewSessionNoMemoryRow value={launch.noMemory} onValueChange={launch.setNoMemory} agentType={agentType} deviceId={deviceId} />
    </>
  );
}

/** The sheet's Context row, absent while No memory is on: the daemon gives such a session no recent sessions at all (no-memory.md NM5),
 *  so a "Context" setting would promise what does not happen. The person's earlier pick stays in the sheet's state and is back when the
 *  switch goes off. */
export function ContextRowSlot({ launch, children }: { launch: Pick<LaunchSwitches, 'noMemory'>; children: ReactNode }) {
  return launch.noMemory ? null : <>{children}</>;
}
