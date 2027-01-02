import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { getFunctionName } from "convex/server";
import type { SecretMeta } from "@codecast/shared/contracts/secrets";
import { useInboxStore } from "../../store/inboxStore";
import { syncMetaKey } from "../../hooks/syncMetaKeys";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { VaultRequestCard } from "../conversation/blocks/VaultRequestCard";
import VaultFence from "../secrets/VaultFence";
import { SigninAutofill, SigninRequestFill } from "../secrets/SaveSignin";

// Filling a Vault request from the conversation: the store turns ready
// on Save while the editor keeps the draft and shows the reason on
// a refusal; Decline wakes the asking session only through the confirm; a sign-in request checks the laptop's Chrome first, shows the
// share review only for a found sign-in, and says why when it cannot save.
// Run: cd packages/web && bun test components/__tests__/vaultFill.mount.test.tsx
// Beside other files, run with --isolate (as CI does): a file that loads Radix
// before any DOM exists (secretLedgers.test.ts) leaves the dialog unable to open.

// The preload loads react-dom before this DOM exists, so React takes its old-IE
// path for typed fields: it moves its watch between focused fields with
// attachEvent/detachEvent, which jsdom lacks; without them a second field never gets watched.
w.HTMLElement.prototype.attachEvent = () => {};
w.HTMLElement.prototype.detachEvent = () => {};

// The share review is a Radix dialog, which dispatches the global CustomEvent at the DOM.
const realCustomEvent = globalThis.CustomEvent;
(globalThis as any).CustomEvent = w.CustomEvent;

afterAll(() => {
  (globalThis as any).CustomEvent = realCustomEvent;
  closeDomWindow(dom);
  restoreGlobals();
});

const USER = "user_vault_fill";
const TEAM = "team_vault_fill";

/** A Convex client whose actions and mutations the test answers, and whose query results it sets. */
function fakeConvex() {
  const client = offlineConvexClient();
  const calls: { args: any; answer: (v: any) => void }[] = [];
  const results = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  const pend = (_name: unknown, args: any) => new Promise((answer) => calls.push({ args, answer }));
  (client as any).action = pend;
  (client as any).mutation = pend;
  (client as any).watchQuery = (query: any, args: any) => ({
    onUpdate: (cb: () => void) => (listeners.add(cb), () => listeners.delete(cb)),
    localQueryResult: () => results.get(`${getFunctionName(query)}:${JSON.stringify(args ?? {})}`),
    localQueryLogs: () => undefined,
    journal: () => undefined,
  });
  return {
    client,
    calls,
    setResult: (name: string, args: object, value: unknown) => {
      results.set(`${name}:${JSON.stringify(args)}`, value);
      for (const cb of listeners) cb();
    },
  };
}

function row(over: Partial<SecretMeta>): SecretMeta {
  return {
    _id: "secret_fill_1",
    short_id: "sec-901",
    name: "zz-stripe-test",
    kind: "key",
    status: "requested",
    workspace: `user:${USER}`,
    request_why: "Checkout tests need a test key",
    created_at: 1,
    updated_at: 1,
    ...over,
  } as SecretMeta;
}

beforeEach(() => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  useInboxStore.setState({
    currentUser: { _id: USER, name: "Tester" },
    teams: [{ _id: TEAM, name: "Acme" }],
    teamMembers: [{ user_id: USER, name: "Tester" }, { user_id: "user_other", name: "Other" }],
    machineRoster: [{ device_id: "dev-1", label: "mbp", online: true, is_remote: false, last_seen: 1 }],
    secrets: {},
    syncMeta: {},
  } as any);
});

async function mount(node: React.ReactNode, client: unknown) {
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter><ConvexProvider client={client as any}>{node}</ConvexProvider></MemoryRouter>));
  return {
    // The share review is a dialog, portalled to the body; the rest stays in this mount.
    q: (sel: string) => (container.querySelector(sel) ?? (sel.startsWith("[data-switch") ? w.document.querySelector(sel) : null)) as HTMLElement | null,
    text: () => container.textContent ?? "",
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

/** React (on the old-IE path above) reads the focused field on keyup. */
async function typeInto(el: HTMLInputElement, value: string) {
  await act(async () => {
    el.focus();
    Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new w.Event("input", { bubbles: true }));
    el.dispatchEvent(new w.KeyboardEvent("keyup", { bubbles: true }));
  });
}

async function submitValue(t: Awaited<ReturnType<typeof mount>>) {
  await act(async () => { t.q("[data-vault-value-editor]")!.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true })); });
}

async function fillAndSave(t: Awaited<ReturnType<typeof mount>>) {
  await typeInto(t.q("input[name=vault-value]") as HTMLInputElement, "zz-fixture-value-1234567890");
  await submitValue(t);
}

const stored = () => (useInboxStore.getState() as any).secrets.secret_fill_1 as SecretMeta;

