// /changes over the real store, feeders and components (docs/architecture/changes.md CH13): records and the rows worked
// out from pull requests as one list, in every group; the filters, on screen and in the address; paging back; the
// keyboard; cold, empty, failed and filtered to nothing; and a server that has none of these functions.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/ChangeListPage.mount.test.tsx
import { expect, test } from "bun:test";
import { act } from "react";
import { changeListPage, closed, DAY, landed, MIN, NOW, OTHER, pull, row, run, WS } from "../../../test-helpers/changeListPage";

const { answers, refused, useInboxStore, open, close, address, $, $$, press, pick, inGroup, text, waitFor } = await changeListPage();

test("records and pull requests are one list, grouped by who acts next, then shipped, then closed and folded", async () => {
  const moving = row(1, { title: "Say why a run stopped", branch: "say-why", task_id: "t1" });
  answers["codeChanges:list"] = [moving, landed(2, NOW - DAY, { title: "Shipped one" }), closed(3, NOW - DAY)];
  answers["workflow_runs:shippingRuns"] = { runs: [run(1, { change_id: moving._id, change_short_id: "chg-1" })], shippers: [] };
  answers["pull_requests:getPRsForTimeline"] = [pull(7, { checks_state: "failure" }), pull(8, { merged_at: NOW - 60 * DAY, state: "closed", closed_at: NOW - 60 * DAY, updated_at: NOW - 60 * DAY })];
  await open();
  expect(inGroup("moving")).toEqual(["chg-1"]);
  // Failing checks on a pull request no record holds.
  expect(inGroup("you")).toEqual(["acme/app pr:7"]);
  expect(inGroup("shipped")).toEqual(["chg-2"]);
  expect(inGroup("closed")).toEqual([]);
  expect($('[data-change-group="closed"] [data-change-fold]')!.getAttribute("aria-expanded")).toBe("false");
  const r = $('[data-change-row="chg-1"]')!;
  expect(r.querySelector("a.chl-title")!.getAttribute("href")).toBe("/changes/chg-1");
  expect(r.textContent).toContain("say-why");
  expect(r.querySelectorAll(".chg-pip")).toHaveLength(5);
  // Its word is the lifecycle's.
  expect(r.querySelector(".chg-word")!.textContent).toMatch(/^checking/);
  expect($('[data-change-row="acme/app pr:7"] a.chl-title')!.getAttribute("href")).toBe("/pr/acme/app/7");
  await press($('[data-change-fold="closed"]')!);
  expect(inGroup("closed")).toEqual(["chg-3"]);
  await press($('[data-change-fold="moving"]')!);
  expect(inGroup("moving")).toEqual([]);
});

test("Mine, a repository and a task narrow it; the address names them, and the page opens on them next time", async () => {
  answers["codeChanges:list"] = [row(1, { title: "Mine here" }), row(2, { user_id: OTHER, title: "Another person's" }), row(3, { repository: "acme/other", task_id: "t3" })];
  useInboxStore.setState({ tasks: { t3: { _id: "t3", short_id: "ct-3", title: "The task", workspace: WS } } } as any);
  await open();
  const shown = () => $$(".chl-row").map((r) => r.dataset.changeRow).sort();
  expect(shown()).toEqual(["chg-1", "chg-2", "chg-3"]);
  expect($("[data-change-clear]")).toBeNull();
  await press($("[data-change-mine]")!);
  expect(shown()).toEqual(["chg-1", "chg-3"]);
  expect($("[data-change-mine]")!.getAttribute("aria-pressed")).toBe("true");
  expect(address()).toBe("/changes?mine=1");
  await pick($("[data-change-repo]")!, "acme/other");
  expect(shown()).toEqual(["chg-3"]);
  expect(new URLSearchParams(address().split("?")[1]).get("repo")).toBe("acme/other");
  await close();
  await open();
  expect(shown()).toEqual(["chg-3"]);
  expect(address()).toContain("mine=1");
  await press($("[data-change-clear]")!);
  expect(address()).toBe("/changes");
  await pick($("[data-change-task]")!, "ct-3");
  expect(shown()).toEqual(["chg-3"]);
  expect($('[data-change-row="chg-3"] .chl-task')!.getAttribute("href")).toBe("/tasks/ct-3");
});

test("filtered to nothing says so and offers the way out", async () => {
  answers["codeChanges:list"] = [row(1, { user_id: OTHER })];
  await open("/changes?mine=1");
  expect($$(".chl-row")).toHaveLength(0);
  expect(text()).toContain("No changes match");
  await press($$("button").find((b) => b.textContent === "Clear filters")!);
  expect($$(".chl-row").map((r) => r.dataset.changeRow)).toEqual(["chg-1"]);
});

