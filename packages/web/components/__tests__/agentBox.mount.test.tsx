// The floating agent box (components/agentBox). It names the window it was
// dropped on, shows it is looking while it takes the picture, and asks the
// shell for nothing but Look: which window stays the shell's.
import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";

test("dropped on a window it names it; Look shows the capture until the shell answers, and a missing grant offers Allow", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/agent-box", pretendToBeVisual: true });
  const w = dom.window as any;
  const calls: { name: string; args: unknown[] }[] = [];
  const subs = new Map<string, (p: unknown) => void>();
  let answerLook!: (r: unknown) => void;
  w.__CODECAST_ELECTRON__ = {
    platform: "darwin",
    call: (name: string, ...args: unknown[]) => {
      calls.push({ name, args });
      if (name === "agentBox.target") return Promise.resolve(null);
      if (name === "agentBox.look") return new Promise((r) => { answerLook = r; });
      return Promise.resolve(true);
    },
    subscribe: (name: string, cb: (p: unknown) => void) => { subs.set(name, cb); return () => subs.delete(name); },
  };
  const restore = replaceGlobals({ window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node });
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { AgentBox } = await import("../agentBox/AgentBox");
  const root = createRoot(w.document.getElementById("root"));
  const label = () => w.document.querySelector("[data-agent-box-label]")?.textContent;
  const box = () => w.document.querySelector(".agent-box");
  try {
    await act(async () => root.render(React.createElement(AgentBox)));
    assert.equal(label(), "Drag onto a window");
    assert.equal(w.document.querySelector("[data-agent-box-look]"), null);

    await act(async () => subs.get("agentBox.target")!({ app: "Slack", title: "#founders" }));
    assert.equal(label(), "Slack#founders");

    await act(async () => (w.document.querySelector("[data-agent-box-look]") as HTMLButtonElement).click());
    assert.equal(label(), "Looking at Slack…");
    assert.ok(box()!.hasAttribute("data-looking"));
    assert.deepEqual(calls.find((c) => c.name === "agentBox.look")!.args, []);

    // The shell answers at once; the box still shows it was looking for a moment.
    await act(async () => answerLook({ error: "permission", grant: "accessibility" }));
    assert.equal(label(), "Looking at Slack…");
    await act(async () => { await new Promise((r) => setTimeout(r, 550)); });
    assert.equal(label(), "Accessibility access is off");
    assert.ok(!box()!.hasAttribute("data-looking"));
    await act(async () => (w.document.querySelector("[data-agent-box-allow]") as HTMLButtonElement).click());
    // Allow opens the pane for the grant that is missing, not always Screen Recording.
    assert.deepEqual(calls.find((c) => c.name === "agentBox.openGrant")!.args, ["accessibility"]);

    // Another window came up under the box: the shell renames it and takes nothing.
    await act(async () => subs.get("agentBox.target")!({ app: "Slack", title: "#founders" }));
    await act(async () => (w.document.querySelector("[data-agent-box-look]") as HTMLButtonElement).click());
    await act(async () => { subs.get("agentBox.target")!({ app: "Codecast", title: "Inbox" }); answerLook({ error: "changed" }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 550)); });
    assert.equal(label(), "CodecastInbox");
    assert.ok(w.document.querySelector("[data-agent-box-look]"));

    // Moved onto another window: the failure is about the old one, and goes.
    await act(async () => subs.get("agentBox.target")!({ app: "Figma", title: null }));
    assert.equal(label(), "Figma");
  } finally {
    await act(async () => root.unmount());
    restore();
    w.close();
  }
});
