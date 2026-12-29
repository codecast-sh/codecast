import { create } from 'zustand';
import { HOSTED_FILE_REFUSAL, HOSTED_IMAGE_REFUSAL } from '@codecast/shared/contracts/assistant';
import type { SessionStart } from '@codecast/web/store/composeSlice';

// The new session sheet is one per app (ComposeHost in
// components/session/NewSessionSheet, at the root), so any screen opens it:
// the tab bar's New, a session's header, a starter, an image shared to the app
// (lib/shareInbox). `seed` is words to start the box with and `images` local
// files to start it with attached; `start` and `task` what the session is
// linked to at creation (a priority, the SessionStart web's
// composer carries, and a task, web's linkedTask); `opens` counts openings,
// so the host can start each one
// fresh.
export type ComposeImage = { uri: string; mime: string };
export type ComposeTask = { _id: string; short_id: string; title?: string; status?: string };
type ComposeState = { open: boolean; seed: string | null; images: ComposeImage[]; start: SessionStart | null; task: ComposeTask | null; opens: number };

export const useCompose = create<ComposeState>(() => ({ open: false, seed: null, images: [], start: null, task: null, opens: 0 }));

/** The agent a sheet opens on. The hosted assistant takes no images, so a
 *  sheet that opens with some starts on the first of `options` that does; with no
 *  such agent it stays on the assistant, and the sheet says so. */
export function openingAgent<Id extends string>(defaultAgent: Id, options: ReadonlyArray<{ id: Id; hosted?: boolean }>, withImages: boolean): Id {
  if (!withImages || !options.some((o) => o.id === defaultAgent && o.hosted)) return defaultAgent;
  return options.find((o) => !o.hosted)?.id ?? defaultAgent;
}

/** Why the hosted assistant can't take what is attached, a pick still being
 *  readied included, or null when nothing is. */
export function hostedAttachmentRefusal(attached: { selectedImages: readonly unknown[]; files: readonly unknown[]; preparing: readonly unknown[] }): string | null {
  if (attached.selectedImages.length > 0) return HOSTED_IMAGE_REFUSAL;
  if (attached.files.length > 0 || attached.preparing.length > 0) return HOSTED_FILE_REFUSAL;
  return null;
}

let landingFloor: ReturnType<typeof setTimeout> | null = null;

export function openCompose(seed: string | null = null, images: ComposeImage[] = [], start: SessionStart | null = null, task: ComposeTask | null = null) {
  useCompose.setState((s) => ({ open: true, seed, images, start, task, opens: s.opens + 1 }));
}

/**
 * What the sheet's create adds for a session born linked (createSession's
 * own args, as web's createSessionFromStub sends them): the priority, and
 * the task as its linked object.
 */
export function linkedCreateArgs(start: SessionStart | null, task: ComposeTask | null): SessionStart & { linked_object?: { type: 'task'; id: string } } {
  return { ...(start ?? {}), ...(task ? { linked_object: { type: 'task' as const, id: task._id }, task_start: true } : {}) };
}

export function closeCompose() {
  if (landingFloor) clearTimeout(landingFloor);
  landingFloor = null;
  useCompose.setState({ open: false });
}

/** A session was started from the sheet and is being pushed under it. The
 *  session screen closes the sheet from its first render (sessionLanded), so
 *  the sheet slides off the new session rather than the screen it was opened
 *  over; the floor closes it anyway should that render never come. */
export function awaitSessionLanding() {
  if (landingFloor) clearTimeout(landingFloor);
  landingFloor = setTimeout(closeCompose, 1500);
}

export function sessionLanded() {
  if (useCompose.getState().open) closeCompose();
}
