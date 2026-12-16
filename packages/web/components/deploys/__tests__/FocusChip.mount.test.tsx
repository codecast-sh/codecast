// The Deploys page's focus chip: the thing a link names reads as the pill a conversation draws for it (a session or
// task by its title), never a raw conversation id, and its × still clears the highlight; where the thing stands reads
// from lib/deploys/spot, each reason a link. The pill runs for real; only the Convex transport is faked. Below it, the landing a link
// runs (landFocus): each column brings its highlighted row to the middle, the row flashes once, and the viewer's own
// move ends it.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
}));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { FocusChip, Paused } = await import("../DeploysBoard");
const { landFocus } = await import("../../../lib/deploys/landFocus");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const CONVERSATION_ID = "jx7b0m0k4q2v9d8h3s6n1p5r7t2w8y4z";

function mount(focus: any, onClear = () => {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter><FocusChip focus={focus} repository="acme/app" spot={{ kind: "absent" }} onClear={onClear} /></MemoryRouter>));
  return { host, unmount: () => act(() => root.unmount()) };
}

test("a session named by its conversation id is the app's session pill, never the raw id, and its × clears", () => {
  let cleared = 0;
  const { host, unmount } = mount({ kind: "session", id: CONVERSATION_ID }, () => cleared++);
  const chip = host.querySelector(".dpp-focus")!;
  expect(chip.textContent).not.toContain(CONVERSATION_ID);
  expect(chip.querySelector(`.dpp-focus-ref a[href="/conversation/${CONVERSATION_ID}"]`)).not.toBeNull();
  act(() => (chip.querySelector("[data-deploy-focus-clear]") as HTMLButtonElement).click());
  expect(cleared).toBe(1);
  unmount();
});

test("a task, PR, commit and deploy are each the pill a conversation draws, at their own page", () => {
  for (const [focus, href] of [
    [{ kind: "task", id: "ct-98653" }, "/tasks/ct-98653"],
    [{ kind: "pr", pr: 12 }, "/pr/acme/app/12"],
    [{ kind: "sha", sha: "abcdef1234" }, "/commit/acme/app/abcdef1234"],
    [{ kind: "deploy", id: "dp-3080" }, "/deploys?deploy=dp-3080"],
  ] as const) {
    const { host, unmount } = mount(focus);
    expect(host.querySelector(".dpp-focus-ref a")!.getAttribute("href")).toBe(href);
    unmount();
  }
});

test("a branch keeps its plain name", () => {
  const { host, unmount } = mount({ kind: "branch", name: "jb/x" });
  expect(host.querySelector(".dpp-focus b")!.textContent).toBe("jb/x");
  expect(host.querySelector(".dpp-focus a")).toBeNull();
  unmount();
});

// Where the linked thing stands (lib/deploys/spot): the deploy that holds it, its place among what waits with what holds
// it there, where its Ship run is off main, still looking, or not on this target. Every reason is a link to what it names.
function mountSpot(spot: any, focus: any = { kind: "sha", sha: "abcdef1234" }) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter><FocusChip focus={focus} repository="acme/app" spot={spot} onClear={() => {}} /></MemoryRouter>));
  const chip = host.querySelector(".dpp-focus")!;
  return { chip, words: chip.querySelector(":scope > span:not(.dpp-focus-ref)")!.textContent, unmount: () => act(() => root.unmount()) };
}

