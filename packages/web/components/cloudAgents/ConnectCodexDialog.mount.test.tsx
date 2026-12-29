// Connect Codex: a new Codex sign-in ends the login in use on every machine
// that has it, so the dialog offers one only when it is needed, and never sends
// it over a login or an API key before the review is confirmed.
// Run: cd packages/web && bun test components/cloudAgents/ConnectCodexDialog.mount.test.tsx
import assert from "node:assert/strict";
import { afterAll, beforeEach, mock, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";

const { JSDOM } = await import("jsdom");
const w = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/", pretendToBeVisual: true }).window as any;
const restore = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement, HTMLButtonElement: w.HTMLButtonElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
  DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
  localStorage: w.localStorage, requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});
afterAll(() => restore());
const React = await import("react");

type Sent = { op: string; device_code?: boolean; replaces?: string };
let sent: Sent[] = [];
let login: Record<string, unknown> = {};
/** What the machine answers a start with when it has something else by then. */
let changed: Record<string, unknown> | null = null;
let device: any;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useMutation: () => async ({ op, device_code, replaces }: Sent) => { sent.push({ op, ...(device_code ? { device_code } : {}), ...(replaces ? { replaces } : {}) }); return { command_id: `${op}${sent.length}` }; },
  useQuery: (_ref: unknown, args: { command_id?: string } | "skip") =>
    args === "skip" || !args?.command_id ? undefined : args.command_id.startsWith("check") ? { state: "done", ...login } : changed ? { state: "done", ...changed } : { state: "done", url: "https://auth.example.com/device", detail: "ABCD-1234" },
}));
mock.module("./machine", () => ({ usePinnedCloudAgentMachine: () => ({ device, machine: device.label }) }));
mock.module("./credentials", () => ({ useCloudAgentConnected: () => () => false }));
mock.module("./parts", () => ({ CloudAgentConnectedSync: () => null, CloudAgentRepoAccessLink: () => null }));

const { ConnectCodexDialog } = await import("./ConnectCodexDialog");
const { createRoot } = await import("react-dom/client");

const q = (sel: string) => w.document.querySelector(sel) as HTMLElement | null;
const click = (sel: string) => React.act(async () => { const el = q(sel); assert.ok(el, `${sel} is on the page`); el.click(); });
const starts = () => sent.filter((s) => s.op === "start");
const COMMAND = "codex login --device-auth";

async function open(state: Record<string, unknown>, remote = false) {
  login = state;
  device = { device_id: "dev1", label: "MacBook", online: true, is_remote: remote };
  const root = createRoot(w.document.getElementById("root"));
  await React.act(async () => root.render(React.createElement(ConnectCodexDialog, { onClose: () => {} })));
  await React.act(async () => {});
  return async () => { await React.act(async () => root.unmount()); };
}
beforeEach(() => { sent = []; changed = null; });

for (const remote of [false, true]) {
  const where = remote ? "a machine with no browser" : "a computer";
  test(`token run out on ${where}: Codex renews it, Check again is the button, no sign-in and no command`, async () => {
    const close = await open({ login: "expired", account: "alex@acme.dev", detail: "it expired Sep 30" }, remote);
    try {
      const text = w.document.body.textContent as string;
      assert.match(text, /Codex renews it the next time it is used there/);
      assert.doesNotMatch(text, /expired/i);
      assert.equal(q("[data-codex-sign-in]"), null);
      assert.ok(!text.includes(COMMAND));
      await click("[data-codex-recheck]");
      assert.deepEqual(sent.map((s) => s.op), ["check", "check"]);
    } finally { await close(); }
  }, 60_000);

  test(`the way out on ${where}: the review says what ends, backing out sends nothing, confirming signs in`, async () => {
    const close = await open({ login: "expired" }, remote);
    try {
      await click("[data-codex-sign-in-again]");
      assert.match(q('[data-switch-row="Ends on"]')!.textContent!, /Every machine that has it/);
      assert.equal(!!q("[data-switch-review] [data-codex-terminal]"), remote, "the command is shown beside the warning, where there is no browser");
      await click("[data-switch-cancel]");
      assert.deepEqual(starts(), []);
      await click("[data-codex-sign-in-again]");
      await click("[data-switch-confirm]");
      assert.deepEqual(starts(), [{ op: "start", ...(remote ? { device_code: true } : {}), replaces: "login" }]);
    } finally { await close(); }
  }, 60_000);

  test(`an API key on ${where}: Sign in opens the review of what changes first`, async () => {
    const close = await open({ login: "signed_out", detail: "Codex there uses an API key." }, remote);
    try {
      assert.ok(!(w.document.body.textContent as string).includes(COMMAND));
      await click("[data-codex-sign-in]");
      assert.deepEqual(starts(), []);
      assert.match(q("[data-switch-shift]")!.textContent!, /API key.*ChatGPT plan/);
      await click("[data-switch-confirm]");
      assert.equal(starts().length, 1);
    } finally { await close(); }
  }, 60_000);

  test(`no login on ${where}: one press signs in`, async () => {
    const close = await open({ login: "signed_out" }, remote);
    try {
      assert.equal(!!q("[data-codex-terminal]"), remote);
      await click("[data-codex-sign-in]");
      assert.equal(q("[data-switch-review]"), null);
      assert.deepEqual(starts().map((s) => s.replaces), ["none"]);
    } finally { await close(); }
  }, 60_000);

  test(`signed in elsewhere since the check, on ${where}: the press starts nothing, and what is there now is reviewed`, async () => {
    changed = { login: "expired", account: "alex@acme.dev" };
    const close = await open({ login: "signed_out" }, remote);
    try {
      await click("[data-codex-sign-in]");
      await React.act(async () => {});
      assert.ok(q("[data-codex-renews]"), "the login that is there now shows");
      assert.equal(q("[data-codex-sign-in]"), null);
      await click("[data-codex-sign-in-again]");
      assert.match(q('[data-switch-row="Ends on"]')!.textContent!, /Every machine that has it/);
      await click("[data-switch-confirm]");
      assert.deepEqual(starts().map((s) => s.replaces), ["none", "login"]);
    } finally { await close(); }
  }, 60_000);
}

test("the code from another device goes through the same review", async () => {
  const close = await open({ login: "expired" });
  try {
    await click("[data-codex-sign-in-again]");
    await click('[data-switch-pick-option="Here, with a code"]');
    assert.deepEqual(starts(), []);
    await click("[data-switch-confirm]");
    assert.deepEqual(starts(), [{ op: "start", device_code: true, replaces: "login" }]);
  } finally { await close(); }
}, 60_000);
