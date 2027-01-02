// What the changes list says while its reads are on their way, when one fails, and what each row says of its change
// (docs/architecture/changes.md CH13): no row filed by a guess, no "none" before every read has answered, every row told
// apart, and each opening what it is.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/ChangeListPage.reads.mount.test.tsx
import { expect, test } from "bun:test";
import { act } from "react";
import { changeListPage, DAY, landed, MIN, NOW, OTHER, pull, row, run, WS } from "../../../test-helpers/changeListPage";
import { TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";

const { answers, useInboxStore, open, close, set, address, $, $$, press, inGroup, text, waitFor } = await changeListPage();

const of = (key: string) => $(`[data-change-row="${key}"]`)!;
const word = (key: string) => of(key).querySelector(".chg-word")?.textContent ?? null;
const drawn = () => $$("[data-change-row]").map((r) => r.dataset.changeRow).sort();
const reading = () => $$("[data-change-reading]").map((x) => x.closest<HTMLElement>(".chl-row")!.dataset.changeRow);
const target = { _id: "t1", name: "web", repository: "acme/app", policy: "auto", queue: { groups: [] } };
/** Where a landing stands, as the list's one read of them says it. */
const stands = (c: { _id: string }, state: string) => ({ change_id: c._id, reach: { state, sha: null, targets: [{ target: "web", state, deploy: { short_id: "dp-1", at: NOW - 60 * MIN } }] }, reach_read: "read", deploys: true });
const deploysWeb = () => { answers["deployTargets:view"] = { targets: [target] }; };

test("a landing whose deploy failed is with what needs someone, though it is the thirtieth and Shipped is folded", async () => {
  deploysWeb();
  const all = Array.from({ length: 30 }, (_, i) => landed(i + 1, NOW - (i + 1) * 60 * MIN));
  answers["codeChanges:list"] = all;
  answers["codeChanges:standing"] = all.map((c, i) => stands(c, i === 29 ? "failed" : i === 28 ? "going_out" : "live"));
  await open();
  await waitFor(() => !reading().length);
  expect(inGroup("you")).toEqual(["chg-30"]);
  expect(word("chg-30")).toStartWith("deploy failed");
  expect(inGroup("deploy")).toEqual(["chg-29"]);
  await press($('[data-change-fold="shipped"]')!);
  expect(inGroup("shipped")).toEqual([]);
  expect(inGroup("you")).toEqual(["chg-30"]);
});

test("a landing whose deploy is not read yet says it is being read, and claims nothing", async () => {
  deploysWeb();
  answers["codeChanges:list"] = [landed(1, NOW - 60 * MIN)];
  answers["codeChanges:standing"] = undefined;
  await open();
  expect(reading()).toEqual(["chg-1"]);
  expect(word("chg-1")).toBeNull();
  expect(of("chg-1").querySelector(".chl-title .sr-only")!.textContent).toContain("Still being read");
  // It stays where it opened rather than move twice.
  expect(inGroup("shipped")).toEqual(["chg-1"]);
});

test("a deploy that cannot be read leaves its landing with what shipped, on main and no further", async () => {
  deploysWeb();
  answers["codeChanges:list"] = [landed(1, NOW - 60 * MIN)];
  answers["codeChanges:standing"] = [{ change_id: landed(1, 0)._id, reach: null, reach_read: "unreadable", deploys: true }];
  await open();
  await waitFor(() => !reading().length);
  expect(inGroup("shipped")).toEqual(["chg-1"]);
  expect(word("chg-1")).toBe("on main");
  expect($("[data-change-failed]")).toBeNull();
  await close();
  // The read itself failing says so, and offers it again.
  answers["codeChanges:standing"] = new Error("down");
  await open();
  await waitFor(() => !reading().length);
  expect(inGroup("shipped")).toEqual(["chg-1"]);
  expect(word("chg-1")).toBe("on main");
  expect($("[data-change-failed] [data-change-retry]")).toBeTruthy();
});

test("a landing the read does not reach is on main, whatever an old deploy row in the cache says of it", async () => {
  deploysWeb();
  const c = landed(1, NOW - 60 * MIN);
  const ref = `acme/app@${c.landed_sha}`;
  useInboxStore.setState({ deployReach: { [ref]: { _id: ref, ref, state: "going_out", sha: null, targets: [{ target: "web", state: "going_out", deploy: { short_id: "dp-1", at: NOW } }] } } } as any);
  answers["codeChanges:list"] = [c];
  await open();
  await waitFor(() => !reading().length);
  expect(inGroup("shipped")).toEqual(["chg-1"]);
  expect(word("chg-1")).toBe("on main");
});

test("a landing from long ago reads as history, whatever its deploy did then", async () => {
  deploysWeb();
  const old = landed(1, NOW - 20 * DAY);
  answers["codeChanges:list"] = [old];
  answers["codeChanges:standing"] = [stands(old, "failed")];
  await open();
  expect(inGroup("shipped")).toEqual(["chg-1"]);
  expect(word("chg-1")).toBe("on main");
});

test("no changes is said only once the pull requests answered; unread, it says that", async () => {
  deploysWeb();
  answers["pull_requests:getPRsForTimeline"] = undefined;
  await open();
  expect($("[data-change-cold]")).toBeTruthy();
  expect(text()).not.toContain("No changes yet");
  await close();
  answers["pull_requests:getPRsForTimeline"] = new Error("down");
  await open();
  expect(text()).toContain("Changes can't be read right now");
  await close();
  // With something to show, the rows stand and a line says some are missing.
  answers["codeChanges:list"] = [row(1)];
  await open();
  expect(drawn()).toEqual(["chg-1"]);
  expect($("[data-change-failed]")!.textContent).toBe("Some changes can't be read right now");
});

test("filtered to nothing while a read is out, it is still looking, with no empty group beside it", async () => {
  deploysWeb();
  answers["codeChanges:list"] = [row(1, { user_id: OTHER })];
  answers["pull_requests:getPRsForTimeline"] = undefined;
  await open("/changes?mine=1");
  expect($("[data-change-cold]")).toBeTruthy();
  expect(text()).not.toContain("No changes match");
  expect($$("[data-change-group]")).toHaveLength(0);
});

test("filtered to nothing of what is held, it reads back by itself and draws what it finds", async () => {
  // A full list, so older changes stand behind it.
  answers["codeChanges:list"] = Array.from({ length: 100 }, (_, i) => landed(i + 1, NOW - (i + 1) * 60 * MIN, { user_id: OTHER }));
  answers["codeChanges:finished"] = { page: [landed(200, NOW - 90 * DAY)], isDone: true, continueCursor: "x" };
  await open("/changes?mine=1");
  await waitFor(() => !!$("[data-change-row]") || text().includes("No changes match"));
  expect(inGroup("shipped")).toEqual(["chg-200"]);
});

test("a cached pull request its repository no longer lists as open is not drawn", async () => {
  deploysWeb();
  const held = { ...pull(7, { checks_state: "success", review_decision: "APPROVED" }), _creationTime: 5 };
  const cache = () => useInboxStore.setState({ pullRequests: { [held._id]: held } } as any);
  cache();
  answers["pull_requests:getPRsForTimeline"] = undefined;
  await open();
  // Until its repository answers nobody is told it is theirs to land.
  expect(drawn()).toEqual(["acme/app pr:7"]);
  expect(reading()).toEqual(["acme/app pr:7"]);
  expect(text()).not.toContain("ready to land");
  // Nor is it counted under a heading.
  expect($$(".chl-count")).toHaveLength(0);
  await close();
  cache();
  answers["pull_requests:getPRsForTimeline"] = [{ ...pull(8, { state: "closed", merged_at: NOW - 40 * DAY, closed_at: NOW - 40 * DAY }), _creationTime: 1 }];
  await open();
  expect(drawn()).not.toContain("acme/app pr:7");
});

test("one number and one branch name in two repositories are different changes, each under its own author", async () => {
  answers["deployTargets:view"] = { targets: [target, { ...target, _id: "t2", repository: "acme/site" }] };
  answers["pull_requests:getPRsForTimeline"] = ({ repository }: { repository: string }) => [pull(7, { _id: repository.replace("/", "").padEnd(32, "0"), repository, title: `In ${repository}`, head_ref: "same", author_github_username: repository === "acme/app" ? "one-login" : "two-login" })];
  await open();
  expect(drawn()).toEqual(["acme/app pr:7", "acme/site pr:7"]);
  const face = (key: string) => of(key).querySelector(".chl-face")!.getAttribute("title");
  expect([face("acme/app pr:7"), face("acme/site pr:7")]).toEqual(["one-login", "two-login"]);
});

test("one read says where every open change stands, and until it answers each says it is being read", async () => {
  const many = Array.from({ length: 14 }, (_, i) => row(i + 1, { branch: `b-${i + 1}` }));
  answers["codeChanges:list"] = many;
  answers["codeChanges:standing"] = undefined;
  await open();
  expect(reading()).toHaveLength(14);
  await close();
  const asked: string[] = [];
  answers["codeChanges:get"] = ({ ref }: { ref: string }) => { asked.push(ref); return null; };
  answers["codeChanges:standing"] = many.map((c, i) => ({ change_id: c._id, run: i ? { ...run(i + 1), change_id: c._id } : { private: true, live: true } }));
  await open();
  await waitFor(() => !reading().length);
  // No row asks for its own.
  expect(asked).toEqual([]);
  expect(inGroup("check")).toHaveLength(14);
  // An attempt the reader may not see says only that something is at it.
  expect(word("chg-1")).toBe("unknown");
});

test("a run held at a card is with whoever the card asks, and answering it moves the row at once", async () => {
  const [mine, theirs] = [row(1, { branch: "mine" }), row(2, { branch: "theirs" })];
  const held = (n: number, c: { _id: string }) => ({ change_id: c._id, run: { ...run(n), change_id: c._id, status: "paused", current_node_id: "decide__decide", gate_node_id: "decide__decide", gate_decision_id: `d${n}`, gate_decision_status: "pending" } });
  const card = (n: number, who: string, over = {}) => ({ _id: `d${n}`, short_id: `sd-${n}`, conversation_id: "s1", question: "Ship it?", status: "pending", created_at: NOW, asked_user_ids: [who], ...over });
  answers["codeChanges:list"] = [mine, theirs];
  answers["codeChanges:standing"] = [held(1, mine), held(2, theirs)];
  useInboxStore.setState({ sessionDecisions: { d1: card(1, VIEWER_ID), d2: card(2, OTHER) } } as any);
  await open();
  await waitFor(() => !reading().length);
  // Both wait on a person, the reader's own first.
  expect(inGroup("you")).toEqual(["chg-1", "chg-2"]);
  expect(word("chg-1")).toStartWith("your call");
  await set({ sessionDecisions: { d1: card(1, VIEWER_ID, { status: "answered" }), d2: card(2, OTHER) } });
  expect(word("chg-1")).not.toStartWith("your call");
});

test("a landing held for a decision says whom it asks, with the decision a press away, and lets go as it is answered", async () => {
  const [mine, theirs] = [row(1, { branch: "mine" }), row(2, { branch: "theirs" })];
  const held = (n: number, c: { _id: string; short_id?: string }, who: string) => run(n, { change_id: c._id, change_short_id: `chg-${n}`, waiting_on_session: null, spawner_conversation_id: null, current_node_id: "drive__drive", node_statuses: [{ node_id: "drive__drive", status: "running", driven: true, started_at: NOW - MIN }], holds: [{ kind: "decision", decision: `sd-${n}`, since: NOW - MIN, note: null, card: { short_id: `sd-${n}`, asked_at: NOW - MIN, people: [who] } }] });
  const card = (status: string) => ({ _id: "d1", short_id: "sd-1", conversation_id: "s1", question: "Ship it?", status, created_at: NOW, asked_user_ids: [VIEWER_ID] });
  answers["codeChanges:list"] = [mine, theirs];
  answers["workflow_runs:shippingRuns"] = { runs: [held(1, mine, "Ana"), held(2, theirs, "Dana")], shippers: [] };
  useInboxStore.setState({ sessionDecisions: { d1: card("pending") } } as any);
  await open();
  await waitFor(() => !reading().length);
  expect(inGroup("you")).toEqual(["chg-1", "chg-2"]);
  expect([word("chg-1"), word("chg-2")]).toEqual(["asks you", "asks Dana"]);
  expect($$("[data-change-decision]").map((x) => x.getAttribute("href"))).toEqual(["/decisions/sd-1", "/decisions/sd-2"]);
  await set({ sessionDecisions: { d1: card("answered") } });
  expect(inGroup("you")).toEqual(["chg-2"]);
});

test("a change no run has taken out yet is where its sessions are, as its own page says", async () => {
  const c = row(1, { branch: "mine", started_at: NOW });
  answers["codeChanges:list"] = [c];
  answers["codeChanges:standing"] = [{ change_id: c._id, run: null, writers: [{ conversation_id: "s9", title: "Dates", state: "idle", paths: [], path_count: 2, created_at: NOW }] }];
  await open();
  await waitFor(() => !reading().length);
  expect(word("chg-1")).toStartWith("between turns");
});

test("a run held at a card this window does not hold waits for approval, and is called nobody's until the card is read", async () => {
  const c = row(1, { branch: "mine" });
  answers["codeChanges:list"] = [c];
  answers["codeChanges:standing"] = [{ change_id: c._id, run: { ...run(1), change_id: c._id, status: "paused", current_node_id: "decide__decide", gate_node_id: "decide__decide", gate_decision_id: "d1", gate_decision_status: "pending" } }];
  useInboxStore.setState({ sessionDecisions: {} } as any);
  await open();
  await waitFor(() => !reading().length);
  expect(word("chg-1")).toStartWith("waits for approval");
  expect(inGroup("land")).toEqual(["chg-1"]);
  await set({ sessionDecisions: { d1: { _id: "d1", short_id: "sd-1", conversation_id: "s1", question: "Ship it?", status: "pending", created_at: NOW, asked_user_ids: [VIEWER_ID] } } });
  expect(word("chg-1")).toStartWith("your call");
  expect(inGroup("you")).toEqual(["chg-1"]);
});

test("a link to a task this window does not hold reads its changes, and says when they cannot be read", async () => {
  // A full list, which says nothing of what ended before its last row.
  answers["codeChanges:list"] = Array.from({ length: 100 }, (_, i) => landed(i + 100, NOW - (i + 1) * 60 * MIN));
  answers["codeChanges:forTask"] = undefined;
  await open("/changes?task=ct-77");
  expect($("[data-change-cold]")).toBeTruthy();
  expect(text()).not.toContain("No changes match");
  await close();
  const old = landed(5, NOW - 200 * DAY, { task_id: "t77" });
  answers["codeChanges:forTask"] = [old];
  answers["codeChanges:finished"] = { page: [old], isDone: true, continueCursor: "" };
  await open("/changes?task=ct-77");
  expect(drawn()).toEqual(["chg-5"]);
  await close();
  useInboxStore.setState({ codeChanges: {} } as any);
  answers["codeChanges:forTask"] = new Error("down");
  await open("/changes?task=ct-77");
  expect(text()).toContain("Changes can't be read right now");
  expect(text()).not.toContain("No changes match");
});

test("a window that only follows asks for itself when it holds nothing, and says when it cannot be told", async () => {
  useInboxStore.setState({ syncRole: "follower" } as any);
  answers["codeChanges:list"] = undefined;
  await open();
  expect($("[data-change-cold]")).toBeTruthy();
  await close();
  delete answers["codeChanges:list"];
  await open();
  expect(text()).toContain("Changes can't be read right now");
  expect(text()).not.toContain("No changes yet");
});

test("filters stay with the workspace they were chosen in, and Mine says nothing in a personal one", async () => {
  answers["codeChanges:list"] = ({ workspace }: { workspace: string }) => (workspace === WS
    ? [row(1, { repository: "acme/app" }), row(2, { repository: "acme/site" })]
    : [row(3, { workspace, repository: "me/notes" }), row(4, { workspace, repository: "me/notes", user_id: OTHER })]);
  await open("/changes?repo=acme/site&mine=1");
  expect(drawn()).toEqual(["chg-2"]);
  const go = (team: string | null) => { const { clientState } = useInboxStore.getState(); return set({ clientState: { ...clientState, ui: { ...(clientState.ui as Record<string, unknown>), active_team_id: team } } }); };
  await go(null);
  await waitFor(() => address() === "/changes");
  expect(drawn()).toEqual(["chg-3", "chg-4"]);
  expect($("[data-change-mine]")).toBeNull();
  await go(TEAM_ID);
  await waitFor(() => drawn().length === 2);
  expect(drawn()).toEqual(["chg-1", "chg-2"]);
});

const checkout = (sessions: Record<string, unknown>[]) => ({
  _id: "co1", workspace: WS, repository: "acme/app", device_id: "d1", path: "/src/app", branch: "main", upstream: "origin/main", head_sha: "a".repeat(40), ahead: 0, behind: 0, fetched_at: NOW, reported_at: NOW,
  uncommitted: { total: 2, sessions: sessions.map((s, i) => ({ conversation_id: null, session_id: `s${i}`, client: "claude", state: "idle", last_activity: NOW - i * MIN, paths: ["a.ts"], more: 0, ...s })), unattributed: [], unattributed_more: 0 },
  level: { state: "level", levelled_at: null },
});

test("a change's row names the session it came from, which opens it, in place of its branch; one nobody here may read leaves the branch", async () => {
  const from = { conversation_id: "jx7abcd".padEnd(32, "0"), short_id: "jx7abcde", title: "Dates", state: "idle", paths: [], path_count: 0, created_at: NOW };
  const [named, same, hidden] = [1, 2, 3].map((n) => ({ ...landed(n, n), branch: `codecast/b-${n}` }));
  answers["codeChanges:list"] = [named, same, hidden];
  answers["codeChanges:standing"] = [{ ...stands(named, "live"), writers: [from] }, { ...stands(same, "live"), writers: [{ ...from, title: same.title }] }, { ...stands(hidden, "live"), writers: [{ private: true }] }];
  await open();
  await waitFor(() => !reading().length);
  const said = (id: string) => [of(id).querySelector("[data-change-session]")?.textContent, of(id).querySelector(".chl-branch")?.textContent];
  expect([named, same, hidden].map((c) => said(c.short_id))).toEqual([["Dates", undefined], ["jx7abcde", undefined], [undefined, "codecast/b-3"]]);
  expect(of(named.short_id).querySelector("[data-change-session]")!.getAttribute("href")).toBe(`/conversation/${from.conversation_id}`);
});

test("a shared checkout opens the session at it last and names it; with none the reader can open, it is no link", async () => {
  const [older, latest] = ["sesa", "sesb"].map((x) => x.padEnd(32, "0"));
  useInboxStore.setState({ conversations: { [older]: { _id: older, title: "Older work" }, [latest]: { _id: latest, title: "Latest work" } } } as any);
  answers["checkouts:forTeam"] = [checkout([{ conversation_id: older, last_activity: NOW - 90 * MIN }, { conversation_id: latest, last_activity: NOW - MIN }])];
  await open();
  const r = $("[data-change-row]")!;
  expect(r.querySelector("a.chl-title")!.getAttribute("href")).toBe(`/conversation/${latest}`);
  expect(r.querySelector(".chl-writer")!.textContent).toBe("Latest work");
  expect(r.querySelector(".chl-meta")!.textContent).toContain("+1");
  await close();
  useInboxStore.setState({ checkouts: {} } as any);
  answers["checkouts:forTeam"] = [checkout([{}, {}])];
  await open();
  const closedOff = $("[data-change-row]")!;
  expect(closedOff.querySelector("a.chl-title, [data-change-state-link]")).toBeNull();
  expect(closedOff.querySelector(".chl-meta")!.textContent).toContain("2 sessions");
});

test("on Track a checkout nobody is at says its machine, with the folder left to its title", async () => {
  answers["checkouts:forTeam"] = [{ ...checkout([]), device_label: "Linux - builder-7" }];
  await open("/changes?view=track");
  const place = $("[data-change-card] .chl-place")!;
  expect([place.textContent, place.getAttribute("title")]).toEqual(["Linux - builder-7", "app · Linux - builder-7"]);
});

test("the state is a link to the same page, out of the tab order, and a row says one time", async () => {
  const c = row(1, { branch: "b" });
  answers["codeChanges:list"] = [c, landed(2, NOW - DAY)];
  answers["workflow_runs:shippingRuns"] = { runs: [run(1, { change_id: c._id, change_short_id: "chg-1" })], shippers: [] };
  await open();
  const state = of("chg-1").querySelector("[data-change-state-link]")!;
  expect([state.getAttribute("href"), state.getAttribute("tabindex"), state.getAttribute("aria-hidden")]).toEqual(["/changes/chg-1", "-1", "true"]);
  // Always in its own column: moving, since when it has been at it; settled, when it ended.
  expect(["chg-1", "chg-2"].map((id) => of(id).querySelectorAll(".chl-when").length)).toEqual([1, 1]);
  expect(of("chg-1").querySelector(".chl-when")!.textContent).toMatch(/^5m/);
  expect($(".chg-time")).toBeNull();
});

test("a personal workspace's rows name no one: they are all the reader's", async () => {
  const mine = `user:${VIEWER_ID}`;
  const { clientState } = useInboxStore.getState();
  useInboxStore.setState({ clientState: { ...clientState, ui: { ...(clientState.ui as Record<string, unknown>), active_team_id: null } } } as any);
  answers["codeChanges:list"] = [row(1, { workspace: mine })];
  await open();
  expect(drawn()).toEqual(["chg-1"]);
  expect($(".chl-face")).toBeNull();
});

test("the keyboard walk goes on from a row that moved to another group while it was in focus", async () => {
  const [a, b, c] = [1, 2, 3].map((n) => row(n, { branch: `b-${n}` }));
  answers["codeChanges:list"] = [a, b, c];
  await open();
  await waitFor(() => !reading().length);
  const key = (k: string) => act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
  const on = () => document.activeElement?.closest<HTMLElement>(".chl-row")?.dataset.changeRow ?? null;
  await key("j");
  expect(on()).toBe("chg-1");
  const held = useInboxStore.getState() as unknown as { codeChanges: Record<string, typeof a> };
  await set({ codeChanges: { ...held.codeChanges, [a!._id]: { ...a!, landed_at: NOW, landed_sha: "fee1dead01", updated_at: NOW } } });
  expect(inGroup("shipped")).toEqual(["chg-1"]);
  expect(on()).toBeNull();
  await key("k");
  expect(on()).toBe("chg-3");
});