test("Save stages Ready immediately and the card confirms it after acceptance", async () => {
  useInboxStore.getState().stageSecret(row({}));
  const fake = fakeConvex();
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="" isError={false} />, fake.client);
  expect(t.q('[data-vault-request-state="open"]')).not.toBeNull();

  await fillAndSave(t);
  // The action has not answered: the row is ready but the editor is still saving.
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0]!.args.ref).toBe("secret_fill_1");
  expect(stored().status).toBe("ready");
  expect(t.text()).toContain("Saving");

  await act(async () => fake.calls[0]!.answer({ delivered: true }));
  await settle();
  expect(t.text()).toContain("Ready");
  expect(t.q("input[name=vault-value]")).toBeNull();
  expect(stored().status).toBe("ready");
  await t.unmount();
});

test("a refused fill puts the request back, with the reason", async () => {
  useInboxStore.getState().stageSecret(row({}));
  const fake = fakeConvex();
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="" isError={false} />, fake.client);
  await fillAndSave(t);
  expect(stored().status).toBe("ready");

  await act(async () => fake.calls[0]!.answer({ error: "Only the team's members can fill it" }));
  await settle();
  expect(stored().status).toBe("requested");
  expect(t.q('[data-vault-request-state="open"]')).not.toBeNull();
  expect(t.text()).toContain("Only the team's members can fill it");
  expect((t.q("input[name=vault-value]") as HTMLInputElement).value).toBe("zz-fixture-value-1234567890");
  await t.unmount();
});

test("an inline card keeps the draft through a refusal and reveals only after a successful retry", async () => {
  useInboxStore.getState().stageSecret(row({}));
  const fake = fakeConvex();
  const t = await mount(<VaultFence code="sec-901" />, fake.client);
  try {
    const input = t.q("input[name=vault-value]") as HTMLInputElement;
    await fillAndSave(t);
    expect(stored().status).toBe("ready");
    expect(!!t.q("[data-vault-reveal]")).toBe(false);
    expect(t.text()).toContain("Saving");
    await act(async () => fake.calls[0]!.answer({ error: "This request was withdrawn" }));
    await settle();
    expect(t.text()).toContain("This request was withdrawn");
    expect(t.q("input[name=vault-value]")).toBe(input);
    expect(input.value).toBe("zz-fixture-value-1234567890");
    await submitValue(t);
    await act(async () => fake.calls[1]!.answer({ delivered: true }));
    await settle();
    expect(t.q("input[name=vault-value]")).toBeNull();
    expect(t.q("[data-vault-reveal]")).not.toBeNull();
  } finally {
    await t.unmount();
  }
});

test("Decline on the card: a session that asked is woken only through the confirm, then the card rests declined", async () => {
  const sent: unknown[][] = [];
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: unknown[]) => { sent.push([action, ...args]); });
  useInboxStore.getState().stageSecret(row({ requested_from_conversation: "conv_asker" }));
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="" isError={false} />, fakeConvex().client);
  await act(async () => (t.q("[data-vault-request-decline]") as HTMLButtonElement).click());
  expect(t.q("[data-switch-review]")?.getAttribute("data-switch-review")).toBe("Decline zz-stripe-test");
  expect(stored()).toBeDefined();

  await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
  await settle();
  expect(stored()).toBeUndefined();
  expect(sent.find((c) => c[0] === "removeSecret")).toEqual(["removeSecret", "secret_fill_1", "requested"]);
  expect(t.q('[data-vault-request-state="declined"]')).not.toBeNull();
  await t.unmount();
});

test("Decline on a request no session made closes on the press", async () => {
  useInboxStore.getState().stageSecret(row({}));
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="" isError={false} />, fakeConvex().client);
  await act(async () => (t.q("[data-vault-request-decline]") as HTMLButtonElement).click());
  expect(t.q("[data-switch-review]")).toBeNull();
  expect(stored()).toBeUndefined();
  await t.unmount();
});

const signinRow = (over: Partial<SecretMeta> = {}) =>
  row({ _id: "secret_fill_2", name: "zz-vercel-signin", kind: "signin", sites: ["vercel.com"], workspace: `team:${TEAM}`, team_id: TEAM, ...over } as Partial<SecretMeta>);

async function pressChrome(t: Awaited<ReturnType<typeof mount>>) {
  await act(async () => (t.q("[data-vault-signin-chrome]") as HTMLButtonElement).click());
}

test("a card whose short id no longer resolves rests as gone, never as a same-named secret elsewhere", async () => {
  useInboxStore.getState().recordSyncMeta(syncMetaKey("secrets", "viewer"), { backfilledAt: 1 });
  // Same name, another row: a ready secret in the team that the card's request is not.
  useInboxStore.getState().stageSecret(row({ _id: "secret_other", short_id: "sec-77", status: "ready", workspace: `team:${TEAM}` }));
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="Asked for zz-stripe-test (sec-901)" isError={false} />, fakeConvex().client);
  expect(t.q('[data-vault-request-state="gone"]')).not.toBeNull();
  expect(t.text()).not.toContain("Ready");
  await t.unmount();
});

