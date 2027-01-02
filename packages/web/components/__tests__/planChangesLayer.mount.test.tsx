import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";

// The Changes view of a plan (PlanChangesLayer, lib/planChangesDom) marks the plan's own rendering. What matters:
// the quote units, and so every note's block index and quote, are exactly the normal view's; the marks sit on the right
// blocks; the words a change replaced are no text of the page; a removed block is shown where it was and takes no note;
// a quiet stretch folds and opens; the person's earlier notes are drawn beside their blocks and never join the rail.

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

async function mount(oldText: string, newText: string, sent: any[] = [], withLayer = true, components: any = DOC_MD_COMPONENTS) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = changesView(oldText, newText, 1, sent);
  const root = createRoot(host);
  await act(() => root.render(
    <div className="cc-content">
      <MarkdownBlocks content={newText} components={components} remarkPlugins={DOC_MD_REMARK_PLUGINS} />
      {withLayer ? <PlanChangesLayer view={view} reviewKey={KEY} /> : null}
    </div>,
  ));
  const content = host.firstElementChild as HTMLElement;
  return { host, root, content, units: () => getQuoteUnits(content), view, unmount: () => act(() => root.unmount()) };
}

const plan = (...blocks: string[]) => blocks.join("\n\n");
const texts = (els: HTMLElement[]) => els.map((e) => e.textContent);
beforeEach(() => { useInboxStore.setState({ reviewComments: {} } as any); document.body.innerHTML = ""; });

describe("the plan's own blocks", () => {
  const a = plan("# Plan", "- keep\n- drop\n- last", "| name | n |\n| - | - |\n| a | 1 |\n| b | 2 |", "```sh\nnpm install\nnpm test\n```", "We ship on Monday to everyone", "gone paragraph here");
  const b = plan("# Plan", "- keep\n- last\n- fresh", "| name | n |\n| - | - |\n| a | 1 |\n| b | 3 |\n| c | 4 |", "```sh\nnpm ci\nnpm test\n```", "We ship on Friday to everyone");

  test("keeps every quote unit where the normal view has it, with ghosts and notes counted as none", async () => {
    const plain = await mount(a, b, [], false);
    const normal = texts(plain.units());
    await plain.unmount();
    const changed = await mount(a, b, [note("n1", 1, "gone paragraph here", 8), note("n2", 1, "", -1, "overview")]);
    expect(texts(changed.units())).toEqual(normal);
    expect(changed.units().length).toBe(changed.view.now.length);
    await changed.unmount();
  });

  test("marks new and changed blocks, list items and table rows on their own", async () => {
    const { units, unmount } = await mount(a, b);
    const marks = units().map((u) => u.getAttribute("data-diff"));
    expect(marks).toEqual([null, null, null, "added", "changed", "changed", "changed"]);
    await unmount();
  });

  test("marks the changed words and keeps the replaced ones out of the page's text", async () => {
    const { units, unmount } = await mount(a, b);
    const para = units().at(-1)!;
    const word = para.querySelector("mark[data-diff-word]")!;
    expect(word.textContent).toBe("Friday");
    expect(word.getAttribute("data-was")).toBe("Monday");
    expect(para.textContent).toBe("We ship on Friday to everyone");
    expect(para.textContent).not.toContain("Monday");
    const code = units().at(-2)!;
    expect(code.querySelector("mark[data-diff-word]")).not.toBeNull();
    await unmount();
  });

  test("shows a removed block where it was, struck, in its list, its table and among the blocks", async () => {
    const { content, unmount } = await mount(a, b);
    const ghosts = [...content.querySelectorAll("[data-diff='removed']")] as HTMLElement[];
    expect(ghosts.map((g) => g.tagName)).toEqual(["LI", "DIV"]);
    expect(ghosts[0].parentElement!.tagName).toBe("UL");
    expect(ghosts[0].textContent).toContain("drop");
    expect(ghosts[1].textContent).toContain("gone paragraph here");
    expect(ghosts[1].querySelector(".plan-gone-text")).not.toBeNull();
    await unmount();
  });

  test("a table is one block, as the page numbers it, and its changed cells are marked", async () => {
    const { content, units, unmount } = await mount(plan("| h | n |\n| - | - |\n| a | 1 |\n| b | 2 |\n| c | 3 |"), plan("| h | n |\n| - | - |\n| a | 1 |\n| c | 3 |"));
    expect(units().length).toBe(1);
    expect(units()[0].getAttribute("data-diff")).toBe("changed");
    const gone = [...content.querySelectorAll("mark[data-gone]")] as HTMLElement[];
    expect(gone.map((g) => g.getAttribute("data-was"))).toEqual(["b | 2 "]);
    expect(content.querySelector("table")!.textContent).not.toContain("b");
    await unmount();
  });
});

