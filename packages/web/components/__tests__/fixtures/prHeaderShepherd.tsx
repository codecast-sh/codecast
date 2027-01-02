import assert from "node:assert/strict";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "http://localhost/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "MutationObserver", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useAction: () => () => {} }));
mock.module("next/link", () => ({ default: ({ children, ...props }: any) => <a {...props}>{children}</a> }));
mock.module("../../repo/RepoWindowControl", () => ({ RepoWindowControl: () => null }));
mock.module("../../comments/CommentAvatar", () => ({ CommentAvatar: () => null }));
// The production band's hooks boot the store (localStorage, IndexedDB), which this DOM-less process has none of.
mock.module("../../../hooks/usePrDeploy", () => ({ usePrDeploy: () => ({}) }));
// The run review reads the store too: this header renders with no run.
mock.module("../../../hooks/useSyncWorkflows", () => ({ usePullRequestRun: () => null }));
// So does the change it carries.
mock.module("../../../hooks/useChangeOfCode", () => ({ usePullChange: () => null }));
mock.module("../../../lib/ship/changePage", () => ({ reviewOnHead: () => null, reviewEarlier: () => null }));
mock.module("../../pr/PRDeploy", () => ({ PRDeployBand: () => null, PRReachChip: () => null, PRShipsTo: () => null }));
// An open PR's shepherd sits in its Shipping strip, whose run read needs Convex: the strip here is the shepherd it is handed.
mock.module("../../pr/PRShipStrip", () => ({ PRShipStrip: ({ shepherd }: any) => <>{shepherd}</> }));
// The words come from the store's locale, which this process does not boot: English, as the keys read.
mock.module("../../../hooks/useI18n", () => ({ useT: () => (message: string, vars?: Record<string, string>) => message.replace(/\{(\w+)\}/g, (_, k) => vars?.[k] ?? "") }));
// The session pill resolves titles from the live store; here it is the link
// it becomes, named by the title the header hands it.
mock.module("../../EntityIdPill", () => ({
  EntityIdPill: ({ id, fallback }: any) => <a href={`/conversation/${id}`}>{fallback}</a>,
}));
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PRHeader } = await import("../../pr/PRHeader");
const container = document.getElementById("root")!;
const root = createRoot(container);
const changes: Array<[string | undefined, boolean, string | undefined]> = [];
const render = (enabled?: boolean, wakes?: string, wakeLimits?: { owner_unlinked?: true; mine?: boolean; paused?: true } | null) => act(() => root.render(<PRHeader
  pr={{ title: "Fix test", state: "open", shepherd_conversation_id: "conv_1", shepherd_enabled: enabled, shepherd_wakes: wakes }}
  repository="codecast-sh/codecast" number={12} openComments={0}
  sessionChoices={[{ id: "conv_1", title: "Linked session" }]}
  wakeLimits={wakeLimits}
  onSetShepherd={(id, on, wakes) => changes.push([id, on, wakes])}
/>));
const trigger = () => container.querySelector<HTMLButtonElement>("[data-shepherd-wakes]")!;
const choose = async (label: string) => {
  await act(async () => { trigger().click(); });
  assert.equal(trigger().getAttribute("aria-expanded"), "true");
  const item = Array.from(container.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).find((el) => el.textContent === label);
  assert.ok(item, `menu item ${label}`);
  await act(async () => { item!.click(); });
  assert.equal(container.querySelector('[role="menu"]'), null);
};