test("a restricted secret the viewer cannot use rests as a locked line: who can use it, and no fill box", async () => {
  useInboxStore.getState().recordSyncMeta(syncMetaKey("secrets", "viewer"), { backfilledAt: 1 });
  useInboxStore.getState().stageSecret(row({ status: "locked", locked: true, workspace: `team:${TEAM}`, access: { team: "none", grants: [{ to: { user: "user_other" }, role: "manage", name: "Other" }] } } as any));
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="Asked for zz-stripe-test (sec-901)" isError={false} />, fakeConvex().client);
  expect(t.q('[data-vault-request-state="locked"]')).not.toBeNull();
  expect(t.text()).toContain("Other can use it");
  expect(t.text()).toContain("asked its managers");
  expect(t.q("input[name=vault-value]")).toBeNull();
  expect(t.text()).not.toContain("Decline");
  await t.unmount();
});

test("a card names its row by short id in any of the viewer's workspaces", async () => {
  useInboxStore.getState().recordSyncMeta(syncMetaKey("secrets", "viewer"), { backfilledAt: 1 });
  useInboxStore.getState().stageSecret(row({ workspace: "team:team_elsewhere" }));
  useInboxStore.setState({ teams: [{ _id: TEAM, name: "Acme" }, { _id: "team_elsewhere", name: "Other" }] } as any);
  const t = await mount(<VaultRequestCard name="zz-stripe-test" kind="key" output="Asked for zz-stripe-test (sec-901)" isError={false} />, fakeConvex().client);
  expect(t.q("input[name=vault-value]")).not.toBeNull();
  await t.unmount();
});

test("a team sign-in: the check finds cookies, the share review opens, confirming saves", async () => {
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  await pressChrome(t);
  expect(fake.calls[0]!.args).toMatchObject({ site: "vercel.com", name: "zz-vercel-signin", device_id: "dev-1", check: true, team_id: TEAM });
  await act(async () => fake.calls[0]!.answer({ command_id: "cmd-check", label: "mbp" }));
  expect(t.q("[data-vault-signin-button]")!.getAttribute("data-vault-signin-button")).toBe("checking");
  // No review before the laptop answers.
  expect(t.q("[data-switch-review]")).toBeNull();

  await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-check" }, { result: JSON.stringify({ host: "vercel.com", cookies: 4, account_hint: "zz@acme.dev" }) }));
  await settle();
  expect(t.q("[data-switch-review]")?.getAttribute("data-switch-review")).toBe("Share your vercel.com sign-in");
  expect(fake.calls).toHaveLength(1);

  await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
  await settle();
  expect(t.q("[data-switch-review]")).toBeNull();
  expect(fake.calls).toHaveLength(2);
  expect(fake.calls[1]!.args.check).toBeUndefined();
  await act(async () => fake.calls[1]!.answer({ command_id: "cmd-save", label: "mbp" }));
  await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-save" }, { result: JSON.stringify({ short_id: "sec-902", name: "zz-vercel-signin", host: "vercel.com", cookies: 4, action: "filled" }) }));
  await settle();
  expect(t.q("[data-vault-signin-state]")?.getAttribute("data-vault-signin-state")).toBe("saved");
  expect(t.text()).toContain("4 cookies");
  await t.unmount();
});

test("two laptops online: the button keeps its laptop, and a press survives their heartbeats", async () => {
  const laptop = (n: number, last_seen: number) => ({ device_id: `dev-${n}`, label: `mbp-${n}`, online: true, is_remote: false, last_seen, ...(n === 2 ? { reserved_for: "own work" } : {}) });
  // Each heartbeat puts the laptop that beat last at the head of the roster.
  const beat = (first: number, second: number) => act(async () => useInboxStore.setState({ machineRoster: [laptop(1, first), laptop(2, second)] } as any));
  await beat(1, 2);
  // The person is at the second laptop, so its Chrome is the one meant, though it is reserved from new work.
  useInboxStore.setState({ localDevice: { viewer: USER, deviceId: "dev-2" } } as any);
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  const face = () => t.q("[data-vault-signin-button]")!.getAttribute("data-vault-signin-button");
  try {
    expect(t.text()).toContain("From my Chrome on mbp-2");
    await beat(3, 2);
    expect(t.text()).toContain("From my Chrome on mbp-2");

    await pressChrome(t);
    // The press shows at once, before the server answers.
    expect(face()).toBe("checking");
    expect(t.text()).toContain("Waiting for mbp-2");
    await beat(3, 4);
    await act(async () => fake.calls[0]!.answer({ command_id: "cmd-check", label: "mbp-2" }));
    await beat(5, 4);
    expect(face()).toBe("checking");
    // It misses a heartbeat while it reads Chrome.
    await act(async () => useInboxStore.setState({ machineRoster: [laptop(1, 6), { ...laptop(2, 4), online: false }] } as any));
    expect(face()).toBe("checking");
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-check" }, { result: JSON.stringify({ host: "vercel.com", cookies: 4 }) }));
    await settle();
    expect(t.q("[data-switch-review]")).not.toBeNull();
    await beat(7, 6);
    expect(t.q("[data-switch-review]")).not.toBeNull();
    await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
    expect(fake.calls.map((c) => c.args.device_id)).toEqual(["dev-2", "dev-2"]);
  } finally {
    await t.unmount();
    useInboxStore.setState({ localDevice: null } as any);
  }
});

