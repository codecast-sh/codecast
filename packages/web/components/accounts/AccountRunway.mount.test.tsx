import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import type { ProviderPool } from "@codecast/shared/contracts/accountRunway";
import { installModernDom } from "../../test-helpers/modernDom";
import { replaceGlobals } from "../../test-helpers/globals";

installModernDom("https://app.test/settings/account-pool");
const restore = replaceGlobals({ indexedDB: new IDBFactory(), IDBKeyRange });
afterAll(restore);
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { getFunctionName } = await import("convex/server");
const { MemoryRouter } = await import("react-router");
const { api } = await import("@codecast/convex/convex/_generated/api");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { settingsDataKey } = await import("../../lib/settingsData");
const { answerKey, answerScope, keepAnswer } = await import("../../lib/queryAnswers");
const { AccountRunways, AccountRunwayWarning } = await import("./AccountRunway");
const { AddAccountDialogHost } = await import("../AddAccountDialog");

const H = 3_600_000, D = 24 * H;
const VIEWER = "viewer";
let host: HTMLDivElement, root: ReturnType<typeof createRoot>, client: any;
let calls: { name: string; args: any }[] = [];

const usage = (week: number, session = 0) => ({ fetched_at: Date.now(), weekly: { percent: week, resets_at: Date.now() + 5 * D }, session: { percent: session, resets_at: Date.now() + 3 * H } });
const account = (label: string, over: object = {}) => ({ key: label, label, state: "usable" as const, usage: usage(40), ...over });
const pool = (provider: "claude" | "codex", accounts: any[], week: number): ProviderPool => ({ provider, accounts, pace: { week, session: 0, since: Date.now() - D }, line: [] });
const device = (id: string, over: object = {}) => ({ device_id: id, label: `Mac ${id}`, online: true, is_remote: false, adds_accounts: true, profiles: [], ...over });

const seed = (pools: ProviderPool[], devices: object[] = [], localId: string | null = null) => {
  useInboxStore.setState({
    clientStateInitialized: true, currentUser: { _id: VIEWER } as any, addAccount: null,
    localDevice: localId ? { viewer: VIEWER, deviceId: localId } : null,
    settingsData: { [settingsDataKey("accountProfiles", VIEWER)!]: { value: { devices } } } as any,
  });
  keepAnswer(answerKey(answerScope(useInboxStore.getState()), api.usageHistory.pool, {}), pools);
};
const render = (what: React.ReactNode) => act(async () => root.render(<MemoryRouter><ConvexProvider client={client}>{what}<AddAccountDialogHost /></ConvexProvider></MemoryRouter>));
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const press = (text: string) => act(async () => button(text)!.click());

beforeEach(() => {
  calls = [];
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  client = offlineConvexClient("https://example.convex.cloud");
  client.mutation = async (ref: any, args: any) => { calls.push({ name: getFunctionName(ref), args }); return {}; };
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  useInboxStore.setState({ addAccount: null });
  host.remove(); void client.close();
});

test("the view says when each provider runs out, and which accounts are no room", async () => {
  seed([
    pool("claude", [account("one@x.com"), account("kept@x.com", { state: "reserved", reserved_for: "reviews" }), account("out@x.com", { state: "signed_out", usage: null })], 6),
    pool("codex", [account("gpt@x.com")], 0.1),
  ]);
  await render(<AccountRunways />);
  const claude = host.querySelector("[data-runway=claude]")!;
  expect(claude.getAttribute("data-runway-state")).toBe("short");
  expect(claude.textContent).toContain("Runs out in 10h");
  expect(claude.textContent).toContain("1 of 1 account with room · next reset in 5d");
  expect([...claude.querySelectorAll("[data-runway-account]")].map((r) => r.getAttribute("data-runway-account"))).toEqual(["usable", "reserved", "signed_out"]);
  expect(claude.textContent).toContain("kept for reviews");
  const codex = host.querySelector("[data-runway=codex]")!;
  expect(codex.textContent).toContain("Room all week");
  expect(codex.textContent).not.toContain("next reset");
});

test("an account not read for days is not room, and its week draws no number", async () => {
  const silent = { fetched_at: Date.now() - 100 * 86400_000, weekly: { percent: 53, resets_at: Date.now() - 93 * 86400_000 } };
  seed([pool("claude", [account("one@x.com"), account("old@x.com", { usage: silent })], 6)]);
  await render(<AccountRunways />);
  expect(host.textContent).toContain("1 of 2 accounts with room · 1 not read");
  const row = [...host.querySelectorAll("[data-runway-account]")].find((r) => r.textContent!.includes("old@x.com"))!;
  expect(row.textContent).toBe("old@x.com––");
});

