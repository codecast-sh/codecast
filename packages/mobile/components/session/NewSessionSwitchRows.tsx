// The launch switches at the end of the new-session sheet's settings group: Temporary, then No memory. Independent: either, both or
// none, and neither changes what the other asks for.
import { NewSessionTemporaryRow } from './NewSessionTemporaryRow';
import { NewSessionNoMemoryRow } from './NewSessionNoMemoryRow';
import type { LaunchSwitches } from './launchSwitches';
import type { NoMemoryMachine } from '@codecast/shared/contracts/noMemoryWords';

export function NewSessionSwitchRows({ launch, agentType, machine }: { launch: LaunchSwitches; agentType: string; machine?: NoMemoryMachine | null }) {
  return (
    <>
      <NewSessionTemporaryRow value={launch.temporary} onValueChange={launch.setTemporary} />
      <NewSessionNoMemoryRow value={launch.noMemory} onValueChange={launch.setNoMemory} agentType={agentType} machine={machine} />
    </>
  );
}
