// The plan page's Changes view reads the store (planRounds, planSentNotes), never a live query. What matters: which earlier
// rounds it offers, that an earlier round's text is asked for once and then kept, the honest states (loading, unreadable,
// the same text), the menu choosing another round, the person's own sent notes only, and that losing access drops what was cached.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });

type Ask = { round?: number; plan_id?: string };
const asked: Array<{ name: string; args: Ask | "skip" }> = [];
let answers: Record<string, unknown> = {};
const realQuery = { ...(await import("../useQueryNoThrow")) };
const realSettled = { ...(await import("../useServerAuthSettled")) };
mock.module("../useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (query: any, args: any) => {
    const name = getFunctionName(query);
    asked.push({ name, args });
    const key = args === "skip" ? undefined : name.includes("planRoundOf") ? `round:${args.round}` : "state";
    return { data: key ? answers[key] : undefined, error: undefined, retry: () => {} };
  },
}));
mock.module("../useServerAuthSettled", () => ({ ...realSettled, useServerAuthSettled: () => true, useServerIdentityLost: () => false }));
afterAll(() => { mock.module("../useQueryNoThrow", () => realQuery); mock.module("../useServerAuthSettled", () => realSettled); });
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { usePlanChanges } = await import("../usePlanChanges");
const { comparisonStats, OPEN_COMPARE_CHARS, MAX_COMPARE_CHARS, DOC_PLAN_READING } = await import("../../lib/planChanges");
const { useSyncPlanReview } = await import("../useSyncPlanReview");
const { planUnits } = await import("../../lib/planUnits");
const { stripTitleHeading } = await import("@codecast/shared/docs");

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "p57cccccccccccccccccccccccccccccc";
const text = (r: number, extra = "") => `# Plan\n\nRound ${r} says we ship on Monday to everyone${extra}\n\nThe tail stays`;
const card = (id: string, plan: string, round: number) => ({ _id: id, status: round === 3 ? "pending" : "answered", conversation_id: "k17x", plan_review: { plan_id: plan, round, hash: `h${round}` } });
const review = { row: card("sd3", PLAN, 3), round: 3, hash: "h3", standing: "waiting" } as any;

let seen: ReturnType<typeof usePlanChanges> = null;
let current = text(3);
let reading: typeof DOC_PLAN_READING | undefined;
function Probe() {
  seen = usePlanChanges(PLAN, review, current, reading);
  return null;
}
async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  // The store applies a feed on the next tick, so each render waits for it.
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  await act(() => root.render(<Probe />));
  await settle();
  return { settle, rerender: async () => { await act(() => root.render(<Probe />)); await settle(); }, unmount: () => act(() => root.unmount()) };
}
const roundAsks = () => asked.filter((a) => a.name.includes("planRoundOf") && a.args !== "skip");

beforeEach(() => {
  asked.length = 0;
  answers = {};
  seen = null;
  current = text(3);
  reading = undefined;
  useInboxStore.setState({ sessionDecisions: { sd1: card("sd1", PLAN, 1), sd2: card("sd2", PLAN, 2), sd3: card("sd3", PLAN, 3), x1: card("x1", OTHER, 1) }, planRounds: {}, planSentNotes: {}, reviewComments: {} } as any);
});

test("a plan with one round offers no Changes and asks for no text", async () => {
  useInboxStore.setState({ sessionDecisions: { sd3: card("sd3", PLAN, 3) } } as any);
  const m = await mount();
  expect(seen).toBeNull();
  expect(roundAsks()).toEqual([]);
  await m.unmount();
});

