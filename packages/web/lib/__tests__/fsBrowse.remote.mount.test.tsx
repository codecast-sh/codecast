import { dom, w, restoreGlobals } from "../../components/__tests__/fixtures/composeDom";
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";

// The picker's listing of another of the person's machines: through the backend when the loopback is not that machine,
// the loopback untouched when it is, one request in flight with the newest text winning, and no machine's answer or
// silence ever standing for another's.
// Run: bun test --isolate lib/__tests__/fsBrowse.remote.mount.test.tsx

let endpoint: { port: number; token: string; deviceId: string; tmux: boolean } | null = null;
let discoveries = 0;
/** Milliseconds the look for this machine's daemon takes. */
let discoveryDelay = 0;
const realEndpoint = { ...(await import("../terminal/endpoint")) };
mock.module("../terminal/endpoint", () => ({ ...realEndpoint, getTerminalEndpoint: async () => { discoveries++; if (discoveryDelay) await new Promise((r) => setTimeout(r, discoveryDelay)); return endpoint; } }));
const realContract = { ...(await import("@codecast/shared/contracts/browseFolders")) };
mock.module("@codecast/shared/contracts/browseFolders", () => ({ ...realContract, BROWSE_WAIT_MS: 1_200 }));

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getFunctionName } from "convex/server";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { resetFsBrowse, useDirListing, useDirSearch } from "../fsBrowse";
import { resetRemoteFolders } from "../remoteFolders";
import { useInboxStore } from "../../store/inboxStore";

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

type Dev = "dev-a" | "dev-b";
const listingOf = (home: string, path: string, names: string[]) => ({ home, path, exists: true, dirs: names.map((n) => ({ name: n, path: `${path}/${n}`, repo: false })) });

let asked: { name: string; args: any }[] = [];
/** What each machine's daemon answers, by the path asked: B through the backend, A through the loopback. */
const disk: Record<Dev, Record<string, any>> = {
  "dev-a": { "/home/a/src": listingOf("/home/a", "/home/a/src", ["only-on-a"]), "/home/a/other": listingOf("/home/a", "/home/a/other", ["second-on-a"]) },
  "dev-b": { "/home/b": listingOf("/home/b", "/home/b", ["src", "other"]), "/home/b/src": listingOf("/home/b", "/home/b/src", ["only-on-b"]), "/home/b/other": listingOf("/home/b", "/home/b/other", ["second"]) },
};
let remoteMode: "answer" | "silent" | "old" | "offline" = "answer";
let answerDelayPolls = 0;
const commands = new Map<string, { path?: string; q?: string; polls: number }>();
let seq = 0;

const convex: any = {
  mutation: async (ref: any, args: any) => {
    asked.push({ name: getFunctionName(ref), args });
    if (remoteMode === "offline") throw new Error("That machine is offline");
    const id = `cmd${++seq}`;
    commands.set(id, { path: args.folder, q: args.q, polls: 0 });
    return { command_id: id };
  },
  query: async (ref: any, args: any) => {
    asked.push({ name: getFunctionName(ref), args });
    const c = commands.get(args.command_id)!;
    c.polls++;
    if (remoteMode === "silent" || c.polls <= answerDelayPolls) return { executed_at: undefined, claimed_at: null };
    if (remoteMode === "old") return { executed_at: 1, error: "Unknown command: browse_folders" };
    if (c.q !== undefined) return { executed_at: 1, result: JSON.stringify({ home: "/home/b", dirs: [{ name: "found-on-b", path: "/home/b/found-on-b", repo: true }] }) };
    return { executed_at: 1, result: JSON.stringify(disk["dev-b"][c.path!.startsWith("~") ? "/home/b" + c.path!.slice(1) : c.path!] ?? { home: "/home/b", path: c.path, exists: false, dirs: [] }) };
  },
};
const mutations = () => asked.filter((a) => a.name === "users:requestBrowseFolders");