try {
  // Not explicitly on: paused, and the state reads without opening the menu.
  await render();
  assert.equal(trigger().dataset.shepherdWakes, "paused");
  assert.equal(trigger().textContent, "Paused");
  assert.equal(trigger().getAttribute("aria-label"), "What wakes the shepherd: Paused");
  assert.equal(trigger().getAttribute("title"), "Paused");
  assert.equal(container.querySelector('a[href="/conversation/conv_1"]')?.textContent, "Linked session");
  // The default says nothing beside the session: a quiet chevron with a name for a screen reader and the whole words on hover.
  await render(true);
  assert.equal(trigger().dataset.shepherdWakes, "work");
  assert.equal(trigger().textContent, "");
  assert.equal(trigger().getAttribute("aria-label"), "What wakes the shepherd");
  assert.equal(trigger().getAttribute("title"), "Wakes on what needs work");
  assert.ok(!container.textContent!.includes("What needs work") && !container.textContent!.includes("Wakes on"), "no word for the default anywhere on the header");
  await render(true, "everything");
  assert.equal(trigger().dataset.shepherdWakes, "everything");
  assert.equal(trigger().textContent, "Everything");
  assert.equal(trigger().getAttribute("title"), "Wakes on everything");
  await render(false, "everything");
  assert.equal(trigger().dataset.shepherdWakes, "paused");

  // Each choice is one press and says what it chose.
  await render(true, "work");
  await choose("Everything");
  assert.deepEqual(changes, [["conv_1", true, "everything"]]);
  await choose("Paused");
  assert.deepEqual(changes.at(-1), ["conv_1", false, undefined]);
  await render(false);
  await choose("What needs work");
  assert.deepEqual(changes.at(-1), ["conv_1", true, "work"]);
  // The keyboard: opening puts focus on the checked item, the arrows, Home and End move among the items, Escape and a choice give focus back to the button.
  const key = (el: Element, k: string) => act(async () => { el.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
  const items = () => Array.from(container.querySelectorAll<HTMLElement>('[role="menuitemradio"]'));
  const active = () => items().findIndex((el) => el === document.activeElement);
  await render(true, "everything");
  await act(async () => { trigger().focus(); trigger().click(); });
  assert.deepEqual(items().map((el) => el.textContent), ["Paused", "What needs work", "Everything"]);
  assert.equal(active(), 2, "focus starts on the checked item");
  await key(document.activeElement!, "ArrowDown");
  assert.equal(active(), 0, "down wraps to the first");
  await key(document.activeElement!, "ArrowUp");
  assert.equal(active(), 2, "up wraps to the last");
  await key(document.activeElement!, "ArrowUp");
  assert.equal(active(), 1);
  await key(document.activeElement!, "End");
  assert.equal(active(), 2);
  await key(document.activeElement!, "Home");
  assert.equal(active(), 0);
  await key(document.activeElement!, "Escape");
  assert.equal(container.querySelector('[role="menu"]'), null);
  assert.equal(document.activeElement, trigger(), "Escape gives focus back to the button");
  await key(trigger(), "ArrowDown");
  assert.equal(trigger().getAttribute("aria-expanded"), "true", "the arrow opens it from the button");
  assert.equal(active(), 2);
  const before = changes.length;
  await act(async () => { items()[1].click(); });
  assert.equal(container.querySelector('[role="menu"]'), null);
  assert.equal(document.activeElement, trigger(), "a choice gives focus back to the button");
  assert.deepEqual(changes.slice(before), [["conv_1", true, "work"]]);
  // A click anywhere else takes focus away without a document listener (Safari never focuses a clicked button): that closes it.
  await act(async () => { trigger().click(); });
  assert.equal(trigger().getAttribute("aria-expanded"), "true");
  await act(async () => { (document.activeElement as HTMLElement).blur(); });
  assert.equal(container.querySelector('[role="menu"]'), null, "focus leaving closes it");
  // A press on the button or the list must not move focus (the leaving above would close it before the click lands).
  await act(async () => { trigger().click(); });
  const down = (el: Element) => el.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  assert.equal(down(items()[0]), false, "a press on the list is not let move focus");
  assert.equal(down(trigger()), false, "a press on the button is not let move focus");
  await act(async () => { trigger().click(); });
  assert.equal(container.querySelector('[role="menu"]'), null, "the button closes it again");
  // Why other reviewers cannot wake it lives in the menu, never on the header: the owner gets one item that leads to the settings, anyone else the reason on the button's hover.
  const link = () => container.querySelector<HTMLAnchorElement>('a[href="/settings/accounts"]');
  const text = () => container.textContent!;
  const reason = "Only teammates with a linked GitHub account wake this session.";
  await render(true, "work", null);
  assert.ok(!link() && !text().includes("Only teammates") && !text().includes("Link GitHub"));
  await render(true, "work", { owner_unlinked: true, mine: true });
  assert.ok(!link() && !text().includes("Link GitHub"), "nothing on the header for the owner either");
  assert.equal(trigger().getAttribute("title"), "Wakes on what needs work");
  await act(async () => { trigger().click(); });
  assert.equal(link()?.textContent, "Link GitHub");
  assert.equal(link()?.getAttribute("role"), "menuitem");
  assert.ok(link()!.title.startsWith(reason), "the reason is the item's hover");
  assert.deepEqual(items().map((el) => el.textContent), ["Paused", "What needs work", "Everything"], "the three choices stay the radio items");
  await key(document.activeElement!, "End");
  assert.equal(document.activeElement, link(), "the keyboard reaches it");
  await key(document.activeElement!, "Escape");
  await render(true, "work", { owner_unlinked: true, mine: false });
  assert.ok(!link() && !text().includes("Only teammates wake it"), "no sentence on the header");
  assert.ok(trigger().getAttribute("title")!.startsWith("Wakes on what needs work\n" + reason), "for others the hover of the menu button says it");
  await act(async () => { trigger().click(); });
  assert.ok(!link(), "no item for someone who cannot link it");
  await key(document.activeElement!, "Escape");
  await render(false, "work", { owner_unlinked: true, mine: true });
  assert.ok(!link() && trigger().getAttribute("title") === "Paused");
  // A trigger a person paused leaves the row on. Two facts: the word beside the session says Paused, and the menu's check stays on the saved choice.
  const checkedLabel = async () => {
    await act(async () => { trigger().click(); });
    const label = items().filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.textContent);
    await key(document.activeElement!, "Escape");
    return label;
  };
  await render(true, "everything", { paused: true });
  assert.equal(trigger().dataset.shepherdWakes, "paused");
  assert.equal(trigger().textContent, "Paused");
  assert.equal(trigger().getAttribute("aria-label"), "What wakes the shepherd: Paused, Wakes on everything", "a screen reader gets both facts");
  assert.equal(trigger().getAttribute("title"), "Paused\nWakes on everything");
  assert.deepEqual(await checkedLabel(), ["Everything"], "paused with everything: the saved choice is checked");
  await render(true, "work", { paused: true });
  assert.equal(trigger().textContent, "Paused");
  assert.equal(trigger().getAttribute("aria-label"), "What wakes the shepherd: Paused, Wakes on what needs work");
  assert.deepEqual(await checkedLabel(), ["What needs work"], "paused with the default: that one is checked");
  await render(true, undefined, { paused: true });
  assert.deepEqual(await checkedLabel(), ["What needs work"], "no saved choice is the default");
  // Choosing the other one moves the check, sent as it is and leaving it paused (no resume in it).
  await render(true, "work", { paused: true });
  await choose("Everything");
  assert.deepEqual(changes.at(-1), ["conv_1", true, "everything"]);
  await render(true, "everything", { paused: true });
  await choose("What needs work");
  assert.deepEqual(changes.at(-1), ["conv_1", true, "work"]);
  // "Paused" in the menu is a real choice: it turns the shepherd off.
  await render(true, "everything", { paused: true });
  await choose("Paused");
  assert.deepEqual(changes.at(-1), ["conv_1", false, undefined]);
  // Choosing the checked one does nothing.
  const sent = changes.length;
  await render(true, "everything", { paused: true });
  await choose("Everything");
  await render(true, "work", { paused: true });
  await choose("What needs work");
  await render(false, "work", { paused: true });
  await choose("Paused");
  assert.equal(changes.length, sent, "the checked choice sends nothing");
  // A row that is off checks Paused, whatever was saved.
  await render(false, "everything", { paused: true });
  assert.deepEqual(await checkedLabel(), ["Paused"]);
  assert.equal(trigger().getAttribute("aria-label"), "What wakes the shepherd: Paused");
  await render(true, "everything", { paused: true });
  // Starting it again is its own press, with no choice in it: that is what resumes it on the server.
  const resume = () => Array.from(container.querySelectorAll("button")).find((el) => el.textContent === "Resume");
  await act(async () => { resume()!.click(); });
  assert.deepEqual(changes.at(-1), ["conv_1", true, undefined]);
  await render(true, "everything", null);
  assert.equal(trigger().dataset.shepherdWakes, "everything");
  assert.equal(resume(), undefined, "nothing to resume while it runs");
  await render(false, "work", { paused: true });
  assert.equal(resume(), undefined, "off is turned on from the menu");
  console.log("PR shepherd default, explicit toggle and session link verified");
} finally {
  await act(() => root.unmount());
  dom.window.close();
}
