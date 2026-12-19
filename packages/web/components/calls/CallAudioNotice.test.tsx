import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const presses: string[] = [];
const real = { ...(await import("../../lib/calls/callManager")) };
mock.module("../../lib/calls/callManager", () => ({
  ...real,
  repairCallMic: async () => void presses.push("mic"),
  repairCallAudio: async () => void presses.push("audio"),
  startCallAudio: async () => void presses.push("start"),
}));
const { CallAudioNotice } = await import("./CallAudioNotice");
const { useInboxStore } = await import("../../store/inboxStore");

const roster = [{ user_id: "u2", user_name: "Cam Doe" }];

test("a speaker whose open microphone is not leaving is told so, and the press repairs it", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => useInboxStore.getState().setCallState({ phase: "connected", muted: false, micNotSent: true, unheard: ["u2"] }));
  act(() => root.render(<CallAudioNotice roster={roster} />));
  // Their own voice comes before anyone else's: it is the one only they can fix.
  expect(host.textContent).toBe("your mic isn't reaching anyone· fix");
  act(() => host.querySelector("button")!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
  expect(presses).toEqual(["mic"]);

  // Muted is a choice, not a fault; the listeners' notice shows again.
  act(() => useInboxStore.getState().setCallState({ muted: true }));
  expect(host.textContent).toBe("no sound from Cam· fix");
  // A voice whose packets stopped is named, with nothing to press: only the
  // speaker's side can fix it.
  act(() => useInboxStore.getState().setCallState({ micNotSent: false, unheard: [], notArriving: ["u2"] }));
  expect(host.textContent).toBe("Cam's mic isn't reaching the call");
  expect(host.querySelector("button")).toBeNull();
  act(() => useInboxStore.getState().setCallState({ notArriving: [] }));
  expect(host.textContent).toBe("");
  act(() => root.unmount());
});
