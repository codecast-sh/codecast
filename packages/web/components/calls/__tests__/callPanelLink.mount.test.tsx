import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// /call-panel takes a call over by itself only in the window the desktop shell
// opened for that call. Anywhere else the address is a link somebody followed:
// it names a room, and joining it is the reader's press, with the microphone
// and the camera off whatever the link says.

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://codecast.sh/call-panel?room=dm:a:b&mic=1&cam=1&scribe=1",
});
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const takeOverCall = mock(async (_opts: unknown) => {});
const realManager = { ...(await import("../../../lib/calls/callManager")) };
mock.module("../../../lib/calls/callManager", () => ({ ...realManager, takeOverCall }));
let shellWindow = false;
const realDesktop = { ...(await import("../../../lib/desktop")) };
mock.module("../../../lib/desktop", () => ({
  ...realDesktop,
  isCallPanelWindow: () => shellWindow,
  isVoiceHost: () => false,
}));
const realStage = { ...(await import("../CallStage")) };
mock.module("../CallStage", () => ({ ...realStage, CallStage: () => <div data-stage /> }));

const { createRoot } = await import("react-dom/client");
const { CallPanel } = await import("../CallPanel");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});
beforeEach(() => takeOverCall.mockClear());

async function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<CallPanel />));
  return { container, unmount: () => act(async () => root.unmount()) };
}

test("a link to a call joins nothing until the reader presses Join, and then muted", async () => {
  shellWindow = false;
  const { container, unmount } = await mount();
  expect(takeOverCall).not.toHaveBeenCalled();
  expect(container.querySelector("[data-stage]")).toBeNull();

  const join = [...container.querySelectorAll("button")].find((b) => b.textContent === "Join");
  expect(join).toBeDefined();
  await act(async () => join!.click());
  expect(takeOverCall).toHaveBeenCalledTimes(1);
  expect(takeOverCall.mock.calls[0]![0]).toEqual({ roomKey: "dm:a:b", mic: false, camera: false, scribe: false });
  expect(container.querySelector("[data-stage]")).not.toBeNull();
  await unmount();
});

test("the shell's own call window still takes the call over as it was", async () => {
  shellWindow = true;
  const { unmount } = await mount();
  expect(takeOverCall).toHaveBeenCalledTimes(1);
  expect(takeOverCall.mock.calls[0]![0]).toEqual({ roomKey: "dm:a:b", mic: true, camera: true, scribe: true });
  await unmount();
});