test("shipped shows its newest, then what is held, then pages back until there is no more; a failed page says so", async () => {
  answers["codeChanges:list"] = Array.from({ length: 100 }, (_, i) => landed(i + 1, NOW - (i + 1) * 60 * MIN));
  answers["codeChanges:finished"] = new Error("down");
  await open();
  const more = () => $('[data-change-group="shipped"] [data-change-more]');
  expect(inGroup("shipped")).toHaveLength(25);
  expect($('[data-change-group="shipped"] .chl-count')!.textContent).toBe("100+");
  expect(more()!.dataset.changeMore).toBe("held");
  for (let i = 0; i < 3; i++) await press(more()!);
  expect(inGroup("shipped")).toHaveLength(100);
  expect(more()!.dataset.changeMore).toBe("older");
  await press(more()!);
  await waitFor(() => more()?.dataset.changeMore === "failed");
  expect(more()!.getAttribute("aria-label")).toContain("Try again");
  answers["codeChanges:finished"] = { page: [landed(200, NOW - 90 * DAY)], isDone: true, continueCursor: "x" };
  await press(more()!);
  await waitFor(() => inGroup("shipped").length === 101);
  expect(inGroup("shipped").at(-1)).toBe("chg-200");
  expect(more()).toBeNull();
  expect($('[data-change-group="shipped"] .chl-count')!.textContent).toBe("101");
});

test("j and k, and the arrows, walk the rows by focus, home and end jump, and the row in focus is a link", async () => {
  answers["codeChanges:list"] = [landed(1, NOW - DAY), landed(2, NOW - 2 * DAY), landed(3, NOW - 3 * DAY)];
  await open();
  const key = async (k: string) => { await act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); }); };
  const on = () => document.activeElement?.closest<HTMLElement>(".chl-row")?.dataset.changeRow ?? null;
  await key("j");
  expect(on()).toBe("chg-1");
  await key("j");
  await key("j");
  await key("j");
  expect(on()).toBe("chg-3");
  await key("k");
  expect(on()).toBe("chg-2");
  await key("ArrowUp");
  expect(on()).toBe("chg-1");
  await key("ArrowDown");
  await key("ArrowDown");
  expect(on()).toBe("chg-3");
  // Past the last row the page keeps the key, to scroll on.
  const past = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
  await act(async () => { document.activeElement!.dispatchEvent(past); });
  expect([on(), past.defaultPrevented]).toEqual(["chg-3", false]);
  // An arrow in a select is the select's own.
  const select = document.body.appendChild(document.createElement("select"));
  await act(async () => select.focus());
  await key("ArrowDown");
  expect(document.activeElement).toBe(select);
  select.remove();
  await key("Home");
  expect(on()).toBe("chg-1");
  await key("End");
  expect(on()).toBe("chg-3");
  expect(document.activeElement!.tagName).toBe("A");
});

test("cold it says it is loading; empty it offers a session; unread it asks again, and draws once answered", async () => {
  answers["codeChanges:list"] = undefined;
  await open();
  expect($("[data-change-cold]")!.getAttribute("aria-busy")).toBe("true");
  expect(text()).not.toContain("No changes yet");
  await close();
  answers["codeChanges:list"] = [];
  await open();
  expect(text()).toContain("No changes yet");
  expect($$("[data-change-group]")).toHaveLength(0);
  expect($$("button").some((b) => b.textContent === "New session")).toBe(true);
  await close();
  delete answers["codeChanges:list"];
  await open();
  expect(text()).toContain("Changes can't be read right now");
  answers["codeChanges:list"] = [landed(1, NOW - DAY)];
  await press($$("button").find((b) => b.textContent === "Try again")!);
  await waitFor(() => inGroup("shipped").length === 1);
  expect(text()).not.toContain("can't be read");
});

test("a server with none of these functions still draws what the store holds, and says what it could not read", async () => {
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ codeChanges: { c1: { ...landed(1, NOW - DAY), _id: "c1" } } } as any);
  await open();
  expect(refused.has("codeChanges:list")).toBe(true);
  expect(inGroup("shipped")).toEqual(["chg-1"]);
  expect($("[data-change-failed] [data-change-retry]")!.getAttribute("aria-label")).toBe("Try again");
  // Nothing older can be asked for.
  expect($("[data-change-more]")).toBeNull();
});

test("an old link to a view of the daily edition goes to the edition; a plain one lists the changes", async () => {
  await open("/changes?d=2026-12-01&story=s_1");
  expect(address()).toBe("/edition?d=2026-12-01&story=s_1");
  await close();
  await open("/changes?repo=acme/app");
  expect(address().startsWith("/changes")).toBe(true);
});