test("a checked laptop that goes offline: its 'not signed in' is never shown for another, a failure stays", async () => {
  const laptop = (n: number, online: boolean) => ({ device_id: `dev-${n}`, label: `mbp-${n}`, online, is_remote: false, last_seen: n });
  const roster = (second: boolean) => act(async () => useInboxStore.setState({ machineRoster: [laptop(1, true), laptop(2, second)] } as any));
  useInboxStore.setState({ localDevice: { viewer: USER, deviceId: "dev-2" } } as any);
  await roster(true);
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  try {
    await pressChrome(t);
    await act(async () => fake.calls[0]!.answer({ command_id: "cmd-out", label: "mbp-2" }));
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-out" }, { result: JSON.stringify({ host: "vercel.com", cookies: 0, profile: "Work" }) }));
    await settle();
    expect(t.text()).toContain("on mbp-2");
    await roster(false);
    await settle();
    expect(t.q("[data-vault-signin-state]")).toBeNull();
    expect(t.text()).toContain("From my Chrome on mbp-1");

    await roster(true);
    await pressChrome(t);
    await act(async () => fake.calls[1]!.answer({ command_id: "cmd-gone", label: "mbp-2" }));
    await roster(false);
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-gone" }, { error: "expired_ttl" }));
    await settle();
    expect(t.text()).toContain("mbp-2 never picked it up");
  } finally {
    await t.unmount();
    useInboxStore.setState({ localDevice: null } as any);
  }
});

test("backing out of the share review saves nothing", async () => {
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  await pressChrome(t);
  await act(async () => fake.calls[0]!.answer({ command_id: "cmd-check", label: "mbp" }));
  await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-check" }, { result: JSON.stringify({ host: "vercel.com", cookies: 2 }) }));
  await settle();
  await act(async () => (t.q("[data-switch-cancel]") as HTMLButtonElement).click());
  await settle();
  expect(t.q("[data-switch-review]")).toBeNull();
  expect(fake.calls).toHaveLength(1);
  expect(t.q("[data-vault-signin-button]")!.getAttribute("data-vault-signin-button")).toBe("idle");
  await t.unmount();
});

test("no cookies in Chrome: not signed in, with Check again and a link to the site", async () => {
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  await pressChrome(t);
  await act(async () => fake.calls[0]!.answer({ command_id: "cmd-check", label: "mbp" }));
  await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-check" }, { result: JSON.stringify({ host: "vercel.com", cookies: 0, profile: "Default" }) }));
  await settle();
  expect(t.q("[data-switch-review]")).toBeNull();
  expect(t.q("[data-vault-signin-state]")?.getAttribute("data-vault-signin-state")).toBe("signed-out");
  expect(t.text()).toContain("Not signed in to vercel.com");
  expect(t.text()).toContain("Check again");
  expect(t.q("[data-vault-signin-open]")?.getAttribute("href")).toBe("https://vercel.com");
  await t.unmount();
});

test("a refused request and a laptop that never picks it up each say why", async () => {
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  await pressChrome(t);
  await act(async () => fake.calls[0]!.answer({ error: "That laptop is not yours" }));
  await settle();
  expect(t.q("[data-vault-signin-state]")?.getAttribute("data-vault-signin-state")).toBe("failed");
  expect(t.text()).toContain("That laptop is not yours");

  await pressChrome(t);
  await act(async () => fake.calls[1]!.answer({ command_id: "cmd-late", label: "mbp" }));
  await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-late" }, { error: "expired_ttl" }));
  await settle();
  expect(t.text()).toContain("mbp never picked it up");
  await t.unmount();
});

