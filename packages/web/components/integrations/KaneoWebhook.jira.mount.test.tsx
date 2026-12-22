// The webhook block names the tracker it is for: a Jira source is told to set the webhook up in Jira,
// and rotating tells the person to paste the new secret in Jira.
// Run: bun test --isolate packages/web/components/integrations/KaneoWebhook.jira.mount.test.tsx
import { test } from "bun:test";
import assert from "node:assert/strict";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { replaceGlobals } from "../../test-helpers/globals";

test("jira webhook block", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  const w = dom.window as any;
  const restore = replaceGlobals({
    window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement, HTMLButtonElement: w.HTMLButtonElement, Element: w.Element, Node: w.Node,
    MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w), DocumentFragment: w.DocumentFragment,
    KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
    requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  });
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { KaneoWebhook } = await import("./KaneoWebhook");

  const setup = async () => ({ url: "https://example.convex.site/api/webhooks/jira?source=src_1", secret: "s3cret-value" });
  const root = createRoot(document.getElementById("root")!);
  const button = (text: string) => {
    const all = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
    return all.find((b) => b.textContent?.trim() === text) ?? all.find((b) => b.textContent?.trim().startsWith(text))!;
  };

  await act(async () => root.render(React.createElement(KaneoWebhook, { sourceId: "src_1", name: "ENG", isSet: false, setup, vendor: "Jira" })));
  await act(async () => button("Set up").click());
  assert.match(document.querySelector("[data-webhook-reveal]")!.textContent!, /Set up the webhook in Jira/);
  assert.doesNotMatch(document.body.textContent!, /Kaneo/);
  assert.equal(document.querySelector<HTMLInputElement>("input[aria-label=URL]")!.value, "https://example.convex.site/api/webhooks/jira?source=src_1");

  await act(async () => button("Done").click());
  await act(async () => button("Rotate").click());
  assert.match(document.body.textContent!, /Paste it in Jira/);
  assert.doesNotMatch(document.body.textContent!, /Kaneo/);

  await act(async () => button("Keep").click());
  await act(async () => root.unmount());
  // Radix's focus scope sends its unmount event a tick after the dialog leaves: wait it out before the globals go back.
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  restore();
  closeDomWindow(dom);
});
