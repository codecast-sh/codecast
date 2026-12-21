// A flow named in a session's transcript resolves as `cast flow run` resolves it in that session's checkout
// (hooks/useRepoFlows.ts useSessionCheckoutPool). A union-mobile session's dry run of `change` drew codecast's library
// Ship (PR, CI, merge) because the card read only the workspace's pool; the checkout's own `change` replaces it.
import { afterAll, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { RepoFlow } from "@codecast/shared/contracts/repoFlows";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The feeders are live Convex subscriptions; the hooks paint from the store, which is seeded directly.
const realSyncCollection = { ...(await import("../useSyncCollection")) };
mock.module("../useSyncCollection", () => ({ ...realSyncCollection, useSyncCollection: () => ({ ready: true }) }));

const { useInboxStore } = await import("../../store/inboxStore");
const { useNamedFlow } = await import("../useFlowObject");

const repoChange: RepoFlow = {
  slug: "change", name: "change", kind: "line", label: "Change", description: "Push one commit, CI and review side by side", takes: ["task", "branch"],
  nodes: [{ id: "start", shape: "Mdiamond" }, { id: "land", label: "Land", shape: "parallelogram" }, { id: "done", shape: "Msquare" }] as RepoFlow["nodes"],
  edges: [{ from: "start", to: "land" }, { from: "land", to: "done" }] as RepoFlow["edges"],
};

useInboxStore.setState({
  sessions: { s1: { _id: "s1", git_root: "/um", git_remote_url: "git@github.com:Union-AI/union-mobile.git", team_id: "t1" } },
  repoFlows: { r1: { _id: "r1", root: "/um", repository: "union-ai/union-mobile", flows: [repoChange], updated_at: 1 } },
} as any);

function Probe({ conversationId }: { conversationId?: string }) {
  const { flow } = useNamedFlow("change", conversationId);
  return React.createElement("span", { "data-label": flow?.label ?? "", "data-where": flow?.where ?? "" });
}

async function labelOf(conversationId?: string) {
  const el = document.getElementById("root")!;
  const root = createRoot(el);
  await act(async () => root.render(React.createElement(Probe, { conversationId })));
  const span = el.querySelector("span")!;
  const out = { label: span.getAttribute("data-label"), where: span.getAttribute("data-where") };
  await act(async () => root.unmount());
  return out;
}

test("a session's checkout runs its own change, named for the repository", async () => {
  expect(await labelOf("s1")).toEqual({ label: "Change · union-mobile", where: "repo" });
});

test("with no session the name resolves in the library, as a fence does", async () => {
  expect(await labelOf()).toEqual({ label: "Ship", where: "shipped" });
});
