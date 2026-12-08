// A commit's CI page and mark paint from the store (commitCi), fed by ciVerdicts.show. The answers are trimmed copies of
// real ones: fc86970750, red on our runner and on GitHub; 58d63c7116, a partial run of ours green where GitHub was red.
// Only the Convex transport is faked.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const convexReact = await import("convex/react");
const client = { query: async () => ({ url: null }) };
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useConvex: () => client,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));

const answers = new Map<string, any>();
const asked: any[] = [];
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({
  ...noThrow,
  useQueryNoThrow: (fn: any, args: any) => {
    if (getFunctionName(fn) !== "ciVerdicts:show" || args === "skip") return { data: undefined };
    asked.push(args);
    return { data: answers.get(args.sha) };
  },
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { CommitCiPage } = await import("../CommitCiPage");
const { CiMark } = await import("../CiMark");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const RED = "fc8697075061523096c23ba28e6fecafa8791ee6";
const PARTIAL = "58d63c71162a361ed56cee419218c955c8a5b515";
const REPO = "codecast-sh/codecast";
const ghCi = (conclusion: string, at: number) => ({ conclusion, host: null, jobs: [], kind: "workflow", name: "CI", run_id: "1", run_kind: null, started_at: at, status: "completed", updated_at: at, url: "https://github.com/codecast-sh/codecast/actions/runs/1" });

beforeEach(() => {
  asked.length = 0;
  answers.clear();
  answers.set(RED, {
    repository: REPO, sha: RED,
    runs: [
      ghCi("failure", 1795825576000),
      { name: "Desktop (Windows)", kind: "workflow", status: "completed", conclusion: "success", url: "https://github.com/x", run_id: "2", host: null, run_kind: null, started_at: 1795825576001, updated_at: 1795825576001, jobs: [] },
      {
        conclusion: "failure", host: "codecast-ci-1", kind: "runner", name: "codecast-ci", run_id: "castci-fc8697075061-mx151o1v", run_kind: "main", started_at: 1795914000000, status: "completed", updated_at: 1795915292014, url: null,
        jobs: [
          { conclusion: "success", counts: true, failing: [], has_log: true, name: "code_paths", seconds: 5 },
          { conclusion: "failure", counts: true, has_log: true, name: "test-cli.2-3", seconds: 162, note: "Unit tests (cli package): failed", failing: [{ job: "test-cli.2-3", test: "checker = \"bun\" > a run that fails without a diagnostic leaves a failure, and the ask exits 70", assertion: "expect(received).toContain(expected) (Expected to contain: \"Unknown flag \\\"--threads\\\"\")", file: "packages/cli/src/check.bun.test.ts", line: 153, excerpt: "153 |     expect(result.failure).toContain('Unknown flag \"--threads\"');" }] },
          { conclusion: "failure", counts: true, has_log: true, name: "verify", seconds: 2, note: "Require every check: failed", failing: [{ job: "verify", test: null, assertion: null, file: null, line: null, excerpt: "" }] },
          { conclusion: "skipped", counts: false, has_log: false, name: "build-image", seconds: 0, failing: [] },
        ],
      },
    ],
  });
  answers.set(PARTIAL, {
    repository: REPO, sha: PARTIAL,
    runs: [
      ghCi("failure", 1795904621000),
      { conclusion: "success", host: "MacBook-Pro-2", kind: "runner", name: "codecast-ci-darwin-partial", run_id: "castci-58d63c71162a-mx19bk63", run_kind: "main", started_at: 1795921549276, status: "completed", updated_at: 1795922487835, url: null,
        jobs: [{ conclusion: "success", counts: true, failing: [], has_log: true, name: "code_paths", seconds: 3 }, { conclusion: "success", counts: true, failing: [], has_log: true, name: "ci-contract", seconds: 33 }] },
    ],
  });
  useInboxStore.setState({ commitCi: {}, commits: {}, pending: {}, syncRole: "host" } as any);
});

function mount(node: React.ReactNode, path = "/") {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter initialEntries={[path]}>{node}</MemoryRouter>));
  return { host, unmount: () => act(() => root.unmount()) };
}

