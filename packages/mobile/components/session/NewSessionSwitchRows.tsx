// The launch switches at the end of the new-session sheet's settings group: Temporary, then No memory. Independent: either, both or
// none, and neither changes what the other asks for.
import { NewSessionTemporaryRow } from './NewSessionTemporaryRow';
import { NewSessionNoMemoryRow } from './NewSessionNoMemoryRow';
import type { LaunchSwitches } from './launchSwitches';

export function NewSessionSwitchRows({ launch, agentType, deviceId }: { launch: LaunchSwitches; agentType: string; deviceId?: string | null }) {
  return (
    <>
      <NewSessionTemporaryRow value={launch.temporary} onValueChange={launch.setTemporary} />
      <NewSessionNoMemoryRow value={launch.noMemory} onValueChange={launch.setNoMemory} agentType={agentType} deviceId={deviceId} />
    </>
  );
}
