import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { ParticipantTile } from "../../lib/calls/callMedia";
import { markSharesSeen } from "../../lib/calls/shareNotice";
import { ShareNoticeChip } from "./ShareNoticeChip";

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

const screen = (identity: string, name: string, isLocal: boolean, sid: string) =>
  ({ key: `${identity}:screen:${sid}`, identity, name, isLocal, kind: "screen", track: {} as any }) as ParticipantTile;

function mount() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let opens = 0;
  const render = (tiles: ParticipantTile[]) => act(() => root.render(<ShareNoticeChip tiles={tiles} onOpen={() => opens++} />));
  return { host, render, opens: () => opens, unmount: () => act(() => root.unmount()) };
}
const click = (el: Element | null) => act(() => el!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));

test("someone else's share: names them, and Jump opens the call once and the notice goes", () => {
  const m = mount();
  m.render([screen("u1", "Ashot Petrosian", false, "a")]);
  expect(m.host.textContent).toBe("Ashot is sharing · Jump to share");
  click(m.host.querySelector('[data-card-action="jump-to-share"]'));
  expect(m.opens()).toBe(1);
  expect(m.host.textContent).toBe("");
  m.unmount();
});

test("your own share shows nothing", () => {
  const m = mount();
  m.render([screen("me", "Jason Benn", true, "b")]);
  expect(m.host.textContent).toBe("");
  m.unmount();
});

test("a dismissed share stays gone across a remount; a new share shows again; it goes when the share ends", () => {
  const m = mount();
  m.render([screen("u2", "Samvit Ramadurgam", false, "c")]);
  click(m.host.querySelector('[data-card-action="dismiss-share"]'));
  expect(m.opens()).toBe(0);
  expect(m.host.textContent).toBe("");
  m.unmount();
  const again = mount();
  again.render([screen("u2", "Samvit Ramadurgam", false, "c")]);
  expect(again.host.textContent).toBe("");
  again.render([screen("u2", "Samvit Ramadurgam", false, "d")]);
  expect(again.host.textContent).toContain("Samvit is sharing");
  again.render([]);
  expect(again.host.textContent).toBe("");
  again.unmount();
});

test("a share watched on the stage is not news back on the float", () => {
  const tiles = [screen("u3", "Cam", false, "e")];
  markSharesSeen(tiles);
  const m = mount();
  m.render(tiles);
  expect(m.host.textContent).toBe("");
  m.unmount();
});