test("offers the earlier rounds newest first, compares with the previous one, and asks for its text once", async () => {
  answers["round:2"] = { round: 2, text: text(2), hash: "h2" };
  const m = await mount();
  expect(seen).toMatchObject({ earlier: [2, 1], against: 2, state: "ready", open: false, view: null });
  expect(roundAsks().map((a) => (a.args as Ask).round)).toContain(2);
  const before = roundAsks().length;
  expect(useInboxStore.getState().planRounds[`${PLAN}:2`]).toMatchObject({ plan_id: PLAN, round: 2, hash: "h2", text: text(2) });
  // The row is held now: the query is skipped, not asked again.
  await m.rerender();
  await m.rerender();
  expect(roundAsks().length).toBe(before);
  expect(asked.at(-1)!.args).toBe("skip");
  await m.unmount();
});

test("a press opens the view with the comparison, a second press closes it", async () => {
  answers["round:2"] = { round: 2, text: text(2), hash: "h2" };
  const m = await mount();
  expect(seen!.counts).toEqual({ added: 0, changed: 1, removed: 0 });
  await act(() => { seen!.toggle(); });
  expect(seen!.open).toBe(true);
  expect(seen!.view?.diff.units.map((u) => u.mark)).toEqual(["same", "changed", "same"]);
  expect(seen!.view?.against).toBe(2);
  await act(() => { seen!.toggle(); });
  expect(seen!.view).toBeNull();
  await m.unmount();
});

test("says the text is loading while it is on its way, and unreadable when the server will not give it", async () => {
  const m = await mount();
  expect(seen).toMatchObject({ state: "loading", view: null });
  answers["round:2"] = null;
  await m.rerender();
  expect(seen).toMatchObject({ state: "unreadable", view: null });
  expect(useInboxStore.getState().planRounds[`${PLAN}:2`]).toBeUndefined();
  await m.unmount();
});

test("two rounds with the same text say so and open no view", async () => {
  answers["round:2"] = { round: 2, text: current, hash: "h2" };
  const m = await mount();
  expect(seen).toMatchObject({ state: "same", open: false, view: null });
  await act(() => { seen!.toggle(); });
  expect(seen!.view).toBeNull();
  await m.unmount();
});

test("the menu compares with another earlier round, and the text of that round is asked for", async () => {
  answers["round:2"] = { round: 2, text: text(2), hash: "h2" };
  answers["round:1"] = { round: 1, text: text(1, " and more"), hash: "h1" };
  const m = await mount();
  await act(() => { seen!.pick(1); });
  await m.settle();
  await m.settle();
  expect(seen!.against).toBe(1);
  expect(roundAsks().map((a) => (a.args as Ask).round)).toContain(1);
  expect(seen!.state).toBe("ready");
  // A round the plan has no card for is not offered.
  await act(() => { seen!.pick(7); });
  expect(seen!.against).toBe(2);
  await m.unmount();
});

test("the person's sent notes of the round compared with are placed, and nobody else's", async () => {
  answers["round:2"] = { round: 2, text: text(2), hash: "h2" };
  const row = (id: string, round: number, plan = PLAN) => ({ _id: id, plan_id: plan, round, quote: "Round 2 says we ship on Monday to everyone", body: id, block_index: 1, created_at: 1, sent_at: 9 });
  useInboxStore.setState({ planSentNotes: { a: row("a", 2), b: row("b", 1), c: row("c", 2, OTHER) } } as any);
  const m = await mount();
  await act(() => { seen!.toggle(); });
  expect(seen!.view!.notes.map((n) => [n.note._id, n.place.state])).toEqual([["a", "changed"]]);
  await m.unmount();
});

