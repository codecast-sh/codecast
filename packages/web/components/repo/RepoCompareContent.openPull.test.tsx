// ct-105168: a GitHub compare link opens the app's own compare page, so that page is where a person who was told
// "open the PR from the compare link" lands. It must offer an "Open pull request" action (GitHub's open-a-PR form,
// compare/<base>...<head>?expand=1, in a new tab, or an in-app flow) whenever head is ahead of base, including
// while the comparison is loading, failed or too large; and none when there is nothing to open.
// Only the transport is faked: the compare read, the router and the diff body.
import { afterAll, expect, mock, test } from "bun:test";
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
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));
mock.module("next/navigation", () => ({ useRouter: () => ({ push() {}, replace() {} }) }));
mock.module("../FileDiffLayout", () => ({ FileDiffLayout: () => <div data-diff /> }));
mock.module("../../hooks/useDiffAddress", () => ({ useDiffAddress: () => ({ flow: undefined }) }));

let read: any = null;
mock.module("../../hooks/useRepoBrowse", () => ({ useRepoCompare: () => read }));

const { createRoot } = await import("react-dom/client");
const { RepoCompareContent } = await import("./RepoCompareContent");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const comparison = (over: any = {}) => ({
  total_commits: 2, ahead_by: 2, behind_by: 0, truncated: false,
  commits: [{ sha: "a".repeat(40), message: "feat: x", author_login: "dev" }],
  files: [{ filename: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n-a\n+b" }],
  ...over,
});

const PR_FORM = "https://github.com/acme/app/compare/main...feat%2Fx?expand=1";

function render(state: any) {
  read = state;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<RepoCompareContent repository="acme/app" base="main" head="feat/x" family={"repo" as any} />));
  const action = [...host.querySelectorAll("a,button")].find((el) => /open (a )?pull request/i.test(el.textContent ?? "")) as HTMLElement | undefined;
  return { action, done: () => { act(() => root.unmount()); host.remove(); } };
}

function expectOpensPrForm(action: HTMLElement | undefined) {
  expect(action, "the compare page offers no \"Open pull request\" action").toBeDefined();
  if (action!.tagName === "A") {
    expect(action!.getAttribute("href")).toBe(PR_FORM);
    expect(action!.getAttribute("target")).toBe("_blank");
  }
}

test("a loaded comparison with head ahead of base offers Open pull request", () => {
  const { action, done } = render({ ready: true, pending: false, error: null, data: comparison() });
  expectOpensPrForm(action);
  done();
});

test("a comparison too large to show still offers Open pull request", () => {
  const { action, done } = render({ ready: true, pending: false, error: null, data: comparison({ truncated: true }) });
  expectOpensPrForm(action);
  done();
});

test("a comparison that failed to load still offers Open pull request", () => {
  const { action, done } = render({ ready: false, pending: false, error: new Error("boom"), data: undefined });
  expectOpensPrForm(action);
  done();
});

test("head not ahead of base offers no Open pull request", () => {
  const { action, done } = render({ ready: true, pending: false, error: null, data: comparison({ ahead_by: 0, total_commits: 0, commits: [], files: [] }) });
  if (action) expect(action.hasAttribute("disabled") || action.getAttribute("aria-disabled") === "true").toBe(true);
  done();
});