test("sign-in press shows live stages without flickering, offers Stop only while checking, and surfaces server drops", async () => {
  useInboxStore.setState({
    machineRoster: [
      { device_id: "dev-1", label: "macOS - MacBook-Pro-182", display_name: "MacBook Pro", online: true, is_remote: false, last_seen: 2 },
      { device_id: "dev-2", label: "macOS - MacBook-Pro-9", display_name: "MacBook Pro", online: true, is_remote: false, last_seen: 1 },
    ],
  } as any);
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow()} />, fake.client);
  try {
    // Disambiguates identical display names and clears Modern's wrapper padding so no yellow edge is unclickable.
    expect(t.text()).toContain("From my Chrome on MacBook Pro (MacBook-Pro-182)");
    expect(t.q("[data-vault-signin-button]")!.className).toContain("modern:px-0");

    // 1. Sending stage right on press, with Stop available while checking (read-only) and no redundant progress note.
    await pressChrome(t);
    expect(t.q("[data-vault-signin-button]")?.getAttribute("data-vault-signin-stage")).toBe("sending");
    expect(t.text()).toContain("Waiting for MacBook Pro (MacBook-Pro-182)");
    expect(t.q("[data-vault-signin-progress]")).toBeNull();
    expect(t.q("[data-vault-signin-stop]")).not.toBeNull();

    // 2. Queued stage once command_id lands, even before getCommandResult resolves (must not flicker to Reading Chrome).
    await act(async () => fake.calls[0]!.answer({ command_id: "cmd-stage", label: "macOS - MacBook-Pro-182" }));
    expect(t.q("[data-vault-signin-button]")?.getAttribute("data-vault-signin-stage")).toBe("queued");
    expect(t.text()).toContain("Waiting for MacBook Pro (MacBook-Pro-182)");
    expect(t.text()).not.toContain("Reading Chrome");

    // 3. Working stage once the daemon claims the command.
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-stage" }, { claimed_at: 1234 }));
    expect(t.q("[data-vault-signin-button]")?.getAttribute("data-vault-signin-stage")).toBe("working");
    expect(t.text()).toContain("Reading Chrome on MacBook Pro (MacBook-Pro-182)");

    // 4. Stop aborts checking immediately and drops any late answer.
    await act(async () => (t.q("[data-vault-signin-stop]") as HTMLButtonElement).click());
    expect(t.q("[data-vault-signin-button]")!.getAttribute("data-vault-signin-button")).toBe("idle");
    expect(t.q("[data-vault-signin-button]")?.getAttribute("data-vault-signin-stage")).toBeNull();
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-stage" }, { result: JSON.stringify({ host: "vercel.com", cookies: 4 }) }));
    await settle();
    expect(t.q("[data-switch-review]")).toBeNull();

    // 5. A missing command_id or null getCommandResult fails visibly instead of spinning forever.
    await pressChrome(t);
    await act(async () => fake.calls[1]!.answer({}));
    await settle();
    expect(t.q("[data-vault-signin-state]")?.getAttribute("data-vault-signin-state")).toBe("failed");
    expect(t.text()).toContain("Could not reach MacBook Pro (MacBook-Pro-182)");

    await pressChrome(t);
    await act(async () => fake.calls[2]!.answer({ command_id: "cmd-null", label: "macOS - MacBook-Pro-182" }));
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-null" }, null));
    await settle();
    expect(t.q("[data-vault-signin-state]")?.getAttribute("data-vault-signin-state")).toBe("failed");
    expect(t.text()).toContain("Lost touch with MacBook Pro (MacBook-Pro-182)");

    // 6. Once confirmed and saving, Stop is NOT offered because the save still runs on the laptop.
    await pressChrome(t);
    await act(async () => fake.calls[3]!.answer({ command_id: "cmd-ok", label: "macOS - MacBook-Pro-182" }));
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-ok" }, { claimed_at: 1, result: JSON.stringify({ host: "vercel.com", cookies: 3 }) }));
    await settle();
    await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
    expect(t.q("[data-vault-signin-button]")!.getAttribute("data-vault-signin-button")).toBe("saving");
    expect(t.q("[data-vault-signin-stop]")).toBeNull();
    await act(async () => fake.calls[4]!.answer({ command_id: "cmd-save-ok", label: "macOS - MacBook-Pro-182" }));
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-save-ok" }, { claimed_at: 2, result: JSON.stringify({ short_id: "sec-903", name: "zz-vercel-signin", host: "vercel.com", cookies: 3, action: "filled" }) }));
    await settle();
    expect(t.q("[data-vault-signin-state]")?.getAttribute("data-vault-signin-state")).toBe("saved");
  } finally {
    await t.unmount();
  }
});