const realFetch = globalThis.fetch;
let loopbackHits: string[] = [];
/** The loopback machine's home as the picker is told it, which another machine's "~" must never use. */
let probeHome: string | undefined;
/** Milliseconds the loopback holds back its answer for a path, or for a search ("find"). */
let loopbackDelay: Record<string, number> = {};
beforeEach(() => {
  endpoint = null;
  discoveries = 0;
  discoveryDelay = 0;
  useInboxStore.setState({ currentUser: null, localDevice: null } as any);
  asked = [];
  commands.clear();
  seq = 0;
  loopbackHits = [];
  probeHome = undefined;
  loopbackDelay = {};
  remoteMode = "answer";
  answerDelayPolls = 0;
  resetRemoteFolders();
  resetFsBrowse();
  globalThis.fetch = (async (url: string) => {
    const u = new URL(url);
    loopbackHits.push(u.pathname + u.search);
    const path = u.searchParams.get("path") ?? "";
    const delay = loopbackDelay[u.pathname === "/fs/find" ? "find" : path];
    if (delay) await new Promise((r) => setTimeout(r, delay));
    if (u.pathname === "/fs/find") return new Response(JSON.stringify({ home: "/home/a", dirs: [{ name: "found-on-a", path: "/home/a/found-on-a", repo: false }] }));
    return new Response(JSON.stringify(disk["dev-a"][path] ?? { home: "/home/a", path, exists: false, dirs: [] }));
  }) as any;
});
afterEach(() => { globalThis.fetch = realFetch; });

type Mounted = { root: Root; text: () => string; set: (p: { query?: string; device?: string | null; search?: string | null }) => Promise<void> };

async function mount(initial: { query: string; base?: string; device: string | null; search?: string | null }): Promise<Mounted> {
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  let props = { ...initial, search: initial.search ?? null };
  function Probe() {
    const list = useDirListing(convex, props.query, probeHome, props.base, { enabled: true, deviceId: props.device });
    const found = useDirSearch(convex, props.search, { enabled: props.search !== null, deviceId: props.device });
    return createElement("div", { "data-state": JSON.stringify({ names: list.listing?.dirs.map((d) => d.name) ?? null, home: list.home, unreachable: !!list.unreachable, asking: !!list.asking, found: found ? { q: found.query, names: found.dirs.map((d) => d.name), unavailable: !!found.unavailable, unreachable: !!found.unreachable } : null }) });
  }
  const render = () => act(async () => { root.render(createElement(Probe)); });
  await render();
  return {
    root,
    text: () => container.querySelector("[data-state]")!.getAttribute("data-state")!,
    set: async (p) => { props = { ...props, ...p }; await render(); },
  };
}
const state = (m: Mounted) => JSON.parse(m.text());
/** Wait (in steps) for something that happens in its own time, up to a bound. */
async function until(cond: () => unknown, ms = 1_300): Promise<void> {
  for (let waited = 0; waited < ms && !cond(); waited += 50) await settle(50);
}
const settle = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });

test("a machine that is not the one on the loopback is listed through the backend, with its own home", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  const m = await mount({ query: "~/", device: "dev-b" });
  await settle(1_000);
  expect(mutations().map((a) => a.args)).toEqual([{ device_id: "dev-b", op: "dirs", folder: "~" }]);
  expect(loopbackHits).toEqual([]);
  expect(state(m)).toMatchObject({ names: ["src", "other"], home: "/home/b" });
  expect(mutations()).toHaveLength(1);
  await m.set({ query: "/home/b/src/" });
  await settle(900);
  expect(state(m)).toMatchObject({ names: ["only-on-b"], home: "/home/b", unreachable: false });
  await act(async () => m.root.unmount());
});

test("the machine on the loopback is listed there and the backend is never asked", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await settle(300);
  expect(state(m)).toMatchObject({ names: ["only-on-a"], home: "/home/a", unreachable: false });
  expect(mutations()).toEqual([]);
  await act(async () => m.root.unmount());
});

test("a machine that answered on the loopback is waited for there, however slow its next answer", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await settle(300);
  loopbackDelay["/home/a/other"] = 1_100;
  await m.set({ query: "/home/a/other/" });
  await settle(1_500);
  expect(state(m)).toMatchObject({ names: ["second-on-a"], unreachable: false });
  expect(mutations()).toEqual([]);
  await act(async () => m.root.unmount());
});

test("the machine the browser runs on is asked only there on first use, however slow its listing or search", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  loopbackDelay = { "/home/a/src": 1_100, find: 1_100 };
  const m = await mount({ query: "/home/a/src/", device: "dev-a", search: "fo" });
  await until(() => state(m).names && state(m).found.names.length, 3_000);
  expect(state(m)).toMatchObject({ names: ["only-on-a"], found: { names: ["found-on-a"] } });
  expect(mutations()).toEqual([]);
  await act(async () => m.root.unmount());
});

