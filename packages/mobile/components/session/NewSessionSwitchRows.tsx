// The launch modes of the new-session sheet's settings group, as on the web: Ephemeral is a switch of its own (the sheet has no menu of
// who sees a session), and Isolated is the last step of Context, which says what the session starts knowing. Independent: either, both
// or none.
import type { ReactNode } from 'react';
import { NewSessionTemporaryRow } from './NewSessionTemporaryRow';
import { NewSessionIsolatedNote } from './NewSessionIsolatedNote';
import type { LaunchSwitches } from './launchSwitches';

/** The Context sheet's last step. Not a mode of its own on the wire: it asks for a session without memory (`no_memory`). */
export const ISOLATED_STEP = { key: 'isolated', label: 'Isolated', title: 'Reads no other session, and no later one reads it' } as const;

/** The step the Context row shows, and what a pick does: Isolated turns the flag on and keeps the earlier mode, which is back when any
 *  other step is picked. */
export function contextStep<K extends string>(launch: Pick<LaunchSwitches, 'noMemory' | 'setNoMemory'>, mode: K, setMode: (k: K) => void) {
  return {
    selected: launch.noMemory ? ISOLATED_STEP.key : mode,
    pick: (key: string) => {
      const isolated = key === ISOLATED_STEP.key;
      launch.setNoMemory(isolated);
      if (!isolated) setMode(key as K);
    },
  };
}

export function NewSessionSwitchRows({ launch, agentType, deviceId, context }: { launch: LaunchSwitches; agentType: string; deviceId?: string | null; context?: ReactNode }) {
  return (
    <>
      {context}
      {launch.noMemory ? <NewSessionIsolatedNote agentType={agentType} deviceId={deviceId} /> : null}
      <NewSessionTemporaryRow value={launch.temporary} onValueChange={launch.setTemporary} />
    </>
  );
}
