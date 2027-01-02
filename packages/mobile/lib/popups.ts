import type { ComponentProps, ReactNode } from 'react';
import type Feather from '@expo/vector-icons/Feather';
import { create } from 'zustand';

// The app's own popups, drawn by components/PopupHost at the root in place of
// the system's Alert, Alert.prompt and ActionSheetIOS, so every menu, confirm
// and notice wears the app's theme and type. Four kinds:
//
//   showActionSheet  a menu of choices, sliding up from the bottom
//   appAlert         a dialog: a title, a message, and its buttons
//   appPrompt        a dialog with a text field
//   appPickDate      a dialog with a month calendar and time chips
//
// appAlert keeps Alert.alert's shape (title, message, buttons with text, style
// and onPress), so a call reads the same as before. One popup shows at a time;
// one asked for while another is up waits its turn. No React Native in here,
// so bun tests it directly (lib/popups.test.ts).

export type SheetItem = {
  label: string;
  /** A short line under the label: what choosing it does. */
  detail?: string;
  /** A Feather glyph before the label. Give every row of a sheet one, or none. */
  icon?: ComponentProps<typeof Feather>['name'];
  /** A drawn mark in the glyph's place, for a choice that has its own. */
  mark?: ReactNode;
  onPress: () => void;
  /** Renders a check beside the label: the current pick in a picker sheet. */
  selected?: boolean;
  destructive?: boolean;
  /** This row stops the voice that is reading: a popup that holds it leaves the voice going. */
  stopsReading?: boolean;
};

export type AlertButton = {
  text: string;
  onPress?: () => void;
  style?: 'default' | 'cancel' | 'destructive';
};

export type Popup =
  | {
      kind: 'sheet';
      title?: string;
      items: SheetItem[];
      onCancel?: () => void;
      /** Set on a sheet that picks several: a tap runs at once, the sheet stays
       *  up and draws these rows again, and Done takes it down. */
      redraw?: () => SheetItem[];
      /** Set with `redraw`: the sheet calls it while it is on screen, and the
       *  `redraw` it hands over draws the rows again when what they show changed. */
      subscribe?: (redraw: () => void) => () => void;
    }
  | { kind: 'alert'; title: string; message?: string; buttons: AlertButton[] }
  | {
      kind: 'prompt';
      title: string;
      message?: string;
      placeholder?: string;
      defaultValue?: string;
      confirm: string;
      destructive?: boolean;
      /** Whether the confirm can be pressed yet; by default, once anything is typed. */
      accepts?: (text: string) => boolean;
      /** What the keyboard is set up for: an address, or a code or word in capitals. By default, plain text. */
      input?: 'email' | 'capitals';
      /** It can be confirmed with nothing typed. */
      optional?: boolean;
      onSubmit: (text: string) => void;
    }
  | { kind: 'date'; title: string; onPick: (until: number) => void };

/** Whether a popup leaves the voice of a read-aloud going: only the menu that holds its Stop does. Any other popup takes every press, so the Stop pill under it is out of reach. */
export function popupKeepsVoice(popup: Popup): boolean {
  return popup.kind === 'sheet' && popup.items.some((i) => i.stopsReading);
}

type Shown = Popup & { id: number };

/** `held` while the app lock is up (components/BiometricGate): nothing shows,
 *  and the queue waits for the unlock. On Android a popup is a window of its
 *  own, above the lock, so a shown one would be pressable without unlocking. */
export const usePopups = create<{ queue: Shown[]; held: boolean }>(() => ({ queue: [], held: false }));

/** The popup on screen now: the head of the queue, unless the lock holds it. */
export const shownPopup = (s: { queue: Shown[]; held: boolean }): Shown | undefined => (s.held ? undefined : s.queue[0]);

/** Set by the lock as it comes up and goes down; a held popup shows on unlock. */
export function holdPopups(held: boolean) {
  if (usePopups.getState().held !== held) usePopups.setState({ held });
}

let seq = 0;
function push(p: Popup) {
  seq += 1;
  const shown = { ...p, id: seq } as Shown;
  usePopups.setState((s) => ({ queue: [...s.queue, shown] }));
}

/** Take the popup `id` down. Its action, if any, runs after it has gone, so a
 *  popup an action opens queues behind nothing. */
export function closePopup(id: number, then?: () => void) {
  usePopups.setState((s) => ({ queue: s.queue.filter((p) => p.id !== id) }));
  then?.();
}

/** A menu of choices. Cancel is drawn by the sheet, so callers list only real choices. */
export function showActionSheet(title: string | undefined, items: SheetItem[], opts?: { onCancel?: () => void }) {
  push({ kind: 'sheet', title, items, onCancel: opts?.onCancel });
}

/** A menu that picks several. A tap acts at once and `items` is read again for
 *  the new checks; the sheet stays until Done, a tap outside or a drag down.
 *  `subscribe`, when given, runs while the sheet is mounted (and is undone when
 *  it goes), so rows that change under it are drawn again without a tap. */
export function showPickSheet(title: string | undefined, items: () => SheetItem[], subscribe?: (redraw: () => void) => () => void) {
  push({ kind: 'sheet', title, items: items(), redraw: items, subscribe });
}

/** A dialog. With no buttons it is a notice with one OK. */
export function appAlert(title: string, message?: string, buttons?: AlertButton[]) {
  push({ kind: 'alert', title, message, buttons: buttons?.length ? buttons : [{ text: 'OK' }] });
}

/** A dialog with a text field; `onSubmit` gets what was typed. */
export function appPrompt(
  title: string,
  opts: {
    message?: string; placeholder?: string; defaultValue?: string; confirm?: string; destructive?: boolean;
    accepts?: (text: string) => boolean; optional?: boolean; input?: 'email' | 'capitals'; onSubmit: (text: string) => void;
  },
) {
  push({ ...opts, kind: 'prompt', title, confirm: opts.confirm ?? 'OK' });
}

/** A dialog that picks a day on a month calendar and an optional time; `onPick` gets the wake time (a day alone wakes at 9 AM). */
export function appPickDate(title: string, onPick: (until: number) => void) {
  push({ kind: 'date', title, onPick });
}

/** What a tap outside the popup does: a sheet cancels, a dialog runs its
 *  cancel button, a lone button acts as its OK, and a dialog that makes the
 *  person pick between real actions stays up. */
export function outsideTap(p: Popup): { close: boolean; run?: () => void } {
  if (p.kind === 'sheet') return { close: true, run: p.onCancel };
  if (p.kind === 'prompt' || p.kind === 'date') return { close: true };
  const cancel = p.buttons.find((b) => b.style === 'cancel');
  if (cancel) return { close: true, run: cancel.onPress };
  if (p.buttons.length === 1) return { close: true, run: p.buttons[0].onPress };
  return { close: false };
}

/** A dialog's buttons in the order drawn: cancel first (left), the rest after. */
export function orderedButtons(buttons: AlertButton[]): AlertButton[] {
  return [...buttons.filter((b) => b.style === 'cancel'), ...buttons.filter((b) => b.style !== 'cancel')];
}
