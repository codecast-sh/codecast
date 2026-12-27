// The Answered view's reads, end to end against a simulated server: older pages,
// searches, the live queue and team feeds pushing between them, answers aging
// past the week, a browser clock off the server's, reloads, and sessions going
// private. The client is the real store, the real feed prune rules
// (hooks/useSyncSessionDecisions) and the real reads (lib/decisions/answeredReads);
// only the server and the clocks are simulated. Each seed runs its own order.
//
// After every step and the feeds' pushes that follow it:
// - every readable answer the view covers is drawn: the live week, and back to
//   where the walk has read;
// - a search finds every readable card with its words;
// - an unreadable answer is gone from the store once it is in the live feed's
//   week, and once a reload has passed since it became unreadable.
// An older answer the walk read that becomes unreadable while the page stays
// open stays until a reload: nothing reads that range again.
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { QUEUE_SYNC, teamFeedAnswersFor } from "../../hooks/useSyncSessionDecisions";
import { type AnsweredPage, type AnsweredWalk, answeredInView, applyOlderPage, applySearchPage, olderPageArgs, startWalk, walkReachedBack } from "../../lib/decisions/answeredReads";
import { _releaseOlderAnswers } from "../../lib/decisions/answeredHeld";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const WS = "team:" + "t".repeat(32);
const WORDS = ["apple", "birch", "cedar", "delta"];
const PAGE = 7;

type Card = { id: string; at: number; asked: boolean; readable: boolean; word: string; hiddenAt?: number };

/** mulberry32: a small seeded generator, so a failing order replays. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Server {
  now: number;
  cards: Card[] = [];
  private n = 0;
  constructor(now: number) { this.now = now; }
  add(at: number, asked: boolean, word: string): Card {
    const c = { id: `c${String(++this.n).padStart(4, "0")}`.padEnd(32, "x"), at, asked, readable: true, word };
    this.cards.push(c);
    return c;
  }
  /** A decision row as decisionRowsForViewer sends it: for an answer, `in_queue` says the viewer was asked it. */
  row(c: Card, stamped: boolean) {
    return {
      _id: c.id, status: "answered", question: `card ${c.word}`, options: [], context_md: "", answer_text: "",
      created_at: c.at - MIN, resolved_at: c.at, in_queue: c.asked, ...(stamped ? { team_workspace: WS } : {}),
    };
  }
  /** sessionDecisions.listForUser: the viewer's answers for a day; its rows carry no workspace stamp. */
  queue() { return this.cards.filter((c) => c.readable && c.asked && c.at >= this.now - DAY).map((c) => this.row(c, false)); }
  /** decisionTeamList.listForTeam: the week's answers by the server's clock. */
  team() { return this.cards.filter((c) => c.readable && c.at >= this.now - WEEK).map((c) => this.row(c, true)); }
  private ordered() { return [...this.cards].sort((a, b) => b.at - a.at || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)); }
  /** listAnsweredPage: scans `numItems` answers older than `before`, newest first, from after the cursor's row, and
   *  sends the readable ones. */
  page(args: { before: number; paginationOpts: { numItems: number; cursor: string | null } }): AnsweredPage {
    const all = this.ordered().filter((c) => c.at < args.before);
    const from = args.paginationOpts.cursor ? all.findIndex((c) => c.id === args.paginationOpts.cursor) + 1 : 0;
    const scanned = all.slice(from, from + args.paginationOpts.numItems);
    const isDone = from + scanned.length >= all.length;
    const last = scanned[scanned.length - 1];
    return {
      page: scanned.filter((c) => c.readable).map((c) => this.row(c, true)) as any,
      isDone, continueCursor: last?.id ?? args.paginationOpts.cursor ?? "",
    };
  }
  /** searchAnswered: the readable answers with the word, a page at a time. */
  search(word: string, cursor: string | null, numItems: number): AnsweredPage {
    const hits = this.ordered().filter((c) => c.readable && c.word === word);
    const from = cursor ? Number(cursor) : 0;
    return { page: hits.slice(from, from + numItems).map((c) => this.row(c, true)) as any, isDone: from + numItems >= hits.length, continueCursor: String(from + numItems) };
  }
}

const store = () => useInboxStore.getState() as any;
const held = () => store().sessionDecisions as Record<string, any>;

