// Settings > Machines: a machine that needs its person says so on its closed
// row, and its closed pool counts it; opened, what to do about it comes first.
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { ConvexProvider } from "convex/react";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/settings/devices", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { useInboxStore } = await import("../../../store/inboxStore");
const { machinePools } = await import("@codecast/shared/contracts");
const { MachinePoolRow } = await import("../../../app/settings/devices/page");
const convex = offlineConvexClient("https://example.convex.cloud");

const worker = (n: number, extra: Record<string, unknown> = {}): any => ({
  device_id: `w${n}`, label: `Linux - ip-10-0-0-${n}`, display_name: `Codecast Worker ${n}`, platform: "linux", is_remote: true,
  last_seen: Date.now(), local_project_roots: [], online: true, ...extra,
});
const blocked = { git_pubkey: "ssh-ed25519 AAAA box", git_plane: [{ root: "/home/u/src/app", origin_ok: false, needs_access: true }] };

let root: Root;
const text = () => document.body.textContent ?? "";
const press = (label: string) => act(async () => {
  [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(label))!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
});
const show = (machines: any[], team?: string, at = "/settings/devices") => act(async () => root.render(
  <ConvexProvider client={convex}><MemoryRouter initialEntries={[at]}><MachinePoolRow pool={{ key: "Codecast Worker", name: "Codecast Worker", team, machines }} names={new Map()} /></MemoryRouter></ConvexProvider>,
));

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

test("a healthy pool shows no warning, closed or open", async () => {
  await show([worker(1), worker(2)]);
  expect(document.querySelector("[data-pool-attention]")).toBeNull();
  await press("Codecast Worker");
  expect(document.querySelector("[data-machine-attention]")).toBeNull();
});

test("a closed pool counts the machines that need the person, and each closed row says why", async () => {
  await show([worker(1, { ...blocked, loop_freeze_1h_ms: 900_000 }), worker(2), worker(3, { loop_freeze_1h_ms: 900_000 })]);
  expect(document.querySelector("[data-pool-attention]")!.getAttribute("aria-label")).toBe("2 need attention");
  await press("Codecast Worker");
  expect([...document.querySelectorAll("[data-machine-attention]")].map((e) => e.textContent)).toEqual(["Needs access to app", "frozen 900s/h", "frozen 900s/h"]);
  expect(text()).not.toContain("ssh-ed25519");
});

test("opening the machine shows the key to copy ahead of its settings", async () => {
  await show([worker(1, blocked)]);
  expect(document.querySelector("[data-pool-attention]")!.getAttribute("aria-label")).toBe("1 needs attention");
  await press("Codecast Worker");
  await press("Codecast Worker 1");
  expect(text()).toContain("This machine needs access to app");
  expect(text().indexOf("ssh-ed25519")).toBeLessThan(text().indexOf("SSH host"));
});

