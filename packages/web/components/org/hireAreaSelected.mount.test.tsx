// ct-103487: in the hire form a picked Area row must say it is picked, to the
// eye and to assistive tech, so a second click that clears it is noticed.
// Today the row's only state is a 14px filled square: the row itself looks the
// same picked or not, and carries no aria-pressed / aria-checked.
import assert from "node:assert/strict";
import { test, mock } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

test("a picked Area row in the hire form shows and announces that it is picked", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const row = (id: string, title: string) => ({ _id: id, title, workspace: "team:fixture-team", status: "active", task_counts: { total: 0, done: 0, in_progress: 0 }, plan_count: 0, doc_count: 0, active_plan_count: 0, created_at: 1, updated_at: 1 });
  const picked = row("project-1", "People & Deals");
  const other = row("project-2", "Strategy");
  const realWorkspace = { ...(await import("../../hooks/useWorkspaceCollection")) };
  mock.module("../../hooks/useWorkspaceCollection", () => ({ ...realWorkspace, useWorkspaceCollection: (key: string) => key === "projects" ? [picked, other] : [] }));
  mock.module("../../hooks/useScopeQueries", () => ({ useScopeSummary: () => ({ data: undefined }) }));
  mock.module("../../hooks/useTakeoverPreviews", () => ({ useTakeoverPreviews: () => ({ byKey: {}, ready: true }) }));
  mock.module("../../hooks/useTemplateHire", () => ({
    useTemplateCatalog: () => ({ templates: [], ready: true }),
    useTemplateInstance: () => ({ instance: null, ready: true }),
    useTemplateActions: () => ({ propose: async () => ({}), markSetup: async () => {}, activate: async () => {}, requestBind: async () => ({}), setLearning: async () => {} }),
    useTemplateLearning: () => ({ learning: { enabled: false, can_change: true, changed_by: null }, ready: true }),
    useInstanceLessons: () => ({ lessons: [], ready: true }),
    sealSecret: async () => ({}),
  }));
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { HireRoleDialog } = await import("./HireRoleDialog");
  const { ORG_FIXTURE } = await import("./orgFixture");
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(<HireRoleDialog open onClose={() => {}} tree={ORG_FIXTURE} meId="fixture-user-me" initialProjects={[picked as any]} onCreate={() => {}} />));
    const areaRow = (title: string) => {
      const el = [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent === `${title}project`);
      assert.ok(el, `Missing Area row "${title}"`);
      return el;
    };
    const selectedState = (el: HTMLElement) => el.getAttribute("aria-pressed") ?? el.getAttribute("aria-checked") ?? el.getAttribute("aria-selected");
    // What the row looks like apart from its 14px square: the row element and its label.
    const look = (el: HTMLElement) => {
      const label = el.querySelector<HTMLElement>(".flex-1") ?? el;
      return JSON.stringify([el.className, el.getAttribute("style") ?? "", label.className, label.getAttribute("style") ?? ""]);
    };

    assert.equal(selectedState(areaRow("People & Deals")), "true", "the picked Area row exposes no selected state (aria-pressed/aria-checked)");
    assert.equal(selectedState(areaRow("Strategy")), "false", "an unpicked Area row should expose aria-pressed/aria-checked=false");
    assert.notEqual(look(areaRow("People & Deals")), look(areaRow("Strategy")), "the picked Area row looks the same as an unpicked one; only the 14px square differs");

    // A second click clears it, and the row says so.
    await act(async () => areaRow("People & Deals").click());
    assert.equal(selectedState(areaRow("People & Deals")), "false", "after the second click the row should announce it is no longer picked");
    assert.equal(look(areaRow("People & Deals")), look(areaRow("Strategy")), "a cleared row should look like an unpicked one");
  } finally {
    await act(async () => root.unmount());
    closeDomWindow(dom);
  }
});
