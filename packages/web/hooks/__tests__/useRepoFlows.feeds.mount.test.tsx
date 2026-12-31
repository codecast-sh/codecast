// A session's pool is fed by two queries at once, its checkout's and its workspace's, into one collection: whichever
// answers last, the picker draws what `cast flow run` runs there. The answers here go through the real store; only the
// subscription is stood in for.
import { afterAll, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useMountEffect } from "../useMountEffect";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const { useInboxStore } = await import("../../store/inboxStore");
/** What the server answers each repoFlows query, and which of them last. */
let answers: Record<string, any[]> = {};
let last = "";
const real = { ...(await import("../useSyncCollection")) };
mock.module("../useSyncCollection", () => ({
  ...real,
  useSyncCollection: (key: string, query: any, args: unknown, opts?: any) => {
    const name = getFunctionName(query);
    useMountEffect(() => {
      if (key !== "repoFlows" || args === "skip") return;
      const feed = () => useInboxStore.getState().syncTable(key as any, structuredClone(answers[name] ?? []), opts?.syncOpts);
      if (name === last) queueMicrotask(feed); else feed();
    });
    return { ready: true };
  },
}));
const { useSessionCheckoutPool } = await import("../useRepoFlows");

const node = (id: string) => ({ id, label: id, type: id === "start" ? "start" : id === "done" ? "exit" : "command" });
const flow = (slug: string, over = {}) => ({ slug, name: slug, kind: "line", label: slug, description: null, takes: ["branch"], nodes: ["start", "land", "done"].map(node), edges: [{ from: "start", to: "land" }, { from: "land", to: "done" }], ...over });
const main = (flows: any[]) => ({ _id: "main:team:t1:acme/app", root: "main:acme/app", repository: "acme/app", space: "team:t1", flows, updated_at: 1 });

async function change() {
  useInboxStore.setState({ currentUser: { _id: "u1" }, repoFlows: {}, sessions: { s1: { _id: "s1", git_root: "/never-reported", git_remote_url: "git@github.com:acme/app.git", team_id: "t1" } } } as any);
  let pool: any[] = [];
  const Probe = () => { pool = useSessionCheckoutPool("s1").pool; return null; };
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(<Probe />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  await act(async () => root.unmount());
  return pool.find((f) => f.slug === "change");
}

for (const [who, name] of [["the checkout's", "repoFlows:forCheckout"], ["the workspace's", "repoFlows:forWorkspace"]]) {
  test(`a repository that lands straight on main keeps its cut of the stock flow when ${who} answer comes last`, async () => {
    last = name;
    // The server gives the two one row with one content (convex repoFlows.test.ts).
    const row = main([flow("change", { decided_from: "change", facts: { ship_mode: "direct" } })]);
    answers = { "repoFlows:forCheckout": [row], "repoFlows:forWorkspace": [row] };
    expect((await change())?.nodes.length).toBe(3);
  });

  test(`a checkout's report standing in for a default branch never hides a newer one when ${who} answer comes last`, async () => {
    last = name;
    answers = {
      "repoFlows:forCheckout": [{ _id: "c2", root: "/new", repository: "acme/app", flows: [flow("change", { label: "Newer" })], updated_at: 9 }],
      "repoFlows:forWorkspace": [{ ...main([flow("change", { label: "Older" })]), _id: "newest:team:t1:acme/app", stand_in: true, updated_at: 5 }],
    };
    expect((await change())?.label).toBe("Newer");
  });
}