test("choosing a team files every machine of the pool, and a pool with a team offers to add the one left out", async () => {
  const filed: unknown[] = [];
  const before = useInboxStore.getState();
  useInboxStore.setState({ teams: [{ _id: "t1", name: "Acme" }, { _id: "t2", name: "Other" }], setRoutingPool: (...a: unknown[]) => { filed.push(a); } } as any);
  try {
    const pool = { team: "t1", name: "Codecast Worker" };
    await show([worker(1), worker(2, { reserved_for: "records" })]);
    await press("Codecast Worker");
    const select = document.querySelector<HTMLSelectElement>("[data-pool-team] select")!;
    await act(async () => { select.value = "t1"; select.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
    expect(filed.splice(0)).toEqual([["w1", pool], ["w2", pool]]);
    // Filed, it is the same row: what the person has open stays open.
    const key = (machines: any[]) => machinePools(machines).pools.map((p) => p.key);
    expect(key([worker(1, { routing_pool: pool }), worker(2, { routing_pool: pool })])).toEqual(key([worker(1), worker(2)]));
    await show([worker(1, { routing_pool: pool }), worker(3)], "t1");
    expect(text()).toContain("Acme");
    await press("Add 1");
    expect(filed).toEqual([["w3", pool]]);
  } finally { useInboxStore.setState({ teams: before.teams, setRoutingPool: before.setRoutingPool } as any); }
});

const signedOut = { gh_watch: { problem: "signed_out", at: Date.now() } };

test("a machine whose gh is signed out says so on its closed row, and opened it shows the command with Copy, in a line", async () => {
  await show([worker(1, signedOut), worker(2)]);
  expect(document.querySelector("[data-pool-attention]")!.getAttribute("aria-label")).toBe("1 needs attention");
  await press("Codecast Worker");
  expect([...document.querySelectorAll("[data-machine-attention]")].map((e) => e.textContent)).toEqual(["gh is signed out"]);
  await press("Codecast Worker 1");
  const card = document.querySelector("[data-gh-watch-card]")!;
  expect(card.querySelector("code")!.textContent).toBe("gh auth login");
  expect([...card.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Copy"]);
  expect(card.getAttribute("title")).toContain("Signs gh in on this machine");
  // The sentence is one line and the command: no paragraph explains it.
  expect(card.querySelectorAll("p")).toHaveLength(0);
  expect(document.querySelectorAll("[data-gh-watch-card]")).toHaveLength(1);
});

test("no access names the repository and shows the same command", async () => {
  await show([worker(1, { gh_watch: { problem: "no_access", repos: ["acme/plans"], at: Date.now() } })]);
  await press("Codecast Worker");
  await press("Codecast Worker 1");
  const card = document.querySelector("[data-gh-watch-card]")!;
  expect(card.textContent).toContain("gh has no access to acme/plans");
  expect(card.querySelector("code")!.textContent).toBe("gh auth login");
});

test("a report gone stale is no one's to act on: no row note and no card", async () => {
  await show([worker(1, { gh_watch: { problem: "signed_out", at: Date.now() - 31 * 60_000 } })]);
  expect(document.querySelector("[data-pool-attention]")).toBeNull();
  await press("Codecast Worker");
  await press("Codecast Worker 1");
  expect(document.querySelector("[data-gh-watch-card]")).toBeNull();
});

test("a link with ?machine=<id> lands on that machine's row, its pool and row open", async () => {
  await show([worker(1), worker(2, signedOut)], undefined, "/settings/devices?machine=w2");
  expect(document.querySelector("[data-gh-watch-card]")).not.toBeNull();
  expect(document.querySelector("[data-machine-row='w2']")).not.toBeNull();
  // Another machine's link leaves the pool closed, and an id that no longer exists opens the page as it is.
  const again = async (at: string) => {
    await act(async () => root.unmount());
    document.body.innerHTML = "<div id='root'></div>";
    root = createRoot(document.getElementById("root")!);
    await show([worker(1), worker(2, signedOut)], undefined, at);
  };
  await again("/settings/devices?machine=gone");
  expect(document.querySelector("[data-gh-watch-card]")).toBeNull();
  await again("/settings/devices");
  expect(document.querySelector("[data-gh-watch-card]")).toBeNull();
});

test("a machine that arrives after the pool was drawn still lands open, scrolled to: the roster fills in late", async () => {
  const scrolled: string[] = [];
  const realScroll = (dom.window as any).Element.prototype.scrollIntoView;
  (dom.window as any).Element.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) { scrolled.push(this.getAttribute("data-machine-row") ?? "?"); };
  try {
    await show([worker(1)], undefined, "/settings/devices?machine=w2");
    expect(document.querySelector("[data-machine-row]")).toBeNull();
    await show([worker(1), worker(2, signedOut)], undefined, "/settings/devices?machine=w2");
    expect(document.querySelector("[data-machine-row='w2']")).not.toBeNull();
    expect(document.querySelector("[data-gh-watch-card]")).not.toBeNull();
    expect(scrolled).toEqual(["w2"]);
  } finally {
    (dom.window as any).Element.prototype.scrollIntoView = realScroll;
  }
});
