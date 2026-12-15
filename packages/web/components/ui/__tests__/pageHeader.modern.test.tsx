// The shared page header shows only in the Modern style. Classic and Minimal
// draw each page's own header (`legacy`) and nothing else, so they look as
// they did before; Modern draws one bar: the page's name as the h1, its count,
// crumbs, tabs, actions and the share control last. In a split pane
// (components/stage/paneStripSlot) the bar draws no title row: its title and
// count name the pane's strip, and its tabs, actions and share go into it (a
// page's own close drops out there); its second row stays at the page's top; a
// page drawn inside a page, and a list beside its open item, keep their row. PageFrame pins that bar above the page's scroller in Modern and
// keeps the page's own frame elsewhere.
// Run: cd packages/web && bun test --isolate components/ui/__tests__/pageHeader.modern.test.tsx
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import type { VisualStyle } from "../../ThemeProvider";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/tasks" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperties(dom.window.HTMLElement.prototype, {
  offsetHeight: { get() { return this.hasAttribute("data-index") ? 40 : 600; } },
  offsetWidth: { get: () => 1000 },
});
dom.window.HTMLElement.prototype.scrollTo = () => {};

const { createRoot } = await import("react-dom/client");
const { ThemeContext } = await import("../../ThemeProvider");
const { PageFrame, PageHeader } = await import("../page-header");
const { GenericListView } = await import("../../GenericListView");
const { ownsCanvasInModern } = await import("../../../lib/pageLayout");
const { PaneStripSlotCtx } = await import("../../stage/paneStripSlot");
const { DetailListCtx } = await import("../../../lib/detailSplitContext");
const { SlotActions } = await import("../../workspace/Slot");

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

