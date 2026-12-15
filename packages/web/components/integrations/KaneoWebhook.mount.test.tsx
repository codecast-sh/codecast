// Mounts the Kaneo webhook block: "not set" offers Set up, the secret is
// shown once with its URL and the setup step, Done clears it from the page,
// a set webhook offers only Rotate behind a confirm, and a refusal shows
// nothing to copy.
// Run: bun test --isolate packages/web/components/integrations/KaneoWebhook.mount.test.tsx
import { test } from "bun:test";
import assert from "node:assert/strict";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { replaceGlobals } from "../../test-helpers/globals";

test("kaneo webhook block", async () => {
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

  const calls: string[] = [];
  const rotations: boolean[] = [];
  let answer: any = { url: "https://example.convex.site/api/webhooks/kaneo?source=src_1", secret: "s3cret-value" };
  const setup = async (id: string, rotate: boolean) => {
    calls.push(id);
    rotations.push(rotate);
    return answer;
  };
  const root = createRoot(document.getElementById("root")!);
  // A review's buttons carry a key hint after their word, so a word may be a prefix.
  const button = (text: string) => {
    const all = Array.from(document.querySelectorAll<HTMLButtonElement>("button"));
    return all.find((b) => b.textContent?.trim() === text) ?? all.find((b) => b.textContent?.trim().startsWith(text))!;
  };
  const state = () => document.querySelector("[data-webhook-state]")!.textContent;
  const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);

  await act(async () => root.render(React.createElement(KaneoWebhook, { sourceId: "src_1", name: "Kanban", isSet: false, setup })));
  assert.equal(state(), "not set");
  assert.equal(document.querySelector("[data-webhook-reveal]"), null);
  assert.equal(button("Rotate"), undefined);

  // Set up reveals the URL and the secret once, with the step to take in Kaneo.
  await act(async () => button("Set up").click());
  assert.deepEqual(calls, ["src_1"]);
  assert.equal(state(), "set");
  assert.match(document.querySelector("[data-webhook-reveal]")!.textContent!, /Set up the webhook in Kaneo/);
  assert.equal(field("URL")!.value, answer.url);
  assert.equal(field("Secret")!.value, "s3cret-value");

  // Done takes the secret off the page, and nothing in the markup keeps it.
  await act(async () => button("Done").click());
  assert.equal(document.querySelector("[data-webhook-reveal]"), null);
  assert.equal(document.body.innerHTML.includes("s3cret-value"), false);
  assert.equal(state(), "set");

  // Rotate opens the review of what stops working, and nothing is requested until it is confirmed.
  assert.ok(document.querySelector("[data-webhook-when]") === null, "no time is shown without one from the row");
  assert.equal(button("Set up"), undefined, "a source with a secret never offers Set up");
  await act(async () => button("Rotate").click());
  assert.equal(calls.length, 1);
  assert.match(document.body.textContent!, /Deliveries on the old secret/);
  assert.match(document.body.textContent!, /Paste it in Kaneo/);
  await act(async () => button("Keep").click());
  assert.equal(calls.length, 1);
  await act(async () => button("Rotate").click());
  answer = { url: answer.url, secret: "second-secret" };
  await act(async () => button("Rotate secret").click());
  assert.equal(calls.length, 2);
  assert.deepEqual(rotations, [false, true]);
  assert.equal(field("Secret")!.value, "second-secret");

  // A refusal shows nothing to copy and leaves the state as it was.
  await act(async () => root.unmount());
  answer = { error: "Forbidden" };
  const root2 = createRoot(document.getElementById("root")!);
  await act(async () => root2.render(React.createElement(KaneoWebhook, { sourceId: "src_1", name: "Kanban", isSet: false, setup })));
  await act(async () => button("Set up").click());
  assert.equal(document.querySelector("[data-webhook-reveal]"), null);
  assert.equal(state(), "not set");

  // A page that was open before a teammate set it up: the server refuses, and the block turns into Rotate.
  answer = { error: "Refused for another reason", code: "already_set" };
  await act(async () => button("Set up").click());
  assert.equal(state(), "set");
  assert.equal(document.querySelector("[data-webhook-reveal]"), null);
  assert.equal(button("Set up"), undefined);
  assert.ok(button("Rotate"));

  await act(async () => root2.unmount());
  // Radix's focus scope sends its unmount event a tick after the dialog leaves: wait it out before the globals go back.
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  restore();
  closeDomWindow(dom);
});