test("a sign-in request card stays mounted when the row turns ready mid-save and settles on the command result (team and personal)", async () => {
  for (const kind of ["team", "personal"] as const) {
    const sRow = signinRow(
      kind === "team"
        ? { _id: "secret_fill_2", short_id: "sec-902", requested_from_conversation: "conv_asker" }
        : { _id: "secret_fill_p", short_id: "sec-904", workspace: `user:${USER}`, team_id: undefined, requested_from_conversation: "conv_asker" },
    );
    useInboxStore.getState().stageSecret(sRow);
    const fake = fakeConvex();
    const t = await mount(<VaultRequestCard name="zz-vercel-signin" kind="signin" output={`Asked for zz-vercel-signin (${sRow.short_id})`} isError={false} />, fake.client);
    try {
      await pressChrome(t);
      await act(async () => fake.calls[0]!.answer({ command_id: `cmd-card-check-${kind}`, label: "mbp" }));
      await act(async () => fake.setResult("users:getCommandResult", { command_id: `cmd-card-check-${kind}` }, { claimed_at: 1, result: JSON.stringify({ host: "vercel.com", cookies: 2 }) }));
      await settle();
      if (kind === "team") {
        await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
      } else {
        // Personal requests save directly with no share review.
        expect(t.q("[data-switch-review]")).toBeNull();
      }
      await act(async () => fake.calls[1]!.answer({ command_id: `cmd-card-save-${kind}`, label: "mbp" }));
      await act(async () => fake.setResult("users:getCommandResult", { command_id: `cmd-card-save-${kind}` }, { claimed_at: 2 }));
      expect(t.text()).toContain("Saving from mbp");
      // Decline stays hidden while saving for both team and personal requests.
      expect(t.q("[data-vault-request-decline]")).toBeNull();

      // The server writes the secret and pushes status=ready BEFORE getCommandResult finishes: the card must stay mounted.
      await act(async () => useInboxStore.getState().stageSecret({ ...sRow, status: "ready" }));
      expect(t.q("[data-vault-signin-button]")!.getAttribute("data-vault-signin-button")).toBe("saving");
      expect(t.text()).toContain("Saving from mbp");

      // Once the command reports saved, the card releases its hold and shows Ready.
      await act(async () => fake.setResult("users:getCommandResult", { command_id: `cmd-card-save-${kind}` }, { claimed_at: 2, result: JSON.stringify({ short_id: sRow.short_id, name: "zz-vercel-signin", host: "vercel.com", cookies: 2, action: "filled" }) }));
      await settle();
      expect(t.q("[data-vault-signin-button]")).toBeNull();
      expect(t.text()).toContain("Ready");
    } finally {
      await t.unmount();
    }
  }
});

test("ValueEditor holds the request on sign-in save (team and personal) and never guesses delivered", async () => {
  const { ValueEditor } = await import("../secrets/ValueForm");
  for (const kind of ["team", "personal"] as const) {
    const sRow = signinRow(
      kind === "team"
        ? { _id: "secret_fill_3", short_id: "sec-903", requested_from_conversation: "conv_asker" }
        : { _id: "secret_fill_3p", short_id: "sec-905", workspace: `user:${USER}`, team_id: undefined, requested_from_conversation: "conv_asker" },
    );
    const fake = fakeConvex();
    const events: unknown[] = [];
    const t = await mount(
      <ValueEditor
        row={sRow}
        mode="fulfill"
        onStart={() => events.push("start")}
        onFilling={(v) => events.push(["filling", v])}
        onDone={(res) => events.push(["done", res])}
      />,
      fake.client,
    );
    try {
      await pressChrome(t);
      await act(async () => fake.calls[0]!.answer({ command_id: `cmd-ve-check-${kind}`, label: "mbp" }));
      await act(async () => fake.setResult("users:getCommandResult", { command_id: `cmd-ve-check-${kind}` }, { claimed_at: 1, result: JSON.stringify({ host: "vercel.com", cookies: 2 }) }));
      await settle();
      if (kind === "team") {
        await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
      }
      expect(events).toEqual(["start", ["filling", true]]);
      await act(async () => fake.calls[1]!.answer({ command_id: `cmd-ve-save-${kind}`, label: "mbp" }));
      await act(async () => fake.setResult("users:getCommandResult", { command_id: `cmd-ve-save-${kind}` }, { claimed_at: 2, result: JSON.stringify({ short_id: sRow.short_id, name: "zz-vercel-signin", host: "vercel.com", cookies: 2, action: "filled" }) }));
      await settle();
      expect(events).toEqual(["start", ["filling", true], ["filling", false], ["done", {}]]);
    } finally {
      await t.unmount();
    }
  }
});

test("SigninAutofill tells apart two laptops sharing a display name and grants the picked device_id", async () => {
  useInboxStore.setState({
    machineRoster: [
      { device_id: "mbp-a", label: "macOS - MacBook-Pro-182", display_name: "MacBook Pro", online: true, is_remote: false, last_seen: 2 },
      { device_id: "mbp-b", label: "macOS - MacBook-Pro-9", display_name: "MacBook Pro", online: true, is_remote: false, last_seen: 1 },
    ],
  } as any);
  const fake = fakeConvex();
  const t = await mount(<SigninAutofill team={{ id: TEAM, name: "Acme" }} asked={2} />, fake.client);
  try {
    await act(async () => (t.q("[data-vault-signin-autofill] button") as HTMLButtonElement).click());
    const review = t.q("[data-switch-review]")!;
    const second = [...review.querySelectorAll("button")].find((b) => b.textContent === "MacBook Pro (MacBook-Pro-9)");
    expect(second).toBeDefined();
    await act(async () => (second as HTMLButtonElement).click());
    await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.args).toEqual({ team_id: TEAM, device_id: "mbp-b" });
  } finally {
    await t.unmount();
  }
});

