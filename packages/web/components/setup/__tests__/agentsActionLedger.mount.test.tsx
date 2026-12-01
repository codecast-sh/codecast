// The setup checklist's Agents step: its review counts only the agent features
// the machine still has off, so the number it states is what the press changes.
import assert from "node:assert/strict";
import { mock, test } from "bun:test";
import { replaceGlobals } from "../../../test-helpers/globals";

async function dom() {
  const { JSDOM } = await import("jsdom");
  const d = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/", pretendToBeVisual: true });
  const w = d.window as any;
  const restore = replaceGlobals({
    window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
    DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
    localStorage: w.localStorage, requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(w.document.getElementById("root"));
  const q = <T extends Element = HTMLElement>(sel: string) => w.document.querySelector(sel) as T | null;
  const click = (sel: string) => React.act(async () => (q(sel) as HTMLElement).click());
  const render = (el: any) => React.act(async () => root.render(el));
  const done = async () => { await React.act(async () => root.unmount()); await React.act(async () => { await new Promise((r) => setTimeout(r, 10)); }); restore(); };
  return { React, q, click, render, done };
}

test("Agents step: with some features already on, the review offers only the ones still off", async () => {
  const { React, q, click, render, done } = await dom();
  try {
    mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
    const { SNIPPET_CATALOG, snippetAvailableForTeams } = await import("@codecast/shared/contracts");
    const available = SNIPPET_CATALOG.filter((s) => snippetAvailableForTeams(s.slug, []));
    assert.ok(available.length >= 4, "the catalog has enough features to split");
    const alreadyOn = available.slice(0, 3);
    const off = available.length - alreadyOn.length;
    const device = {
      device_id: "d1", label: "laptop.local", display_name: "laptop", platform: "darwin", is_remote: false, online: true, last_seen: Date.now(),
      settings: { snippets: Object.fromEntries(alreadyOn.map((s) => [s.slug, true])) },
    };
    const realBadge = await import("../../DeviceBadge");
    const devices = [device];
    const roster = { devices, byId: new Map([["d1", device]]), locals: devices, remotes: [], onlineLocals: devices, onlineRemotes: [], mostRecentOnlineLocal: device, loaded: true };
    mock.module("../../DeviceBadge", () => ({ ...realBadge, useDevices: () => roster }));

    const { SetupStepAction } = await import("../SetupStepAction");
    await render(React.createElement(SetupStepAction, { step: { key: "agents" } as any }));
    await click('[data-setup-action="agents"]');
    assert.equal(q('[data-switch-figure="capabilities added"]')!.textContent, String(off),
      `${alreadyOn.length} of ${available.length} features are already on, so the press adds ${off}`);
    assert.match(q("[data-switch-confirm]")!.textContent!, new RegExp(`Turn on ${off}(?!\\d)`));
  } finally { await done(); }
}, 120_000);
