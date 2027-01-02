import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";

// The Changes view says what kind of change a block has when its words do not show it (a link's target, a checkbox, a code
// block's indentation, ...), draws a changed title that the page keeps apart from the blocks, and covers a plan whose text
// holds raw HTML (`<details>`, a comment) with a count that matches what the page draws.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, Text: dom.window.Text, MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { MarkdownBlocks } = await import("../tools/MarkdownRenderer");
const { DOC_MD_COMPONENTS } = await import("../../lib/docMarkdownComponents");
const { DOC_MD_REMARK_PLUGINS } = await import("../../lib/markdownPlugins");
const { PlanChangesLayer } = await import("../PlanChangesLayer");
const { changesView } = await import("../../lib/planChanges");
const { getQuoteUnits } = await import("../../lib/quoteUnits");

const KEY = "doc:d1";
const note = (id: string, round: number, quote: string, block_index: number, body = `note ${id}`) => ({ _id: id, plan_id: "p1", round, quote, body, block_index, created_at: Number(id.replace(/\D/g, "")) || 1, sent_at: 5 });

async function mount(oldText: string, newText: string, sent: any[] = [], title: { was: string; now: string } | null = null) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = changesView(oldText, newText, 1, sent, title);
  const root = createRoot(host);
  await act(() => root.render(
    <div className="cc-content">
      <MarkdownBlocks content={newText} components={DOC_MD_COMPONENTS} remarkPlugins={DOC_MD_REMARK_PLUGINS} />
      <PlanChangesLayer view={view} reviewKey={KEY} />
    </div>,
  ));
  const content = host.firstElementChild as HTMLElement;
  return { host, content, view, units: () => getQuoteUnits(content), unmount: () => act(() => root.unmount()) };
}
const labelsOf = (el: ParentNode) => [...el.querySelectorAll("[data-change-label]")].map((l) => l.getAttribute("data-change-label"));
beforeEach(() => { useInboxStore.setState({ reviewComments: {} } as any); document.body.innerHTML = ""; });

describe("a block whose change its words do not show", () => {
  test("names the kind of change, with the old and new link target readable", async () => {
    const { content, unmount } = await mount("See [the docs](https://a.example/x) now", "See [the docs](https://b.example/x) now");
    expect(labelsOf(content)).toEqual(["Link"]);
    const label = content.querySelector("[data-change-label='Link']")!;
    expect(label.querySelector(".plan-label-was")!.textContent).toContain("a.example");
    expect(label.querySelector(".plan-label-now")!.textContent).toContain("b.example");
    await unmount();
  });

  test("names a checkbox, a heading level and an image on blocks with no marked word", async () => {
    const box = await mount("- [ ] ship it", "- [x] ship it");
    expect(labelsOf(box.content)).toEqual(["Checkbox"]);
    expect(box.content.querySelector("mark[data-diff-word]")).toBeNull();
    await box.unmount();
    const img = await mount("![a cat](https://x.example/a.png)", "![a cat](https://x.example/b.png)");
    expect(labelsOf(img.content)).toEqual(["Image"]);
    await img.unmount();
  });

  test("on a block that also has marked words, names what the words do not show", async () => {
    const { content, unmount } = await mount("We ship on Monday, see [docs](https://a.example)", "We ship on Friday, see [docs](https://b.example)");
    expect(content.querySelector("mark[data-diff-word]")!.textContent).toBe("Friday");
    expect(labelsOf(content)).toEqual(["Link"]);
    await unmount();
  });

  test("a block that changed only in words carries no label", async () => {
    const { content, unmount } = await mount("We ship on Monday", "We ship on Friday");
    expect(labelsOf(content)).toEqual([]);
    await unmount();
  });

  test("an earlier note on a labelled block reads Changed", async () => {
    const { content, unmount } = await mount("See [docs](https://a.example/x) now", "See [docs](https://b.example/x) now", [note("n1", 1, "See docs now", 0)]);
    const chip = content.querySelector("[data-earlier-note]")!;
    expect(chip.textContent).toContain("Changed");
    expect(chip.textContent).not.toContain("Untouched");
    await unmount();
  });

  test("a code block's marked words keep the lines and the indentation", async () => {
    const a = "```\nif (x) {\n  go()\n}\n```";
    const b = "```\nif (x) {\n    go()\n}\n```";
    const { content, units, unmount } = await mount(a, b);
    expect(units()[0].getAttribute("data-diff")).toBe("changed");
    expect(labelsOf(content)).toContain("Indentation");
    await unmount();
  });

  test("a code line that moved out of its block is drawn where it is now, with no old indent before it", async () => {
    const { content, units, unmount } = await mount("```py\nif x:\n    a()\n    b()\n```", "```py\nif x:\n    a()\n  b()\n```");
    expect(units()[0].textContent!.trimEnd()).toBe("if x:\n    a()\n  b()");
    expect(content.querySelector("mark[data-was]")).toBeNull();
    expect(labelsOf(content)).toEqual(["Indentation"]);
    await unmount();
    const gone = await mount("```py\nif x:\n    a()\n    b()\n```", "```py\nif x:\n    a()\nb()\n```");
    expect(gone.content.querySelector("mark[data-was]")).toBeNull();
    expect(labelsOf(gone.content)).toEqual(["Indentation"]);
    await gone.unmount();
  });
});

describe("the plan's title", () => {
  test("is shown first, old and new, when it changed and nothing else did", async () => {
    const { content, view, unmount } = await mount("Body stays", "Body stays", [], { was: "Ship on Monday", now: "Ship on Friday" });
    const row = content.querySelector("[data-diff-title]")!;
    expect(row).not.toBeNull();
    expect(row.querySelector(".plan-label-was")!.textContent).toBe("Ship on Monday");
    expect(row.querySelector(".plan-label-now")!.textContent).toBe("Ship on Friday");
    await unmount();
  });

  test("is not drawn when it did not change", async () => {
    const { content, unmount } = await mount("One\n\nTwo", "One\n\nThree");
    expect(content.querySelector("[data-diff-title]")).toBeNull();
    await unmount();
  });
});

describe("a plan with raw HTML", () => {
  const a = "# Plan\n\n<details>\n<summary>More</summary>\n\nhidden text one\n\n</details>\n\nTail";
  const b = "# Plan\n\n<details>\n<summary>More</summary>\n\nhidden text two\n\n</details>\n\nTail";

  test("is marked, not refused, with the HTML change named and the units matching the page", async () => {
    const { host, content, view, units, unmount } = await mount(a, b);
    expect(host.querySelector("[data-plan-changes-broken]")?.textContent ?? "").toBe("");
    expect(units().length).toBe(view.now.length);
    expect(view.diff.same).toBe(false);
    expect(labelsOf(content).length + content.querySelectorAll("mark[data-diff-word]").length).toBeGreaterThan(0);
    await unmount();
  });

  test("a changed comment is a change the view can show", async () => {
    const { host, content, view, units, unmount } = await mount("One\n\n<!-- old -->\n\nTwo", "One\n\n<!-- new -->\n\nTwo");
    expect(host.querySelector("[data-plan-changes-broken]")?.textContent ?? "").toBe("");
    expect(units().length).toBe(view.now.length);
    expect(view.diff.same).toBe(false);
    expect(labelsOf(content)).toContain("HTML");
    await unmount();
  });
});
