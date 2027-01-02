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

const mark = (container: HTMLElement) => container.querySelector('[role="img"]');

test("a restricted Jira task carries a quiet mark with its words behind hover, an open one carries nothing", async () => {
  const a = await draw(<RestrictedFact external={{ ...external, restricted: true }} />);
  expect(a.container.textContent).toBe("");
  expect(mark(a.container)!.getAttribute("aria-label")).toBe("Edits stay in Codecast. Restricted in Jira");
  a.root.unmount();
  const b = await draw(<RestrictedFact external={external} />);
  expect(b.container.innerHTML).toBe("");
  b.root.unmount();
});

test("a comment kept here carries a quiet mark with the reason the server stored, and no link", async () => {
  const a = await draw(<CommentProvenance external={{ provider: "jira", not_sent: true, not_sent_why: "restricted" }} />);
  expect(a.container.textContent).toBe("");
  expect(a.container.querySelector("a")).toBeNull();
  expect(mark(a.container)!.getAttribute("aria-label")).toBe("Not sent to Jira. The issue was restricted in Jira");
  a.root.unmount();
  const reasons = { elsewhere: "This task is filed outside the workspace of its Jira project", unsynced: "This project no longer syncs with Jira", failed: "Jira did not accept it" } as const;
  for (const [why, words] of Object.entries(reasons)) {
    const c = await draw(<CommentProvenance external={{ provider: "jira", not_sent: true, not_sent_why: why as keyof typeof reasons }} />);
    expect(mark(c.container)!.getAttribute("aria-label")).toBe(`Not sent to Jira. ${words}`);
    c.root.unmount();
  }
  // A comment kept before the server stored a reason says only that it was not sent.
  const old = await draw(<CommentProvenance external={{ provider: "jira", not_sent: true }} />);
  expect(mark(old.container)!.getAttribute("aria-label")).toBe("Not sent to Jira");
  old.root.unmount();
});

test("a comment from Jira keeps its link and no mark", async () => {
  const b = await draw(<CommentProvenance external={{ provider: "jira", id: "9", url: "https://x/c" }} />);
  expect(b.container.textContent).toBe("from Jira");
  expect(b.container.querySelector("a")!.getAttribute("href")).toBe("https://x/c");
  expect(mark(b.container)).toBeNull();
  b.root.unmount();
});