async function mount(style: VisualStyle, node: ReactNode) {
  root = createRoot(host);
  await act(() => root!.render(
    <ThemeContext.Provider value={{ theme: "dark", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
      <MemoryRouter initialEntries={["/tasks"]}>{node}</MemoryRouter>
    </ThemeContext.Provider>,
  ));
}

const legacy = <div data-legacy-head><h1>Old title</h1></div>;
const header = (
  <PageHeader
    legacy={legacy}
    title="Triggers"
    count={7}
    crumbs={<a href="/home">Home</a>}
    tabs={<button type="button">Tab</button>}
    actions={<button type="button">Act</button>}
    share={<button type="button" data-share>Share</button>}
  />
);

describe("PageHeader", () => {
  for (const style of ["classic", "minimal"] as const) {
    test(`${style} draws the page's own header and nothing else`, async () => {
      await mount(style, header);
      expect(host.querySelector("[data-legacy-head]")).not.toBeNull();
      expect(host.querySelector("[data-cc-page-head]")).toBeNull();
      expect(host.querySelector("h1")?.textContent).toBe("Old title");
    });
  }

  test("modern draws the one bar: the name as the h1, the count, crumbs, and share last", async () => {
    await mount("modern", header);
    expect(host.querySelector("[data-legacy-head]")).toBeNull();
    const bar = host.querySelector("header[data-cc-page-head]")!;
    expect(bar).not.toBeNull();
    const h1 = bar.querySelector("h1")!;
    expect(h1.textContent).toBe("Triggers");
    expect(h1.getAttribute("title")).toBe("Triggers");
    expect(h1.className).toContain("text-read");
    expect(bar.querySelector("[data-cc-page-count]")?.textContent).toBe("7");
    expect(bar.querySelector("a[href='/home']")).not.toBeNull();
    const buttons = [...bar.querySelectorAll("button")].map((b) => b.textContent);
    expect(buttons).toEqual(["Tab", "Act", "Share"]);
  });

  test("titleLine gives a sentence-long name a line of its own, under the way back and the actions", async () => {
    const named = (back?: false) => (
      <PageHeader
        legacy={legacy}
        titleLine
        title="Prompt changes reviewed by an agent loop until they meet the guidelines"
        back={back}
        crumbs={back === false ? null : <a href="/tasks">Tasks</a>}
        status={<span data-id>ct-1</span>}
        actions={<button type="button">Start</button>}
      />
    );
    await mount("modern", named());
    const row = host.querySelector(".cc-page-head__row")!;
    const lead = row.querySelector(":scope > [data-cc-page-lead]")!;
    const name = row.querySelector(":scope > [data-cc-page-name]")!;
    expect(lead.querySelector("a[href='/tasks']")).not.toBeNull();
    // Last in the row and a whole line wide: the lead and the actions share the line above it.
    expect(name.className).toContain("order-last");
    expect(name.className).toContain("basis-full");
    expect(name.querySelector("h1")?.textContent).toContain("Prompt changes");
    expect(name.querySelector("[data-id]")).not.toBeNull();
    await act(() => root!.unmount());
    // With no way back and no place (a peek), the name shares its line with the actions.
    await mount("modern", named(false));
    expect(host.querySelector("[data-cc-page-lead]")).toBeNull();
    expect(host.querySelector("[data-cc-page-name]")!.className).not.toContain("basis-full");
    root = null;
  });

  test("titleLine with a way back and no place ends the lead in the marked divider, which page-header.css hides", async () => {
    await mount("modern", (
      <PageHeader legacy={legacy} titleLine title="A task" crumbs={null} backFallback={{ label: "Tasks", href: "/tasks" }} />
    ));
    const lead = host.querySelector("[data-cc-page-lead]")!;
    expect(lead.querySelector("[data-cc-nav-back]")).not.toBeNull();
    // `[data-cc-page-lead] > [data-cc-back-divider]:last-child` is what hides it.
    expect(lead.lastElementChild?.hasAttribute("data-cc-back-divider")).toBe(true);
  });
});

describe("PageHeader in a split pane", () => {
  const slot = document.createElement("span");
  document.body.append(slot);
  // What the strip shows as its title: the page's own, once its header moved in.
  let stripHead: { title: string; count: string | null } | null = null;
  const setHead = (h: typeof stripHead) => { stripHead = h; };
  const inPane = (el: HTMLElement | null, node: ReactNode) => <PaneStripSlotCtx.Provider value={{ el, setHead }}>{node}</PaneStripSlotCtx.Provider>;
  const titleOnly = (
    <PageHeader
      legacy={legacy}
      title="Priorities"
      count="5 of 7"
      back={false}
      actions={<button type="button">Act</button>}
      share={<button type="button" data-share>Share</button>}
    />
  );

  test("a bar with only its title row draws no row; its count, actions and share go into the strip", async () => {
    await mount("modern", inPane(slot, titleOnly));
    expect(host.querySelector("header[data-cc-page-head]")).toBeNull();
    expect(host.textContent).toBe("");
    const strip = slot.querySelector("[data-cc-page-head-strip]")!;
    expect(strip).not.toBeNull();
    // The count names the pane beside the title; it is not repeated among the controls.
    expect(strip.querySelector("[data-cc-page-count]")).toBeNull();
    // The strip names the page already: no title of its own.
    expect(strip.querySelector("h1")).toBeNull();
    expect([...strip.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Act", "Share"]);
    // Its title names the strip instead (a plan or a run, which the address alone cannot name).
    expect(stripHead).toEqual({ title: "Priorities", count: "5 of 7" });
  });

  test("a page drawn inside another page (a reveal, an embedded doc) resets the slot and keeps its own row", async () => {
    await mount("modern", inPane(slot, <PaneStripSlotCtx.Provider value={undefined}>{titleOnly}</PaneStripSlotCtx.Provider>));
    expect(host.querySelector("header[data-cc-page-head] h1")?.textContent).toBe("Priorities");
    expect(slot.childElementCount).toBe(0);
  });

  test("before the strip's slot mounts it draws nothing, in the page or anywhere else", async () => {
    await mount("modern", inPane(null, titleOnly));
    expect(host.querySelector("header[data-cc-page-head]")).toBeNull();
    expect(document.querySelector("[data-cc-page-head-strip]")).toBeNull();
  });

  test("a bar's tabs go into the strip too, after its status and before its actions", async () => {
    await mount("modern", inPane(slot, header));
    expect(host.querySelector("header[data-cc-page-head]")).toBeNull();
    const strip = slot.querySelector("[data-cc-page-head-strip]")!;
    expect(strip.querySelector("[data-cc-page-tabs]")?.textContent).toBe("Tab");
    expect([...strip.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Tab", "Act", "Share"]);
    expect(stripHead).toEqual({ title: "Triggers", count: "7" });
  });

  test("a bar's second row (filters, a search field) stays at the page's top, alone", async () => {
    await mount("modern", inPane(slot, (
      <PageHeader legacy={legacy} title="Tasks" back={false} actions={<button type="button">Act</button>}>
        <input data-filter-row aria-label="Filter" />
      </PageHeader>
    )));
    const sub = host.querySelector("header[data-cc-page-head]")!;
    expect(sub.querySelector("[data-filter-row]")).not.toBeNull();
    expect(sub.querySelector("h1")).toBeNull();
    expect(sub.querySelector("button")).toBeNull();
    expect(slot.querySelector("[data-cc-page-head-strip] button")?.textContent).toBe("Act");
  });

  test("a header that asks for its own row (its class styles what it holds) keeps it", async () => {
    await mount("modern", inPane(slot, <PageHeader legacy={legacy} title="Ops" className="ops-page-head" ownRow actions={<button type="button">Act</button>} />));
    expect(host.querySelector("header.ops-page-head h1")?.textContent).toBe("Ops");
    expect(slot.childElementCount).toBe(0);
    expect(stripHead).toBeNull();
  });

  test("a list beside its open item keeps its own row: the item's header heads the pane", async () => {
    await mount("modern", inPane(slot, <DetailListCtx.Provider value={true}>{titleOnly}</DetailListCtx.Provider>));
    expect(host.querySelector("header[data-cc-page-head] h1")?.textContent).toBe("Priorities");
    expect(slot.childElementCount).toBe(0);
    expect(stripHead).toBeNull();
  });

  test("a page's own close drops out in the strip, where the pane's close and the way back stand beside it", async () => {
    const closing = <PageHeader legacy={legacy} title="A doc" back={false} share={<><button type="button">Share</button><SlotActions slot="primary" onClose={() => {}} /></>} />;
    await mount("modern", inPane(slot, closing));
    expect([...slot.querySelectorAll("button")].map((b) => b.getAttribute("title") ?? b.textContent)).toEqual(["Share"]);
    await act(() => root!.unmount());
    root = null;
    await mount("modern", closing);
    expect(host.querySelector("header[data-cc-page-head] button.is-close")).not.toBeNull();
  });
});

describe("PageFrame", () => {
  const frame = (
    <PageFrame header={header} legacyScroll="legacy-scroll" legacyScrollProps={{ "data-main-scroll": true }} legacyColumn="legacy-column" column="modern-column">
      <p data-body>Body</p>
    </PageFrame>
  );

  test("classic keeps the page's frame: its scroller, its column, the header at the column's top", async () => {
    await mount("classic", frame);
    const scroll = host.querySelector(".legacy-scroll")!;
    expect(scroll.hasAttribute("data-main-scroll")).toBe(true);
    const column = scroll.querySelector(":scope > .legacy-column")!;
    expect(column.firstElementChild?.hasAttribute("data-legacy-head")).toBe(true);
    expect(column.querySelector("[data-body]")).not.toBeNull();
    expect(host.querySelector(".modern-column")).toBeNull();
  });

  test("modern pins the bar above a scroller that holds the column", async () => {
    await mount("modern", frame);
    const bar = host.querySelector("[data-cc-page-head]")!;
    const scroller = bar.nextElementSibling!;
    expect(scroller.hasAttribute("data-main-scroll")).toBe(true);
    expect(scroller.querySelector(".modern-column [data-body]")).not.toBeNull();
    expect(host.querySelector(".legacy-scroll")).toBeNull();
  });
});

test("only the listed shell pages own their canvas in Modern, by exact path", () => {
  for (const p of ["/notifications", "/pages", "/artifacts", "/feed", "/expectations", "/week", "/mods", "/priorities", "/pages?x=1"]) {
    expect(ownsCanvasInModern(p)).toBe(true);
  }
  for (const p of ["/team", "/pages/auth", "/feedback", "/search", "/priorities/pri-1"]) expect(ownsCanvasInModern(p)).toBe(false);
});

describe("a list page (Tasks, Docs, Decisions: GenericListView)", () => {
  const list = (page?: boolean) => (
    <GenericListView<{ id: string }>
      title="Tasks"
      page={page}
      tabs={[{ key: "open", label: "Open", count: 2 }, { key: "all", label: "All", count: 3 }]}
      activeTab="open"
      onTabChange={() => {}}
      groups={null}
      flatItems={[{ id: "a" }]}
      renderRow={(item) => <span>{item.id}</span>}
      getItemId={(item) => item.id}
      getItemRoute={(item) => `/tasks/${item.id}`}
      sortOptions={[{ value: "updated", label: "Updated" }]}
      sortBy="updated"
      onSortChange={() => {}}
    />
  );

  test("classic keeps the list's own bar, the name for screen readers only", async () => {
    await mount("classic", list());
    expect(host.querySelector("[data-cc-page-head]")).toBeNull();
    expect(host.querySelector("h1.sr-only")?.textContent).toBe("Tasks");
    expect(host.querySelector(".cc-panel__head--flow [data-list-tabs]")).not.toBeNull();
  });

  test("modern names the page in the shared header, with the tabs and the toolbar in it", async () => {
    await mount("modern", list());
    const bar = host.querySelector("[data-cc-page-head]")!;
    expect(bar.querySelector("h1")?.textContent).toBe("Tasks");
    expect(host.querySelector("h1.sr-only")).toBeNull();
    expect(bar.querySelector("[data-list-tabs]")).not.toBeNull();
    expect(bar.querySelector("[data-list-toolbar]")).not.toBeNull();
  });

  test("modern keeps the pane bar when the list is one pane of another page", async () => {
    await mount("modern", list(false));
    expect(host.querySelector("[data-cc-page-head]")).toBeNull();
    expect(host.querySelector("h1.sr-only")?.textContent).toBe("Tasks");
  });
});