/** A Vault that is admins only: Tester is a member, Other its admin. */
const adminsOnlyVault = () => useInboxStore.setState((s: any) => ({
  clientState: { ...s.clientState, ui: { ...(s.clientState?.ui ?? {}), active_team_id: TEAM } },
  teams: [{ _id: TEAM, name: "Acme", vault_admins_only: true }],
  teamMembers: [{ _id: USER, name: "Tester", role: "member" }, { _id: "user_other", name: "Other", role: "admin" }, { _id: "user_third", name: "Third", role: "member" }].map((m) => ({ ...m, roster_team: TEAM })),
}));

test("admins only: taking the last chip off a request saves what the picker then shows, the admins and the person who asked", async () => {
  const { ValueEditor } = await import("../secrets/ValueForm");
  adminsOnlyVault();
  const admins = { to: { admins: true as const }, role: "manage" as const };
  for (const asker of [undefined, "user_third"]) {
    const kept = asker ? [{ to: { user: asker }, role: "use" as const, name: "Third" }] : [];
    const fake = fakeConvex();
    const t = await mount(
      <ValueEditor row={row({ workspace: `team:${TEAM}`, team_id: TEAM, requested_by: asker, access: { team: "none", grants: [{ ...admins, name: "Team admins" }, ...kept] } } as any)} mode="fulfill" />,
      fake.client,
    );
    try {
      expect(t.q("[data-vault-only-admins]")).toBeNull();
      await act(async () => (t.q('[data-vault-only] button[aria-label="Remove Team admins"]') as HTMLButtonElement).click());
      expect(t.q("[data-vault-only-admins]")).not.toBeNull();
      if (asker) expect(t.q("[data-vault-fill-proposal]")!.textContent).toContain("Third asked for it");
      await fillAndSave(t);
      expect(fake.calls[0]!.args.access).toEqual({ team: "none", grants: [...(asker ? [{ to: { user: asker }, role: "use" }] : []), admins] });
    } finally {
      await t.unmount();
    }
  }
});

test("admins only: a request the switch has not reached is filled for the admins its picker shows, with no edit", async () => {
  const { ValueEditor } = await import("../secrets/ValueForm");
  adminsOnlyVault();
  const fake = fakeConvex();
  const t = await mount(<ValueEditor row={row({ workspace: `team:${TEAM}`, team_id: TEAM } as any)} mode="fulfill" />, fake.client);
  try {
    expect(t.q("[data-vault-only-admins]")).not.toBeNull();
    await fillAndSave(t);
    expect(fake.calls[0]!.args.access).toEqual({ team: "none", grants: [{ to: { admins: true }, role: "manage" }] });
  } finally {
    await t.unmount();
  }
});

test("admins only: a request the switch has not reached names its asker beside the admins, unless they are one", async () => {
  const { ValueEditor } = await import("../secrets/ValueForm");
  adminsOnlyVault();
  const asked = (requested_by: string, requested_by_name: string) => row({ workspace: `team:${TEAM}`, team_id: TEAM, requested_by, requested_by_name } as any);
  for (const [id, name, line] of [["user_third", "Third", "Third asked for it · Can use"], ["user_other", "Other", null], ["user_gone", "Gone", null], [USER, "Tester", null]] as const) {
    const fake = fakeConvex();
    const t = await mount(<ValueEditor row={asked(id, name)} mode="fulfill" />, fake.client);
    try {
      expect(t.q("[data-vault-only-admins]")).not.toBeNull();
      expect(t.q("[data-vault-fill-proposal]")?.textContent ?? null).toBe(line);
      await fillAndSave(t);
      // The server keeps the asker; the fill sends what was picked.
      expect(fake.calls[0]!.args.access).toEqual({ team: "none", grants: [{ to: { admins: true }, role: "manage" }] });
    } finally {
      await t.unmount();
    }
  }
});

test("admins only: a sign-in request the switch has not reached is reviewed with its asker among who signs in", async () => {
  adminsOnlyVault();
  const fake = fakeConvex();
  const t = await mount(<SigninRequestFill row={signinRow({ requested_by: "user_third", requested_by_name: "Third" })} />, fake.client);
  try {
    await pressChrome(t);
    await act(async () => fake.calls[0]!.answer({ command_id: "cmd-asker-check", label: "mbp" }));
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-asker-check" }, { claimed_at: 1, result: JSON.stringify({ host: "vercel.com", cookies: 2 }) }));
    await settle();
    const review = t.q("[data-switch-review]")!;
    expect(review.textContent).toContain("Only Team admins, Third");
    // Tester, who saves it, the one admin, and Third.
    expect(review.querySelector(`[data-switch-figure="people's agents sign in as you"]`)!.textContent).toBe("3");
    await act(async () => (t.q("[data-switch-confirm]") as HTMLButtonElement).click());
    await settle();
    expect(fake.calls[1]!.args.access).toEqual({ team: "none", grants: [{ to: { admins: true }, role: "manage" }] });
  } finally {
    await t.unmount();
  }
});

