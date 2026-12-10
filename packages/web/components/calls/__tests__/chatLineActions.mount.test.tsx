// A person's typed line in the call thread carries actions: Copy, and Send to
// agent (hand the line to one of the room's agents). An agent's reply carries
// neither. Before ct-108503 a person's line rendered as bare markdown, so a
// request meant for the agent could only be retyped.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider } from "convex/react";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const client = offlineConvexClient("https://example.convex.cloud");
const watchQuery = spyOn(client, "watchQuery").mockImplementation((() => ({
  onUpdate: () => () => {},
  localQueryResult: () => undefined,
  localQueryLogs: () => undefined,
  journal: () => undefined,
})) as never);

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/calls" });
(dom.window.Element.prototype as any).moveBefore = function (this: Element, node: Node, child: Node | null) {
  this.insertBefore(node, child);
};
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ChatLine } = await import("../RoomThreadRows");

afterAll(async () => {
  watchQuery.mockRestore();
  await client.close();
  closeDomWindow(dom);
  restoreGlobals();
});

const ask = "agent listening to this - make us a codecast page that renders exactly what Alexander is looking for";
const personLine: any = { _id: "m1", at: Date.now(), text: ask, user_name: "Ashot Arutyunyan", user_image: null };
const agentLine: any = {
  _id: "m2",
  at: Date.now(),
  text: "On it: building the page now.",
  agent: { conversation_id: "c1", title: "Basil team huddle", name: "Basil" },
};

/** Every control's accessible name: aria-label, title, else its text. */
function controlNames(root: HTMLElement): string[] {
  return [...root.querySelectorAll("button, [role=button], [role=menuitem]")].map(
    (el) => (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").trim(),
  );
}

async function mount(m: any, stage: boolean) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() =>
    root.render(
      <ConvexProvider client={client}>
        <ChatLine m={m} sameAuthor={false} fresh={false} dayOf={undefined} stage={stage} onOpen={() => {}} />
      </ConvexProvider>,
    ),
  );
  return {
    names: controlNames(container),
    done: async () => {
      await act(() => root.unmount());
      container.remove();
    },
  };
}

describe("a person's chat line in the call thread", () => {
  for (const stage of [true, false]) {
    const where = stage ? "in the stage rail" : "on the call page";
    test(`offers Copy and Send to agent ${where}`, async () => {
      const { names, done } = await mount(personLine, stage);
      expect(names.some((n) => /copy/i.test(n))).toBe(true);
      expect(names.some((n) => /send.*agent|agent/i.test(n) && !/^open /i.test(n))).toBe(true);
      await done();
    });

    test(`an agent's reply has neither ${where}`, async () => {
      const { names, done } = await mount(agentLine, stage);
      expect(names.some((n) => /copy/i.test(n))).toBe(false);
      expect(names.some((n) => /send.*agent/i.test(n))).toBe(false);
      await done();
    });
  }
});

describe("sending a person's line to an agent", () => {
  test("hands over the line as typed, with its author and the optional note first", async () => {
    const { chatLineBody } = await import("../useCallFeed");
    const body = chatLineBody({ text: "make us a page\nfor Alexander", author: "Samvit Ramadurgam" }, "do it now");
    expect(body).toBe("do it now\n\nSamvit Ramadurgam wrote in a team huddle's chat:\n\n> make us a page\n> for Alexander");
    expect(chatLineBody({ text: ask, author: "Samvit" })).toBe(`Samvit wrote in a team huddle's chat:\n\n> ${ask}`);
  });
});
