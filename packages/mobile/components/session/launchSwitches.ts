// The new-session sheet's launch switches that ride the create: Temporary and No memory, independent of each other (either, both or
// none). Held together so the sheet (a file at its line cap) holds one value for them, and the create reads one function.
import { useState } from 'react';
import { markWhenCreated } from '@codecast/web/store/temporarySlice';
import { startSharing } from './temporaryStart';

export type LaunchSwitches = { temporary: boolean; setTemporary: (on: boolean) => void; noMemory: boolean; setNoMemory: (on: boolean) => void };

export function useLaunchSwitches(): LaunchSwitches {
  const [temporary, setTemporary] = useState(false);
  const [noMemory, setNoMemory] = useState(false);
  return { temporary, setTemporary, noMemory, setNoMemory };
}

/** What the create carries for these switches: who sees the session (Temporary makes it private, `startSharing`) and, for No memory,
 *  `no_memory` and nothing about who sees it. */
export function launchSwitchArgs(launch: Pick<LaunchSwitches, 'temporary' | 'noMemory'>, shareSummary: boolean) {
  return { ...startSharing(launch.temporary, shareSummary), ...(launch.noMemory ? { no_memory: true as const } : {}) };
}

/** The create's promise, marked temporary once it has an id when the Temporary switch is on (`markWhenCreated`, behavior-tested in the store). */
export function markedWhenCreated(launch: Pick<LaunchSwitches, 'temporary'>, store: Parameters<typeof markWhenCreated>[0], stubId: string, made: Promise<string>): Promise<string> {
  return launch.temporary ? markWhenCreated(store, stubId, made) : made;
}