test("the feeder keeps the person's own sent notes and drops everything cached for a plan the server stops showing", async () => {
  useInboxStore.setState({ currentUser: { _id: "u1" } as any, planRounds: { [`${PLAN}:2`]: { _id: `${PLAN}:2`, plan_id: PLAN, round: 2, text: "t", hash: "h" }, [`${OTHER}:1`]: { _id: `${OTHER}:1`, plan_id: OTHER, round: 1, text: "o", hash: "h" } } } as any);
  const note = (id: string, author: string, sent?: number) => ({ client_id: id, author_id: author, round: 1, quote: "q", body: id, block_index: 0, created_at: 1, updated_at: 1, ...(sent ? { sent_at: sent } : {}) });
  answers["state"] = { decisions: [], notes: [note("mine-sent", "u1", 5), note("mine-open", "u1"), note("theirs-sent", "u2", 5)] };
  function Feeder() { useSyncPlanReview(PLAN, undefined); return null; }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(<Feeder />));
  expect(Object.keys(useInboxStore.getState().planSentNotes)).toEqual(["mine-sent"]);
  expect(useInboxStore.getState().planSentNotes["mine-sent"]).toMatchObject({ plan_id: PLAN, round: 1, body: "mine-sent", sent_at: 5 });
  answers["state"] = null;
  await act(() => root.render(<Feeder />));
  expect(useInboxStore.getState().planSentNotes).toEqual({});
  expect(Object.keys(useInboxStore.getState().planRounds)).toEqual([`${OTHER}:1`]);
  await act(() => root.unmount());
});

// What a big plan costs on open: the work done is counted (comparisonStats), never timed.
const filler = (chars: number, tail: string) => {
  const rows: string[] = [];
  for (let n = 0; rows.join("\n\n").length < chars; n++) rows.push(`Paragraph ${n} says the work goes on as planned for everyone`);
  return `${rows.join("\n\n")}\n\n${tail}`;
};

test("an ordinary plan has its counts at open: the comparison ran once, with no press", async () => {
  current = text(3, " in the afternoon");
  answers["round:2"] = { round: 2, text: text(2, " at noon"), hash: "h2" };
  const before = comparisonStats.runs;
  const m = await mount();
  expect(seen!.counts).toEqual({ added: 0, changed: 1, removed: 0 });
  expect(comparisonStats.runs - before).toBe(1);
  await m.unmount();
});

test("two rounds with the same text run no comparison at all", async () => {
  answers["round:2"] = { round: 2, text: current, hash: "h2" };
  const before = comparisonStats.runs;
  const m = await mount();
  await act(() => { seen!.toggle(); });
  expect(seen!.state).toBe("same");
  expect(comparisonStats.runs).toBe(before);
  await m.unmount();
});