test("a daemon here that gives no listing is unreachable, not asked through the backend", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  globalThis.fetch = (async () => { throw new DOMException("too slow", "TimeoutError"); }) as any;
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await until(() => state(m).unreachable);
  expect(state(m)).toMatchObject({ names: null, unreachable: true });
  await settle(900);
  expect(mutations()).toEqual([]);
  await act(async () => m.root.unmount());
});

test("while it is not settled which machine this is, nothing is sent; a look that finds it here sends nothing at all", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  discoveryDelay = 1_200;
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await until(() => state(m).names, 3_000);
  expect(state(m).names).toEqual(["only-on-a"]);
  expect(mutations()).toEqual([]);
  await act(async () => m.root.unmount());
});

test("the window's own machine, found by another part of the app, is asked only on the loopback", async () => {
  useInboxStore.setState({ currentUser: { _id: "user_a" }, localDevice: { viewer: "user_a", deviceId: "dev-a" } } as any);
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await until(() => state(m).unreachable);
  await settle(500);
  expect(mutations()).toEqual([]);
  // Another machine is asked at once: nothing is left to look for.
  const looks = discoveries;
  await m.set({ query: "/home/b/src/", device: "dev-b" });
  await until(() => state(m).names, 3_000);
  expect(state(m).names).toEqual(["only-on-b"]);
  expect(discoveries).toBe(looks);
  await act(async () => m.root.unmount());
});

test("after a look that found no daemon here, a slow second look does not hold up another machine's folders", async () => {
  const m = await mount({ query: "/home/b/src/", device: "dev-b" });
  await until(() => state(m).names, 3_000);
  const realNow = Date.now;
  Date.now = () => realNow() + 31_000;
  try {
    discoveryDelay = 5_000;
    await m.set({ query: "/home/b/other/" });
    await until(() => state(m).names?.[0] === "second", 2_000);
    expect(state(m).names).toEqual(["second"]);
    expect(discoveries).toBeGreaterThan(1);
  } finally {
    Date.now = realNow;
  }
  await act(async () => m.root.unmount());
});

test("a bare name is not asked of another machine under a folder of this one, once that machine said its home", async () => {
  const m = await mount({ query: "~/", device: "dev-b", base: "/home/a/src" });
  await until(() => state(m).names, 3_000);
  await m.set({ query: "oth" });
  await settle(600);
  expect(mutations().map((a) => a.args.folder)).toEqual(["~"]);
  await act(async () => m.root.unmount());
});

test("with no loopback daemon at all the machine is asked through the backend", async () => {
  const m = await mount({ query: "/home/b/src/", device: "dev-b" });
  await settle(1_300);
  expect(state(m)).toMatchObject({ names: ["only-on-b"], unreachable: false });
  expect(mutations()).toHaveLength(1);
  await act(async () => m.root.unmount());
});

test("one machine's cached listing never answers for another", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await settle(300);
  expect(state(m).names).toEqual(["only-on-a"]);
  // The same text for B: A's listing is not shown, B is asked for it.
  await m.set({ device: "dev-b" });
  expect(state(m).names).toBeNull();
  await settle(1_200);
  expect(mutations().map((a) => a.args.device_id)).toEqual(["dev-b"]);
  expect(state(m).names).not.toEqual(["only-on-a"]);
  // And back: A's own answer is still held for A.
  await m.set({ device: "dev-a" });
  expect(state(m).names).toEqual(["only-on-a"]);
  await act(async () => m.root.unmount());
});

test("the answers of a search are one machine's too", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  const m = await mount({ query: "", device: "dev-a", search: "fo" });
  await settle(300);
  expect(state(m).found).toMatchObject({ names: ["found-on-a"] });
  await m.set({ device: "dev-b" });
  expect(state(m).found).toMatchObject({ q: "", names: [] });
  await settle(1_300);
  expect(state(m).found).toMatchObject({ q: "fo", names: ["found-on-b"], unreachable: false });
  expect(mutations().map((a) => a.args)).toEqual([{ device_id: "dev-b", op: "find", q: "fo" }]);
  await act(async () => m.root.unmount());
});

test("no loopback answer for one machine (a miss in the last 30s) does not silence the other", async () => {
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await settle(1_300);
  // dev-a has no loopback daemon and, being asked through the backend, answers nothing it holds: a miss was recorded.
  expect(discoveries).toBeGreaterThan(0);
  await m.set({ query: "/home/b/src/", device: "dev-b" });
  await settle(1_300);
  expect(state(m)).toMatchObject({ names: ["only-on-b"], unreachable: false });
  await act(async () => m.root.unmount());
});