test("admins only: an edited proposal names whoever asked once the audience shown leaves them out", async () => {
  const { ValueEditor } = await import("../secrets/ValueForm");
  adminsOnlyVault();
  // Other, an admin, asked: the proposal holds them through the admins, with no grant of their own.
  const access = { team: "none", grants: [{ to: { admins: true }, role: "manage", name: "Team admins" }, { to: { user: "user_third" }, role: "use", name: "Third" }] };
  const fake = fakeConvex();
  const t = await mount(<ValueEditor row={row({ workspace: `team:${TEAM}`, team_id: TEAM, requested_by: "user_other", requested_by_name: "Other", access } as any)} mode="fulfill" />, fake.client);
  try {
    expect(t.q("[data-vault-fill-proposal]")).toBeNull();
    await act(async () => (t.q('[data-vault-only] button[aria-label="Remove Team admins"]') as HTMLButtonElement).click());
    expect(t.q("[data-vault-fill-proposal]")!.textContent).toBe("Other asked for it · Can use");
    await fillAndSave(t);
    expect(fake.calls[0]!.args.access).toEqual({ team: "none", grants: [{ to: { user: "user_third" }, role: "use" }] });
  } finally {
    await t.unmount();
  }
});

test("a sign-in request in a team other than the open workspace is reviewed without a count, never with the open one's", async () => {
  adminsOnlyVault();
  const team = "team_elsewhere";
  useInboxStore.setState((s: any) => ({ teams: [...s.teams, { _id: team, name: "Elsewhere", vault_admins_only: true }] }));
  const over = { workspace: `team:${team}`, team_id: team, requested_by: "user_far", requested_by_name: "Far" } as any;
  for (const access of [undefined, { team: "none", grants: [{ to: { admins: true }, role: "manage", name: "Team admins" }] }, { team: "use", grants: [] }] as any[]) {
    const fake = fakeConvex();
    const t = await mount(<SigninRequestFill row={signinRow({ ...over, access })} />, fake.client);
    try {
      await pressChrome(t);
      await act(async () => fake.calls[0]!.answer({ command_id: "cmd-far", label: "mbp" }));
      await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-far" }, { claimed_at: 1, result: JSON.stringify({ host: "vercel.com", cookies: 2 }) }));
      await settle();
      const review = t.q("[data-switch-review]")!;
      expect(review.querySelector(`[data-switch-figure="people's agents sign in as you"]`)!.textContent).toBe("?");
      expect(review.querySelector('[data-switch-row="How many people"]')!.textContent).toContain("Elsewhere");
      if (access?.team !== "use") expect(review.textContent).toContain("Only Team admins, Far");
    } finally {
      await t.unmount();
    }
  }
});

test("admins only: saving a sign-in that names nobody is reviewed as shared with the admins", async () => {
  const { SaveSigninDialog } = await import("../secrets/SaveSignin");
  adminsOnlyVault();
  const fake = fakeConvex();
  const t = await mount(<SaveSigninDialog scope={{ team: { id: TEAM, name: "Acme" } } as any} rows={[]} onClose={() => {}} />, fake.client);
  const inBody = (sel: string) => w.document.body.querySelector(sel) as HTMLElement;
  try {
    await typeInto(inBody("[data-vault-signin-site]") as HTMLInputElement, "vercel.com");
    await act(async () => inBody("[data-vault-signin-chrome]").click());
    await act(async () => fake.calls[0]!.answer({ command_id: "cmd-admins-check", label: "mbp" }));
    await act(async () => fake.setResult("users:getCommandResult", { command_id: "cmd-admins-check" }, { claimed_at: 1, result: JSON.stringify({ host: "vercel.com", cookies: 2 }) }));
    await settle();
    const review = inBody("[data-switch-review]");
    expect(review.textContent).toContain("Only Team admins");
    // Tester, who saves it, and the one admin.
    expect(review.querySelector(`[data-switch-figure="people's agents sign in as you"]`)!.textContent).toBe("2");
    expect(inBody("[data-switch-confirm]").textContent).toContain("Share with them");
    // The save carries what was confirmed, so a switch turned off before the laptop runs it opens nothing.
    await act(async () => inBody("[data-switch-confirm]").click());
    await settle();
    expect(fake.calls[1]!.args.access).toEqual({ team: "none", grants: [{ to: { admins: true }, role: "manage" }] });
  } finally {
    await t.unmount();
  }
});