test("a big plan opens without a comparison, and compares once after the press", async () => {
  current = filler(OPEN_COMPARE_CHARS + 2_000, "The tail says Friday");
  answers["round:2"] = { round: 2, text: filler(OPEN_COMPARE_CHARS + 2_000, "The tail says Monday"), hash: "h2" };
  const before = comparisonStats.runs;
  const m = await mount();
  // Open: nothing compared, and the page never says "No changes" for texts it did not compare.
  expect(comparisonStats.runs).toBe(before);
  expect(seen!.state).toBe("ready");
  expect(seen!.counts).toBeUndefined();
  await act(() => { seen!.toggle(); });
  expect(seen!.state).toBe("working");
  expect(comparisonStats.runs).toBe(before);
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  expect(comparisonStats.runs - before).toBe(1);
  expect(seen!.state).toBe("ready");
  expect(seen!.counts).toEqual({ added: 0, changed: 1, removed: 0 });
  expect(seen!.view).not.toBeNull();
  // Closing and opening again reads the kept comparison: no second run.
  await act(() => { seen!.toggle(); });
  await act(() => { seen!.toggle(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  expect(comparisonStats.runs - before).toBe(1);
  await m.unmount();
});

test("a plan over the cap says it is too large and never compares, even after a press", async () => {
  current = filler(MAX_COMPARE_CHARS + 1_000, "The tail says Friday");
  answers["round:2"] = { round: 2, text: filler(MAX_COMPARE_CHARS + 1_000, "The tail says Monday"), hash: "h2" };
  const before = comparisonStats.runs;
  const m = await mount();
  await act(() => { seen!.toggle(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  expect(seen!.state).toBe("large");
  expect(seen!.view).toBeNull();
  expect(comparisonStats.runs).toBe(before);
  await m.unmount();
});

// The docs page draws a plan's title apart from its blocks, so the title is compared by itself (DOC_PLAN_READING).
test("a plan whose only change is its title has one change, and the view names the old and the new title", async () => {
  reading = DOC_PLAN_READING;
  current = "# Ship the beta\n\nThe body stays\n\nThe tail stays";
  answers["round:2"] = { round: 2, text: "# Ship the alpha\n\nThe body stays\n\nThe tail stays", hash: "h2" };
  const m = await mount();
  expect(seen).toMatchObject({ state: "ready", counts: { added: 0, changed: 1, removed: 0 } });
  await act(() => { seen!.toggle(); });
  expect(seen!.view?.title).toEqual({ was: "Ship the alpha", now: "Ship the beta" });
  expect(seen!.view?.diff.same).toBe(true);
  await m.unmount();
});

test("a title that differs only past the 200 characters a stored title keeps is still a change", async () => {
  reading = DOC_PLAN_READING;
  const long = "A very long title ".repeat(14);
  expect(long.length).toBeGreaterThan(200);
  current = `# ${long}ends in beta\n\nThe body stays`;
  answers["round:2"] = { round: 2, text: `# ${long}ends in alpha\n\nThe body stays`, hash: "h2" };
  const m = await mount();
  expect(seen).toMatchObject({ state: "ready", counts: { changed: 1 } });
  await act(() => { seen!.toggle(); });
  expect(seen!.view?.title?.now.endsWith("ends in beta")).toBe(true);
  await m.unmount();
});

const CRLF_PLAN = "# Ship the beta\n\nThe body stays\nsecond line\n\n- one\n- two\n\n```sh\nnpm ci\nnpm test\n```";

test("a plan whose line ends went from CRLF to LF has no change", async () => {
  reading = DOC_PLAN_READING;
  current = CRLF_PLAN;
  answers["round:2"] = { round: 2, text: CRLF_PLAN.replace(/\n/g, "\r\n"), hash: "h2" };
  const m = await mount();
  expect(seen).toMatchObject({ state: "same", view: null });
  await m.unmount();
});

test("an edit in a plan whose line ends also changed is the one change, and the title is not one", async () => {
  reading = DOC_PLAN_READING;
  current = CRLF_PLAN;
  answers["round:2"] = { round: 2, text: CRLF_PLAN.replace(/\n/g, "\r\n").replace("npm test", "npm run test"), hash: "h2" };
  const m = await mount();
  expect(seen).toMatchObject({ state: "ready", counts: { added: 0, changed: 1, removed: 0 } });
  await act(() => { seen!.toggle(); });
  expect(seen!.view?.title).toBeNull();
  await m.unmount();
});

// The marks are placed by unit number: a comparison with one unit fewer than the page draws marks nothing. DocumentDetailLayout
// draws stripTitleHeading of the text as it is saved.
test("a plan saved with CRLF is compared in the units the docs page draws, with its title taken off", async () => {
  reading = DOC_PLAN_READING;
  const crlf = (md: string) => md.replace(/\n/g, "\r\n");
  for (const front of ["", "---\nowner: ops\n---\n"]) {
    current = crlf(`${front}${CRLF_PLAN}`.replace("npm test", "npm run test"));
    answers["round:2"] = { round: 2, text: crlf(`${front}${CRLF_PLAN}`), hash: "h2" };
    useInboxStore.setState({ planRounds: {} } as any);
    const m = await mount();
    expect(seen).toMatchObject({ state: "ready", counts: { added: 0, changed: 1, removed: 0 } });
    await act(() => { seen!.toggle(); });
    expect(seen!.view!.title).toBeNull();
    const drawn = planUnits(stripTitleHeading(current));
    expect(drawn.some((u) => u.kind === "heading" && u.text === "Ship the beta")).toBe(false);
    expect(seen!.view!.diff.units.length).toBe(drawn.length);
    await m.unmount();
  }
});