describe("a reference that draws itself again once it loads", () => {
  // As EntityIdPill does: the bare words first, a pill once the object is known.
  let load: (name: string | null) => void = () => {};
  function Late({ children }: { children?: any }) {
    const [name, setName] = useState<string | null>(null);
    load = setName;
    return name ? <b>{name}</b> : <>{children}</>;
  }
  const late = { ...DOC_MD_COMPONENTS, code: Late };

  test("words that changed and then became a pill leave nothing behind, and the rest stays marked", async () => {
    const { units, unmount } = await mount("Fix `alpha` on Monday", "Fix `beta` on Friday", [], true, late);
    expect([...units()[0].querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["beta", "Friday"]);
    await act(async () => load("beta"));
    expect(units()[0].textContent).toBe("Fix beta on Friday");
    expect([...units()[0].querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["beta", "Friday"]);
    await act(async () => load("Beta, the long name"));
    expect(units()[0].textContent).toBe("Fix Beta, the long name on Friday");
    await act(async () => load(null));
    expect(units()[0].textContent).toBe("Fix beta on Friday");
    expect(units()[0].querySelectorAll("mark").length).toBe(2);
    await unmount();
  });

  test("switching the view off gives React its own text back", async () => {
    const { root, content, unmount } = await mount("Fix `alpha` on Monday, please", "Fix `beta` on Friday", [], true, late);
    await act(() => root.render(<div className="cc-content"><MarkdownBlocks content={"Fix `beta` on Friday"} components={late} remarkPlugins={DOC_MD_REMARK_PLUGINS} /></div>));
    expect(content.innerHTML).not.toContain("<mark");
    expect(content.textContent).toBe("Fix beta on Friday");
    await act(async () => load("beta"));
    expect(content.textContent).toBe("Fix beta on Friday");
    await unmount();
  });
});

describe("folding", () => {
  const quiet = Array.from({ length: 12 }, (_, i) => `Quiet block number ${i} that stays the same`);
  const a = plan("# Plan", ...quiet, "last block before");
  const b = plan("# Plan", ...quiet, "last block after the edit");

  test("folds a long unchanged stretch behind a count that opens, keeping one block each side", async () => {
    const { content, unmount } = await mount(a, b);
    const fold = content.querySelector("[data-plan-fold]") as HTMLElement;
    expect(fold.textContent).toBe("11 unchanged lines");
    const hidden = [...content.querySelectorAll("[data-diff-fold]")] as HTMLElement[];
    expect(hidden.length).toBe(11);
    expect(hidden.every((h) => h.style.display === "none")).toBe(true);
    await act(() => { fold.click(); });
    expect(content.querySelector("[data-plan-fold]")).toBeNull();
    expect(content.querySelectorAll("[data-diff-fold]").length).toBe(0);
    await unmount();
  });

  test("never folds a block the person has an unsent note on", async () => {
    useInboxStore.setState({ reviewComments: { [KEY]: [{ id: "c1", messageId: KEY, blockIndex: 5, quote: "q", body: "b", createdAt: 1 }] } } as any);
    const { content, unmount } = await mount(a, b);
    const open = [...content.querySelectorAll("p")].filter((p) => !p.hasAttribute("data-diff-fold") && p.textContent!.startsWith("Quiet block number 4"));
    expect(open.length).toBe(1);
    expect(content.querySelectorAll("[data-plan-fold]").length).toBe(2);
    await unmount();
  });

  test("two rounds that say the same fold nothing", async () => {
    const { content, unmount } = await mount(a, a);
    expect(content.querySelector("[data-plan-fold]")).toBeNull();
    await unmount();
  });
});

describe("the person's earlier notes", () => {
  const a = plan("# Plan", "We keep the old schema", "Remove the legacy flag", "Ship it on Monday");
  const b = plan("# Plan", "We replace the old schema entirely", "Ship it on Monday");
  const sent = [note("n1", 1, "Plan", 0, "title is fine"), note("n2", 1, "We keep the old schema", 1, "why keep it"), note("n3", 1, "Remove the legacy flag", 2, "do this first"), note("n4", 1, "Ship it on Monday", 3, "check the date"), note("n5", 1, "", -1, "overall comment")];

  test("sit beside their blocks, marked changed or untouched by words alone, or under a block that is gone", async () => {
    const { content, unmount } = await mount(a, b, sent);
    const chips = [...content.querySelectorAll("[data-earlier-note]")] as HTMLElement[];
    const byId = Object.fromEntries(chips.map((c) => [c.getAttribute("data-earlier-note"), c]));
    expect(Object.keys(byId).sort()).toEqual(["n1", "n2", "n3", "n4", "n5"]);
    expect(byId.n1.getAttribute("data-state")).toBe("untouched");
    expect(byId.n2.getAttribute("data-state")).toBe("changed");
    expect(byId.n3.getAttribute("data-state")).toBe("changed");
    expect(byId.n4.getAttribute("data-state")).toBe("untouched");
    expect(byId.n5.getAttribute("data-state")).toBe("lost");
    expect(byId.n2.textContent).toContain("Round 1");
    expect(byId.n2.textContent).toContain("Changed");
    expect(byId.n4.textContent).toContain("Untouched");
    expect(byId.n5.textContent).not.toMatch(/Changed|Untouched/);
    // The gone block's note sits inside the removed block, the others right under their block, the overview first.
    expect(byId.n3.closest("[data-diff='removed']")).not.toBeNull();
    expect(byId.n2.parentElement!.previousElementSibling?.textContent).toBe("We replace the old schema entirely");
    expect(content.querySelector("[data-reveal-slot]:not([hidden])")).toBe(byId.n5.parentElement);
    await unmount();
  });

  test("are never in the review rail, so nothing can send them again", async () => {
    const { unmount } = await mount(a, b, sent);
    expect(useInboxStore.getState().reviewComments[KEY] ?? []).toEqual([]);
    await unmount();
  });

  test("draw nothing of their own when the layer is off", async () => {
    const { content, unmount } = await mount(a, b, sent, false);
    expect(content.querySelector("[data-earlier-note]")).toBeNull();
    await unmount();
  });
});

describe("a page that does not hold the text's blocks", () => {
  test("is left unmarked and says so, never marked wrong", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const view = changesView("one\n\ntwo", "one\n\ntwo\n\nthree", 1, []);
    await act(() => root.render(
      <div className="cc-content">
        <MarkdownBlocks content={"one\n\ntwo"} components={DOC_MD_COMPONENTS} remarkPlugins={DOC_MD_REMARK_PLUGINS} />
        <PlanChangesLayer view={view} reviewKey={KEY} />
      </div>,
    ));
    expect(host.querySelector("[data-diff]")).toBeNull();
    expect(host.querySelector("[data-plan-changes-broken]")?.textContent).toBe("Changes can't be marked on this plan");
    await act(() => root.unmount());
  });
});

describe("taking the marks away", () => {
  test("leaves the page as the normal view draws it", async () => {
    const a = plan("# Plan", "We ship on Monday to everyone", "gone one");
    const b = plan("# Plan", "We ship on Friday to everyone");
    const plain = await mount(a, b, [], false);
    const before = plain.content.innerHTML;
    await plain.unmount();
    const { host, content, root, unmount } = await mount(a, b);
    expect(content.innerHTML).not.toBe(before);
    await act(() => root.render(<div className="cc-content"><MarkdownBlocks content={b} components={DOC_MD_COMPONENTS} remarkPlugins={DOC_MD_REMARK_PLUGINS} /></div>));
    expect(host.querySelector("[data-diff],[data-diff-word],[data-reveal-slot]")).toBeNull();
    expect(host.firstElementChild!.textContent).toBe(plain.content.textContent);
    await unmount();
  });
});