const text = (host: HTMLElement, sel: string) => [...host.querySelectorAll(sel)].map((x) => x.textContent?.trim());

test("a red commit: ours and GitHub's agree, the failing tests name their assertions, failing jobs lead", () => {
  const { host, unmount } = mount(<CommitCiPage repository={REPO} sha={RED} />);
  expect(asked).toContainEqual({ repository: REPO, sha: RED });
  expect(useInboxStore.getState().commitCi[`${REPO}@${RED}`].runs).toHaveLength(3);
  expect(host.querySelector("[data-ci-agree]")!.getAttribute("data-ci-agree")).toBe("agree");
  expect(host.querySelector("[data-ci-ours]")!.textContent).toContain("2 of 3 jobs red");
  expect(host.querySelector("[data-ci-ours]")!.textContent).toContain("codecast-ci-1");
  expect(text(host, ".ci-fail-test")).toEqual(["checker = \"bun\" > a run that fails without a diagnostic leaves a failure, and the ask exits 70", "Require every check: failed"]);
  expect(text(host, ".ci-where")).toEqual(["packages/cli/src/check.bun.test.ts:153"]);
  expect(host.querySelector(".ci-assert")!.textContent).toContain("Unknown flag");
  expect([...host.querySelectorAll("[data-ci-job]")].map((x) => x.getAttribute("data-ci-job"))).toEqual(["test-cli.2-3", "verify", "code_paths", "build-image"]);
  expect(host.querySelector('[data-ci-job="build-image"] [data-ci-log-open]')).toBeNull();
  expect(text(host, ".ci-others li a")).toEqual(["Desktop (Windows)"]);
  unmount();
});

test("a partial green run against GitHub's red shows the disagreement, and the mark says it", () => {
  const { host, unmount } = mount(<><CommitCiPage repository={REPO} sha={PARTIAL} /><CiMark repository={REPO} sha={PARTIAL} compact /></>);
  expect(host.querySelector("[data-ci-agree]")!.getAttribute("data-ci-agree")).toBe("disagree");
  expect(host.querySelector("[data-ci-ours]")!.textContent).toContain("partial");
  const mark = host.querySelector("[data-ci-mark]")!;
  expect(mark.getAttribute("href")).toBe(`/ci/${REPO}/${PARTIAL}`);
  expect(mark.textContent).toContain("≠ GH");
  unmount();
});

test("a running run shows its clock and the jobs done so far; a commit with no run of ours draws no mark", () => {
  answers.set(PARTIAL, { ...answers.get(PARTIAL), runs: [answers.get(PARTIAL).runs[0], { ...answers.get(PARTIAL).runs[1], status: "in_progress", conclusion: null, started_at: Date.now() - 6 * 60_000, updated_at: Date.now() - 60_000, jobs: [answers.get(PARTIAL).runs[1].jobs[0]] }] });
  answers.set(RED, { repository: REPO, sha: RED, runs: [ghCi("success", 1)] });
  const { host, unmount } = mount(<><CommitCiPage repository={REPO} sha={PARTIAL} /><CiMark repository={REPO} sha={RED} /></>);
  expect(host.querySelector("[data-ci-agree]")!.getAttribute("data-ci-agree")).toBe("pending");
  expect(host.querySelector("[data-ci-live]")!.textContent).toMatch(/^[56]m/);
  expect(host.querySelector("[data-ci-reported]")).not.toBeNull();
  expect(host.querySelector("[data-ci-mark]")).toBeNull();
  unmount();
});

test("a job named in the address opens its log", () => {
  const { host, unmount } = mount(<CommitCiPage repository={REPO} sha={RED} />, `/ci/${REPO}/${RED}?run=codecast-ci&job=test-cli.2-3`);
  expect(host.querySelector('[data-ci-log="test-cli.2-3"]')).not.toBeNull();
  expect(host.querySelector('[data-ci-job="test-cli.2-3"]')!.hasAttribute("data-open")).toBe(true);
  unmount();
});
