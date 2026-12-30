// What covers the conversation screen takes its voice with it. The Stop pill
// sits in the screen's flow, and anything drawn over the screen hides it, so a
// voice nobody can stop would go on. Three kinds of cover, and how each ends it:
//
// - A React Native Modal (a full-screen code block or plan, the expanded message
//   box, Select text, New session, a comment, the "..." menu, the image viewer,
//   the message navigator, a sheet): it takes every press, so every Modal goes
//   through components/CoverModal, which calls useReadAloudCover(visible).
//   lib/readAloud/modalGuard.test.ts fails on a file that draws Modal itself.
// - The app's own popups (components/PopupHost): they stop the voice too, except
//   the reply's menu that holds Stop for the reply being read (popupKeepsVoice).
// - The session drawer, which is no Modal and slides the screen aside: it calls
//   the hook itself.
// - The in-app browser (openInAppBrowser, lib/links), the system share sheet
//   (lib/shareLink) and the document viewer (lib/fileViewerConfig): drawn by the
//   system over the whole screen, so the function that opens each calls
//   stopReadAloudForCover, or raiseReadAloudCover, which also counts it.
//
// A screen pushed over the conversation (every route is in the root stack, the
// full-screen modals among them) blurs it: ReadAloudRuntime stops the voice of
// a screen that is not focused.
//
// The screen's runtime binds the stopper while it is mounted, so the covers pull
// in nothing of the player.
//
// A cover also counts while it is up (readAloudCovered): a new reply is not read
// aloud under one, since nothing in reach could stop it. The hook counts
// itself, and a cover with no hook is held with coverWhile or
// raiseReadAloudCover for as long as the system view is open.
import { useEffect } from 'react';

/** One for each conversation screen that is mounted, the newest last: screens stack, and the one under it is bound again when the top one goes. */
const stoppers: Array<{ stop: () => void }> = [];

/** The conversation screen's runtime hands over the way to stop its voice. */
export function bindReadAloudCover(stop: () => void): () => void {
  const bound = { stop };
  stoppers.push(bound);
  return () => {
    const at = stoppers.indexOf(bound);
    if (at >= 0) stoppers.splice(at, 1);
  };
}

/** Something is about to be drawn over the screen that no Modal or popup of ours draws (the in-app browser, the system share sheet, the document viewer): the voice stops. */
export function stopReadAloudForCover(): void {
  stoppers[stoppers.length - 1]?.stop();
}

/** How many covers are up now, and who asks again when that changes. */
let covers = 0;
const listeners = new Set<() => void>();
function moveCovers(by: number): void {
  covers = Math.max(0, covers + by);
  for (const fn of [...listeners]) fn();
}

/** Whether anything is drawn over the conversation screen now. */
export function readAloudCovered(): boolean {
  return covers > 0;
}

export function subscribeReadAloudCover(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** A cover the system draws (the in-app browser, the share sheet) is up until `closed` settles. */
export function coverWhile(closed: Promise<unknown>): void {
  moveCovers(1);
  const down = () => moveCovers(-1);
  closed.then(down, down);
}

/** A cover comes up now: the voice stops, and none starts by itself until the function this returns is called. */
export function raiseReadAloudCover(): () => void {
  stopReadAloudForCover();
  moveCovers(1);
  let up = true;
  return () => {
    if (!up) return;
    up = false;
    moveCovers(-1);
  };
}

/** While `covered` is true, the voice is stopped: it stops as the cover comes up, and a reply that finishes under it is not read. */
export function useReadAloudCover(covered: boolean): void {
  useEffect(() => {
    if (!covered) return;
    return raiseReadAloudCover();
  }, [covered]);
}