test("full accounts beside one not read lately still warn, without calling it full or showing its old number", async () => {
  const old = (week: number) => ({ ...usage(week, week), fetched_at: Date.now() - 2 * D });
  seed([pool("claude", [account("full@x.com", { usage: usage(100) }), account("old@x.com", { usage: old(10) }), account("spent@x.com", { usage: old(100) })], 1)]);
  await render(<><AccountRunways /><AccountRunwayWarning /></>);
  const view = host.querySelector("[data-runway=claude]")!;
  expect(view.getAttribute("data-runway-state")).toBe("empty");
  expect(view.textContent).toContain("No known room0 of 3 accounts with room · 1 not read");
  const row = (label: string) => [...view.querySelectorAll("[data-runway-account]")].find((r) => r.textContent!.includes(label))!.textContent;
  expect(row("old@x.com")).toBe("old@x.com––");
  expect(row("spent@x.com")).toContain("100%5d");
  const warning = host.querySelector("[data-runway-warning]")!.textContent;
  expect(warning).toContain("No Claude account is known to have room · 1 not read · next reset in 5d");
  expect(button("Add account")).toBeTruthy();
});

test("the warning is silent while there is room or no reading, and offers Add account when it runs out", async () => {
  seed([pool("claude", [account("one@x.com")], 0.1), pool("codex", [account("gpt@x.com", { usage: null })], 1)]);
  await render(<AccountRunwayWarning />);
  expect(host.textContent).toBe("");
  await act(async () => root.render(null));
  seed([pool("claude", [account("one@x.com", { usage: usage(100) })], 1), pool("codex", [account("gpt@x.com")], 0.1)]);
  await render(<AccountRunwayWarning />);
  expect(host.textContent).toContain("No Claude account has room · next reset in 5d");
  expect(host.textContent).not.toContain("Codex");
  await press("Add account");
  expect(useInboxStore.getState().addAccount).toBe("claude");
});

test("adding on this machine starts at once, and ends on the account it became", async () => {
  const mine = device("a"), other = device("b", { is_remote: true });
  seed([], [other, mine], "a");
  await render(null);
  await act(async () => useInboxStore.getState().setAddAccount("claude"));
  expect(calls).toEqual([{ name: "accountSwitch:requestLoginFlow", args: { device_id: "a", add: "claude" } }]);
  expect(document.body.textContent).toContain("Starting the sign-in on Mac a");
  const flow = { status: "pending", add: "claude", started_at: Date.now() };
  await act(async () => seedDevices([other, { ...mine, add_flow: flow }]));
  expect(document.body.textContent).toContain("Waiting for you to sign in");
  await press("Start over");
  expect(calls.at(-1)!.args).toEqual({ device_id: "a", add: "claude", force: true });
  await act(async () => seedDevices([other, { ...mine, profiles: [{ name: "new", email: "new@x.com" }], add_flow: { ...flow, started_at: flow.started_at + 1, status: "confirmed", email: "new@x.com", profile: "new", finished_at: Date.now() } }]));
  expect(document.body.textContent).toContain("new@x.com added");
  await press("Use it on your other machines");
  expect(document.body.textContent).toContain("Mint a token for new@x.com");
});

test("away from every machine it asks which, and the sign-in finishes here", async () => {
  seed([], [device("a"), device("b")]);
  await render(null);
  await act(async () => useInboxStore.getState().setAddAccount("codex"));
  expect(calls).toEqual([]);
  await press("Sign in");
  expect(calls[0]!.args).toEqual({ device_id: "a", add: "codex", open_browser: false });
  await act(async () => seedDevices([device("a", { add_flow: { status: "pending", add: "codex", started_at: Date.now(), url: "https://auth.example.com/device", code: "ABCD-EFGH" } }), device("b")]));
  expect(document.body.textContent).toContain("ABCD-EFGH");
  expect(document.querySelector("a[href='https://auth.example.com/device']")).toBeTruthy();
});

test("an account that was here already, and a machine too old to add one, say so", async () => {
  const flow = { status: "pending", add: "claude", started_at: Date.now() };
  seed([], [device("a", { add_flow: flow })], "a");
  await render(null);
  await act(async () => useInboxStore.getState().setAddAccount("claude"));
  expect(calls).toEqual([]);
  await act(async () => seedDevices([device("a", { add_flow: { ...flow, status: "confirmed", email: "one@x.com", already: true, finished_at: Date.now() } })]));
  expect(document.body.textContent).toContain("one@x.com is already here.");
  expect(button("Try again")).toBeTruthy();
  await act(async () => useInboxStore.getState().setAddAccount(null));
  seedDevices([device("a", { adds_accounts: false })]);
  await act(async () => useInboxStore.getState().setAddAccount("claude"));
  expect(document.body.textContent).toContain("Update codecast on Mac a to add an account.");
  expect(button("Sign in")).toBeUndefined();
  expect(calls).toEqual([]);
});

function seedDevices(devices: object[]) {
  useInboxStore.setState({ settingsData: { [settingsDataKey("accountProfiles", VIEWER)!]: { value: { devices } } } as any });
}