test("the newest text wins and one request is in flight", async () => {
  answerDelayPolls = 3;
  const m = await mount({ query: "/home/b/src/", device: "dev-b" });
  await settle(900);
  await m.set({ query: "/home/b/other/" });
  await settle(2_000);
  expect(state(m)).toMatchObject({ names: ["second"] });
  // The first request stopped being polled once the second text took over.
  const firstPolls = commands.get("cmd1")!.polls;
  await settle(900);
  expect(commands.get("cmd1")!.polls).toBe(firstPolls);
  expect(mutations().map((a) => a.args.folder)).toEqual(["/home/b/src", "/home/b/other"]);
  await act(async () => m.root.unmount());
});

test("typing quickly asks once, after the longer pause", async () => {
  const m = await mount({ query: "/home/b/s", device: "dev-b" });
  await settle(100);
  await m.set({ query: "/home/b/sr" });
  await settle(100);
  await m.set({ query: "/home/b/src/" });
  expect(mutations()).toEqual([]);
  await settle(1_300);
  expect(mutations().map((a) => a.args.folder)).toEqual(["/home/b/src"]);
  await act(async () => m.root.unmount());
});

test("a machine that does not answer in time is unreachable, with the sign shown while it was asked", async () => {
  remoteMode = "silent";
  const m = await mount({ query: "/home/b/src/", device: "dev-b" });
  await until(() => state(m).asking);
  expect(state(m)).toMatchObject({ asking: true, unreachable: false });
  await settle(2_000);
  expect(state(m)).toMatchObject({ names: null, unreachable: true, asking: false });
  await act(async () => m.root.unmount());
});

test("an old daemon is unreachable, and is not asked again", async () => {
  remoteMode = "old";
  const m = await mount({ query: "/home/b/src/", device: "dev-b" });
  await settle(1_300);
  expect(state(m)).toMatchObject({ names: null, unreachable: true });
  expect(mutations()).toHaveLength(1);
  await m.set({ query: "/home/b/other/" });
  await settle(1_300);
  expect(mutations()).toHaveLength(1);
  expect(state(m)).toMatchObject({ names: null, unreachable: true });
  await act(async () => m.root.unmount());
});

test("an offline machine is unreachable and a backend that throws never breaks the render", async () => {
  remoteMode = "offline";
  const m = await mount({ query: "/home/b/src/", device: "dev-b" });
  await settle(1_300);
  expect(state(m)).toMatchObject({ names: null, unreachable: true });
  await act(async () => m.root.unmount());
});

test("a picker with no routed machine never asks the backend", async () => {
  const m = await mount({ query: "/home/a/src/", device: null });
  await settle(1_300);
  expect(mutations()).toEqual([]);
  expect(state(m)).toMatchObject({ unreachable: true });
  await act(async () => m.root.unmount());
});

test("another machine's ~ is its own, never the home the loopback machine has", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  probeHome = "/home/a";
  const m = await mount({ query: "~/", device: "dev-b" });
  await settle(1_000);
  expect(mutations()[0].args).toMatchObject({ device_id: "dev-b", folder: "~" });
  await act(async () => m.root.unmount());
});

test("once a machine has said its home, ~ is spelled out with it and the answer is kept under both spellings", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  const m = await mount({ query: "~/", device: "dev-b" });
  await until(() => state(m).names);
  await settle(700);
  expect(mutations()).toHaveLength(1);
  await m.set({ query: "~/src/" });
  await until(() => mutations().length > 1);
  expect(mutations()[1].args).toMatchObject({ folder: "/home/b/src" });
  await until(() => state(m).names?.[0] === "only-on-b");
  expect(state(m)).toMatchObject({ names: ["only-on-b"] });
  await act(async () => m.root.unmount());
});

test("a slow answer for text that was replaced never draws over the newer listing", async () => {
  endpoint = { port: 4001, token: "t", deviceId: "dev-a", tmux: true };
  loopbackDelay = { "/home/a/src": 600 };
  const m = await mount({ query: "/home/a/src/", device: "dev-a" });
  await until(() => loopbackHits.length > 0);
  await m.set({ query: "/home/a/other/" });
  await until(() => state(m).names?.[0] === "second-on-a");
  expect(state(m)).toMatchObject({ names: ["second-on-a"] });
  await settle(900);
  expect(state(m)).toMatchObject({ names: ["second-on-a"] });
  await act(async () => m.root.unmount());
});
