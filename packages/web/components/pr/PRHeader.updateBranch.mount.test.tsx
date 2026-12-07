// ct-106610: a pull request the page says is behind its base offers "Update
// branch" where the person can see it. The page header is drawn the way the PR
// page draws it (PRHeader with MergeMenu as its verbs), every menu left closed.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "DocumentFragment", "NodeFilter", "MutationObserver", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "getComputedStyle", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

// Each server call by name; mergeAccess answers "not known" so nothing hinges on it.
const calls: Array<{ name: string; args: any }> = [];
const { getFunctionName } = await import("convex/server");
const convex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convex,
  useAction: (ref: any) => async (args: any) => {
    const name = getFunctionName(ref);
    calls.push({ name, args });
    return name === "prCli:mergeAccess" ? { error: "not in test" } : { ok: true };
  },
  useMutation: (ref: any) => async (args: any) => { calls.push({ name: getFunctionName(ref), args }); },
}));
const realLink = { ...(await import("next/link")) };
mock.module("next/link", () => ({ ...realLink, default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
const realRepoWin = { ...(await import("../repo/RepoWindowControl")) };
mock.module("../repo/RepoWindowControl", () => ({ ...realRepoWin, RepoWindowControl: () => null }));
const realAvatar = { ...(await import("../comments/CommentAvatar")) };
mock.module("../comments/CommentAvatar", () => ({ ...realAvatar, CommentAvatar: () => null }));
const realDeployHook = { ...(await import("../../hooks/usePrDeploy")) };
mock.module("../../hooks/usePrDeploy", () => ({ ...realDeployHook, usePrDeploy: () => ({}) }));
const realWorkflows = { ...(await import("../../hooks/useSyncWorkflows")) };
mock.module("../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, usePullRequestRun: () => null }));
const realDeploy = { ...(await import("./PRDeploy")) };
mock.module("./PRDeploy", () => ({ ...realDeploy, PRDeployBand: () => null, PRReachChip: () => null, PRShipsTo: () => null }));
const realStrip = { ...(await import("./PRShipStrip")) };
mock.module("./PRShipStrip", () => ({ ...realStrip, PRShipStrip: ({ shepherd }: any) => <>{shepherd}</> }));
const realPill = { ...(await import("../EntityIdPill")) };
mock.module("../EntityIdPill", () => ({ ...realPill, EntityIdPill: ({ id, fallback }: any) => <a href={`/conversation/${id}`}>{fallback}</a> }));

const { PRHeader } = await import("./PRHeader");
const { MergeMenu } = await import("./PRActions");

const base = {
  _id: "pr_1", repository: "codecast-sh/codecast", number: 24032, title: "Fix the thing", state: "open",
  head_ref: "fix-thing", base_ref: "main", head_sha: "abc1234def", author_github_username: "sam",
  mergeable: true, mergeable_state: "clean", behind_by: 0,
};

let root: Root;
const render = (pr: Record<string, unknown>) => act(async () => root.render(
  <PRHeader
    pr={{ ...base, ...pr }} repository="codecast-sh/codecast" number={24032} openComments={0}
    sessionChoices={[]} onSetShepherd={() => {}} authed
    actions={<MergeMenu pr={{ ...base, ...pr }} />}
  />,
));
// Anything a person can press (a button or a link) whose name says it updates the branch.
const nameOf = (el: Element) => [el.getAttribute("aria-label"), el.textContent, el.getAttribute("title")].filter(Boolean).join(" ");
const updateControls = () => [...document.querySelectorAll("button, a, [role=button], [role=menuitem]")].filter((el) => /update branch/i.test(nameOf(el)));
const menusOpen = () => document.querySelectorAll("[role=menu]").length;
const updateCalls = () => calls.filter((c) => c.name === "prCli:updateBranch");
const press = (el: Element) => act(async () => { (el as HTMLElement).click(); await new Promise((r) => setTimeout(r, 0)); });

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  calls.length = 0;
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(async () => {
  const { closeDomWindow } = await import("../../test-helpers/domGlobals");
  closeDomWindow(dom as any);
});

describe("a pull request behind its base offers Update branch in plain sight", () => {
  for (const [name, pr] of [
    ["behind by N commits", { behind_by: 3, mergeable_state: "behind" }],
    ["GitHub says behind with no count", { behind_by: 0, mergeable_state: "behind" }],
  ] as const) {
    test(`${name}: the header says behind and an Update branch control is visible with every menu closed`, async () => {
      await render(pr);
      expect(document.body.textContent).toMatch(/Behind/);
      expect(menusOpen()).toBe(0);
      expect(updateControls().length).toBeGreaterThan(0);
    });
  }

  test("pressing it opens the update review and sends nothing; confirming updates the head on screen; closing sends nothing", async () => {
    await render({ behind_by: 3, mergeable_state: "behind" });
    const control = updateControls()[0];
    expect(control).toBeDefined();
    await press(control);
    expect(updateCalls()).toHaveLength(0);
    expect(document.querySelector("[data-switch-confirm]")).not.toBeNull();
    await press(document.querySelector("[data-switch-cancel]")!);
    expect(updateCalls()).toHaveLength(0);
    await press(updateControls()[0]);
    await press(document.querySelector("[data-switch-confirm]")!);
    expect(updateCalls()).toHaveLength(1);
    expect(updateCalls()[0].args).toMatchObject({ repository: "codecast-sh/codecast", number: 24032, expected_head_sha: "abc1234def" });
  });

  // Guards: where the page does not say behind, no update is offered.
  for (const [name, pr] of [
    ["up to date", { behind_by: 0, mergeable_state: "clean" }],
    ["conflicted", { behind_by: 2, mergeable: false, mergeable_state: "dirty" }],
    ["merged", { state: "merged", behind_by: 2, mergeable_state: "behind" }],
    ["closed", { state: "closed", behind_by: 2, mergeable_state: "behind" }],
  ] as const) {
    test(`${name}: no Update branch control`, async () => {
      await render(pr);
      expect(updateControls()).toHaveLength(0);
    });
  }
});
