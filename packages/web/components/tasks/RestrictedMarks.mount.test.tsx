import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { RestrictedFact } = await import("./IssueLink");
const { CommentProvenance } = await import("./IssueLink");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const external = { provider: "jira", id: "1", identifier: "ABC-1", url: "https://x/ABC-1", remote_updated_at: 0, synced_at: 0 } as any;

async function draw(node: any) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return { container, root };
}

test("a restricted Jira task says its edits stay here, an open one says nothing", async () => {
  const a = await draw(<RestrictedFact external={{ ...external, restricted: true }} />);
  expect(a.container.textContent).toBe("Edits stay in Codecast");
  a.root.unmount();
  const b = await draw(<RestrictedFact external={external} />);
  expect(b.container.textContent).toBe("");
  b.root.unmount();
});

test("a comment kept here carries Not sent to Jira and no link, one from Jira keeps its link", async () => {
  const a = await draw(<CommentProvenance external={{ provider: "jira", not_sent: true }} />);
  expect(a.container.textContent).toBe("Not sent to Jira");
  expect(a.container.querySelector("a")).toBeNull();
  a.root.unmount();
  const b = await draw(<CommentProvenance external={{ provider: "jira", id: "9", url: "https://x/c" }} />);
  expect(b.container.textContent).toBe("from Jira");
  expect(b.container.querySelector("a")!.getAttribute("href")).toBe("https://x/c");
  b.root.unmount();
});