test("a waiting change says its place since the live deploy and what holds it, as a link to that", () => {
  const failed = mountSpot({ kind: "waiting", place: 14, of: 49, since: "dp-3298", held: { kind: "failed", deploy: "dp-3375" } });
  expect(failed.words).toBe("waiting14 of 49 since dp-3298dp-3375 failed");
  expect(failed.chip.getAttribute("data-state")).toBe("waiting");
  expect(failed.chip.querySelector('[data-spot-held="failed"]')!.getAttribute("href")).toBe("#deploy-dp-3375");
  failed.unmount();
  const red = mountSpot({ kind: "waiting", place: 2, of: 3, since: "dp-1", held: { kind: "ci", ci: "failed", url: "https://ci/run" } });
  expect(red.chip.querySelector('[data-spot-held="ci-failed"]')!.getAttribute("href")).toBe("https://ci/run");
  red.unmount();
  const press = mountSpot({ kind: "waiting", place: null, of: 3, since: "dp-1", held: { kind: "press" } });
  expect(press.words).toBe("waiting3 commits since dp-1waits on Deploy");
  expect(press.chip.querySelector('[data-spot-held="press"]')!.getAttribute("href")).toBe("#deploy-next");
  press.unmount();
  // A deploy open that the queue cannot place is named for what it is, linked to its card; the place links to the change's row.
  const open = mountSpot({ kind: "waiting", place: 2, of: 3, since: "dp-1", held: { kind: "open", deploy: "dp-8", going: false } });
  expect(open.words).toBe("waiting2 of 3 since dp-1dp-8 asked for");
  expect(open.chip.querySelector('[data-spot-held="open"]')!.getAttribute("href")).toBe("#deploy-dp-8");
  expect(open.chip.querySelector("[data-spot-place]")!.getAttribute("href")).toBe("#deploy-next-change");
  open.unmount();
});

test("a deploy that holds the change is named as a link to its card; a deploy link says the deploy's own state", () => {
  const live = mountSpot({ kind: "deploy", deploy: "dp-12", word: "live" });
  expect(live.words).toBe("live in dp-12");
  expect(live.chip.querySelector("[data-spot-deploy]")!.getAttribute("href")).toBe("#deploy-dp-12");
  expect(live.chip.getAttribute("data-state")).toBe("deployed");
  live.unmount();
  const own = mountSpot({ kind: "deploy", deploy: "dp-12", word: "going" }, { kind: "deploy", id: "dp-12" });
  expect(own.words).toBe("going out");
  own.unmount();
});

test("a change not on main says where its run is, linked to its card, never that it is absent", () => {
  const run = mountSpot({ kind: "run", run: { _id: "r1" }, word: "Stopped at Merge", dropped: true }, { kind: "session", id: "jx7b0m0" });
  expect(run.words).toBe("not on mainStopped at Mergeparked");
  expect(run.chip.querySelector("[data-spot-run]")!.getAttribute("href")).toBe("#ship-r1");
  expect(run.chip.getAttribute("data-state")).toBe("waiting");
  run.unmount();
});

test("while what is shipping is read the chip is looking; a change found nowhere is not on this target", () => {
  const reading = mountSpot({ kind: "reading" });
  expect(reading.words).toBe("looking…");
  reading.unmount();
  const absent = mountSpot({ kind: "absent" });
  expect(absent.words).toBe("not on this target");
  expect(absent.chip.getAttribute("data-state")).toBe("missing");
  absent.unmount();
});

// The repository's production pause (DP17): who, why, the rollback and the task that lift it, the migrations that rule
// a revert out, and Lift only for whoever may lift it.
function mountPaused(p: any, canLift: boolean, onLift = () => {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter><Paused p={p} canLift={canLift} now={p.at + 3 * 60_000} onLift={onLift} /></MemoryRouter>));
  return { host, unmount: () => act(() => root.unmount()) };
}

test("a pause by hand says who and why, lifts by them or the Release Captain, and Lift is one press for its holder", () => {
  let lifted = 0;
  const p = { repository: "acme/app", by: "Ana", reason: "errors spiking", at: 1_000_000, lifts: "", rollback: null, until: null };
  const { host, unmount } = mountPaused(p, true, () => lifted++);
  const box = host.querySelector("[data-deploy-paused]")!;
  expect(box.textContent).toContain("Paused");
  expect(box.textContent).toContain("Ana");
  expect(box.textContent).toContain("3m");
  expect(box.querySelector("[data-deploy-pause-reason]")!.textContent).toBe("errors spiking");
  expect(box.querySelector("[data-deploy-pause-lifts]")!.textContent).toBe("Ana or the Release Captain");
  expect(box.querySelector("[data-deploy-pause-migrations]")).toBeNull();
  act(() => (box.querySelector("[data-deploy-lift]") as HTMLButtonElement).click());
  expect(lifted).toBe(1);
  unmount();
  const other = mountPaused(p, false);
  expect(other.host.querySelector("[data-deploy-lift]")).toBeNull();
  other.unmount();
});