function run(seed: number): string[] {
  const r = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const server = new Server(Date.UTC(2026, 11, 1));
  // The browser's clock: up to 55 minutes either side of the server's, inside the contract's margin.
  const skew = Math.round((r() * 2 - 1) * 55 * MIN);
  const browserNow = () => server.now + skew;
  for (let i = 0; i < 60; i++) {
    const tie = i > 0 && r() < 0.1;
    server.add(tie ? server.cards[i - 1].at : server.now - Math.round(r() * 60 * DAY), r() < 0.35, pick(WORDS));
  }

  useInboxStore.setState({ sessionDecisions: {}, pending: {} } as any);
  _releaseOlderAnswers();
  let lastReload = server.now;
  const asBrowser = <T,>(f: () => T): T => { setSystemTime(new Date(browserNow())); return f(); };
  const pushQueue = () => asBrowser(() => store().syncTable("sessionDecisions", server.queue(), QUEUE_SYNC));
  const pushTeam = () => asBrowser(() => store().syncTable("sessionDecisions", server.team(), { isDelta: true, pruneAbsentScope: (row: any) => teamFeedAnswersFor(row, WS, Date.now()) }));
  const pushBoth = () => { if (r() < 0.5) { pushQueue(); pushTeam(); } else { pushTeam(); pushQueue(); } };
  let walk: AnsweredWalk = asBrowser(() => startWalk(WS, Date.now()));
  pushBoth();

  const failures: string[] = [];
  const check = (step: string) => {
    const rows = held();
    const reachedBack = walkReachedBack(walk);
    for (const c of server.cards) {
      const row = rows[c.id];
      const drawn = !!row && row.team_workspace === WS && row.status === "answered" && answeredInView(row, reachedBack, browserNow());
      // At the walk's very edge a twin answered in the same millisecond may still be the next page's to send.
      if (c.readable && (c.at >= server.now - WEEK || c.at > reachedBack) && !drawn) {
        failures.push(`seed ${seed}, after ${step}: readable ${c.id.slice(0, 5)} answered ${((server.now - c.at) / DAY).toFixed(2)}d ago is not drawn (walk back to ${((server.now - reachedBack) / DAY).toFixed(2)}d, skew ${(skew / HOUR).toFixed(2)}h)`);
      }
      const inLiveWeek = c.at >= browserNow() - WEEK + HOUR;
      const hiddenBeforeReload = c.hiddenAt !== undefined && c.hiddenAt < lastReload;
      if (!c.readable && row && (inLiveWeek || hiddenBeforeReload)) {
        failures.push(`seed ${seed}, after ${step}: unreadable ${c.id.slice(0, 5)} answered ${((server.now - c.at) / DAY).toFixed(2)}d ago is still held (${inLiveWeek ? "in the live week" : "hidden before a reload"})`);
      }
    }
  };

  const steps: Array<[number, string, () => void]> = [
    [30, "an older page", () => {
      if (walk.done) return;
      walk = asBrowser(() => applyOlderPage(walk, server.page(olderPageArgs(walk, PAGE))));
    }],
    [10, "a new answer", () => { server.add(server.now, r() < 0.4, pick(WORDS)); }],
    [14, "time passing", () => { server.now += Math.round(MIN * 10 + r() * 2 * DAY); }],
    [10, "a session going private", () => {
      const open = server.cards.filter((c) => c.readable);
      if (!open.length) return;
      const c = pick(open);
      c.readable = false;
      c.hiddenAt = server.now;
    }],
    [8, "a search", () => {
      const word = pick(WORDS);
      let cursor: string | null = null;
      for (;;) {
        const res = server.search(word, cursor, PAGE);
        asBrowser(() => applySearchPage(res));
        cursor = res.continueCursor;
        if (res.isDone) break;
      }
      const rows = held();
      for (const c of server.cards) {
        if (c.readable && c.word === word && rows[c.id]?.status !== "answered") failures.push(`seed ${seed}: the search for ${word} did not bring readable ${c.id.slice(0, 5)} answered ${((server.now - c.at) / DAY).toFixed(2)}d ago`);
      }
    }],
    [4, "a reload", () => {
      _releaseOlderAnswers();
      lastReload = server.now;
      walk = asBrowser(() => startWalk(WS, Date.now()));
    }],
  ];
  const total = steps.reduce((n, [w]) => n + w, 0);
  for (let i = 0; i < 80 && failures.length === 0; i++) {
    let x = r() * total;
    const [, name, act] = steps.find(([w]) => (x -= w) < 0) ?? steps[0];
    act();
    pushBoth();
    check(`step ${i + 1} (${name})`);
  }
  // Then read back to the team's first answer: every readable card is drawn, twins at a page's edge too.
  for (let i = 0; i < 200 && !walk.done && failures.length === 0; i++) {
    walk = asBrowser(() => applyOlderPage(walk, server.page(olderPageArgs(walk, PAGE))));
    pushBoth();
    check(`the walk's page ${i + 1} to the end`);
  }
  if (!walk.done) failures.push(`seed ${seed}: the walk never reached the first answer`);
  return failures;
}

describe("the Answered view against a simulated server", () => {
  beforeEach(() => _releaseOlderAnswers());
  afterAll(() => setSystemTime());

  for (let seed = 1; seed <= 40; seed++) {
    test(`seed ${seed}`, () => {
      const failures = run(seed);
      expect(failures.slice(0, 3)).toEqual([]);
    });
  }
});
