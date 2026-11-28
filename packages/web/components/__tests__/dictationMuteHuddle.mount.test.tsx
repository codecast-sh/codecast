import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { flush, freshDictationHarness, mountComposer, toastActions, toasts, type FakeHost } from "./fixtures/dictationComposer";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";
import { DICTATION_CALL_BUSY } from "../../lib/dictation/host";

// ct-103253: with a live, unmuted huddle, Dictate is refused and the mic
// relabels itself "A huddle is using the mic". That refusal must offer a way
// out: something labelled as muting the huddle which, pressed, mutes it (the
// call's setMuted) and starts dictation. Nothing mutes the call unasked.
// Run: bun test components/__tests__/dictationMuteHuddle.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

let host: FakeHost;
beforeEach(() => {
  host = freshDictationHarness();
  toasts.length = 0;
  toastActions.length = 0;
});
afterEach(() => {
  delete w.__dictationTestHost;
});

/** Every control on offer after the refusal that says it mutes: a button in
 *  the composer (by its accessible name or text) or an action on the toast. */
function muteActions(container: HTMLElement): { label: string; press: () => Promise<void> }[] {
  const found: { label: string; press: () => Promise<void> }[] = [];
  for (const b of Array.from(container.querySelectorAll("button"))) {
    const label = `${b.getAttribute("aria-label") ?? ""} ${b.getAttribute("title") ?? ""} ${b.textContent ?? ""}`;
    if (/\bmute/i.test(label)) found.push({ label: label.trim(), press: async () => { await act(async () => { b.click(); }); await flush(); } });
  }
  for (const a of toastActions) {
    if (/\bmute/i.test(a.label)) found.push({ label: a.label, press: async () => { await act(async () => { await a.onClick(); }); await flush(); } });
  }
  return found;
}

test("a refusal for a live, unmuted huddle offers to mute it, and pressing that mutes the huddle and starts dictation", async () => {
  const before = useInboxStore.getState().call;
  try {
    useInboxStore.setState({ call: { ...before, phase: "connected", roomKey: "room_1", muted: false } } as any);
    const c = await mountComposer();
    await c.press("Dictate");
    // The first press still refuses, and mutes nothing on its own.
    expect(host.events).toBeNull();
    expect(toasts).toEqual([`error: ${DICTATION_CALL_BUSY}`]);
    expect(useInboxStore.getState().call.muted).toBe(false);

    // The way out: something that says it mutes the huddle.
    const actions = muteActions(c.container);
    expect(actions.map((a) => a.label).length).toBeGreaterThan(0);

    await actions[0]!.press();
    await flush();
    expect(useInboxStore.getState().call.muted).toBe(true);
    expect(host.events).not.toBeNull();
    expect(c.button("Cancel dictation")).not.toBeNull();
    await c.key("Escape");
    await c.unmount();
  } finally {
    useInboxStore.setState({ call: before } as any);
  }
});