test("a rollback's pause names its deploy and task, and a fix forward shows the migrations that rule a revert out", () => {
  const p = { repository: "acme/app", by: "Ana", reason: "Rollback dp-10: checkout broken", at: 1_000_000, lifts: "", rollback: "dp-10", until: { task: "ct-5", kind: "fix_forward", migrations: ["drizzle/0007_x.sql"], commits: 2 } };
  const { host, unmount } = mountPaused(p, false);
  const box = host.querySelector("[data-deploy-paused]")!;
  expect(box.textContent).toContain("dp-10");
  expect(box.querySelector("[data-deploy-pause-lifts]")!.textContent).toContain("ct-5");
  expect(box.querySelector("[data-deploy-pause-lifts]")!.textContent).toContain("fix forward green on main");
  const warn = box.querySelector("[data-deploy-pause-migrations]")!;
  expect(warn.getAttribute("role")).toBe("alert");
  expect(warn.textContent).toContain("No revert: fix forward");
  expect(warn.textContent).toContain("drizzle/0007_x.sql");
  unmount();
});

// The landing, against a pane like the page's: two columns that each scroll, rows placed off their column's middle.
// jsdom lays nothing out, so each element reports the box the test gives it, and a scroll is a recorded call.
describe("landing a link on the Deploys page", () => {
  // landFocus centres on an animation frame; wait for a frame queued after its own, not a fixed delay a loaded host outruns.
  const tick = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  let scrolled: string[] = [];
  function pane() {
    document.body.innerHTML = `<div data-deploy-pane><div class="dpp-body">
      <div data-deploy-col="before" style="overflow-y: auto"><section><ul class="dpp-ship"></ul></section></div>
      <div data-deploy-col="after" style="overflow-y: auto"><section><ul class="dpp-list"></ul></section></div>
    </div></div>`;
    for (const col of document.querySelectorAll("[data-deploy-col]")) (col as any).getBoundingClientRect = () => ({ top: 0, height: 400 });
    scrolled = [];
  }
  function row(where: "before" | "after", id: string, focus = true) {
    const el = document.createElement("li");
    el.className = where === "before" ? "dpp-run" : "dpp-row";
    el.id = id;
    if (focus) el.setAttribute("data-focus", "");
    (el as any).getBoundingClientRect = () => ({ top: 900, height: 20 });
    (el as any).scrollIntoView = () => scrolled.push(id);
    document.querySelector(where === "before" ? ".dpp-ship" : ".dpp-list")!.appendChild(el);
    return el;
  }

  test("a row that arrives after the page opens is brought to the middle of its own column, and flashes", async () => {
    pane();
    const stop = landFocus();
    await tick();
    expect(scrolled).toEqual([]);
    const r = row("after", "c1");
    await tick();
    expect(scrolled).toEqual(["c1"]);
    expect(r.hasAttribute("data-flash")).toBe(true);
    stop();
  });

  test("each column centres its own row; one column takes only its most telling one", async () => {
    pane();
    row("before", "change");
    row("after", "commit");
    row("after", "commit2");
    const stop = landFocus();
    await tick();
    expect(scrolled.sort()).toEqual(["change", "commit"]);
    stop();
  });

  test("a row already in the middle is left where it is", async () => {
    pane();
    const r = row("after", "c1");
    (r as any).getBoundingClientRect = () => ({ top: 190, height: 20 });
    const stop = landFocus();
    await tick();
    expect(scrolled).toEqual([]);
    expect(r.hasAttribute("data-flash")).toBe(true);
    stop();
  });

  test("the viewer's own key ends it: a row arriving afterwards is not scrolled to", async () => {
    pane();
    const stop = landFocus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
    row("after", "late");
    await tick();
    expect(scrolled).toEqual([]);
    stop();
  });

  test("the flash ends when the row's own animation does, not a child's", async () => {
    pane();
    const r = row("after", "c1");
    const child = document.createElement("span");
    r.appendChild(child);
    const stop = landFocus();
    await tick();
    child.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(r.hasAttribute("data-flash")).toBe(true);
    r.dispatchEvent(new Event("animationend", { bubbles: true }));
    expect(r.hasAttribute("data-flash")).toBe(false);
    stop();
  });
});
