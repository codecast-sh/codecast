import { beforeEach, describe, expect, test } from "bun:test";
import { EMPTY_MS, HEARTBEAT_MS, LIST_MS, resetPoll, watchedPrTick, type PollDeps } from "./watchedPrPoll.js";
import { T0, answer, comment, fakeGh, pullRequest } from "./watchedPr.testkit.js";

type Post = { url: string; body: any };

/** A codecast that answers the exchange: the list it holds, and "applied" to every report. */
function codecast(list: Array<{ id: string; repository: string; number: number; since: number; looked_at: number }>) {
  const posts: Post[] = [];
  let status = 200;
  let results: (body: any) => Array<{ id: string; result: string }> = (body) => (body.reports ?? []).map((r: any) => ({ id: r.id, result: "applied" }));
  const post: PollDeps["post"] = async (url, body) => {
    posts.push({ url, body: structuredClone(body) });
    return { status, json: status === 200 ? { results: results(body), watch: list } : null };
  };
  return { posts, post, list, setStatus: (s: number) => { status = s; }, setResults: (fn: typeof results) => { results = fn; } };
}

const row = (n = 1) => ({ id: `w${n}`, repository: "acme/widgets", number: n, since: 0, looked_at: T0 });
let now = T0;
const opts = (lines: string[] = []) => ({ siteUrl: "https://codecast.example", token: "cli-token-for-tests", log: (l: string) => lines.push(l) });
const deps = (gh: ReturnType<typeof fakeGh>, cc: ReturnType<typeof codecast>): PollDeps => ({ run: gh.run, now: () => now, post: cc.post });
const reports = (cc: ReturnType<typeof codecast>) => cc.posts.flatMap((p) => p.body.reports ?? []);

beforeEach(() => { resetPoll(); now = T0; });

describe("the tick", () => {
  test("without a site or a token it does nothing at all", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    await watchedPrTick({ siteUrl: null, token: null, log() {} }, deps(gh, cc));
    expect(cc.posts).toHaveLength(0);
    expect(gh.calls).toHaveLength(0);
  });

  test("an empty list costs one request now and the next one five minutes later, and asks GitHub for nothing", async () => {
    const gh = fakeGh(answer([]));
    const cc = codecast([]);
    await watchedPrTick(opts(), deps(gh, cc));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    now += 3 * 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts).toHaveLength(1);
    now += EMPTY_MS;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts).toHaveLength(2);
    expect(gh.calls).toHaveLength(0);
  });

  test("the first look is reported, a quiet one after it is not, and a heartbeat comes every four minutes", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(1);
    expect(reports(cc)[0]).toMatchObject({ id: "w1", read: { title: "Add the thing" }, notes: [] });
    expect(JSON.stringify(cc.posts)).not.toContain("gh_");

    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(1);
    expect(gh.calls).toHaveLength(2);

    now += HEARTBEAT_MS;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(2);
  });

  test("a new comment is reported at the next look, and a stale list is asked for again", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    gh.replace(answer([pullRequest({ comments: { pageInfo: { hasPreviousPage: false }, nodes: [comment(5, 1)] } })]));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(2);
    expect(reports(cc)[1].notes).toHaveLength(1);
    now += LIST_MS;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts.some((p) => !p.body.reports)).toBe(true);
  });

  test("one request to GitHub covers every pull request, however many are watched", async () => {
    const gh = fakeGh(answer([pullRequest(), pullRequest(), pullRequest()]));
    const cc = codecast([row(1), row(2), row(3)]);
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(1);
    expect(reports(cc).map((r) => r.id)).toEqual(["w1", "w2", "w3"]);
  });

  test("more than one call may hold are looked at and reported ten at a time, and none is left out", async () => {
    const ten = Array.from({ length: 10 }, () => pullRequest());
    const gh = fakeGh(answer(ten), answer(ten), answer([pullRequest(), pullRequest(), pullRequest()]));
    const cc = codecast(Array.from({ length: 23 }, (_, i) => row(i + 1)));
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(3);
    expect(cc.posts.map((p) => p.body.reports?.length ?? 0)).toEqual([0, 10, 10, 3]);
    expect(new Set(reports(cc).map((r) => r.id)).size).toBe(23);
  });

  test("a rate limit met on the first ten is told on all of them, and no second request goes to GitHub", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded" });
    const cc = codecast(Array.from({ length: 13 }, (_, i) => row(i + 1)));
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(1);
    expect(reports(cc).map((r) => r.problem)).toEqual(Array(13).fill("rate_limited"));
  });

  test("a restarted daemon reports again from nothing: the server counts each note once", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    resetPoll();
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(2);
  });

  test("the pull request the server calls gone is dropped from what is kept", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    cc.setResults((body) => (body.reports ?? []).map((r: any) => ({ id: r.id, result: "gone" })));
    await watchedPrTick(opts(), deps(gh, cc));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(2);
  });
});

describe("how a report tells its time, and one the server did not take", () => {
  test("it says how long ago the look was by this machine's own clock, never the clock itself", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    const slow: PollDeps = { run: async (a, i) => { now += 2_000; return gh.run(a, i); }, now: () => now, post: cc.post };
    await watchedPrTick(opts(), slow);
    expect(reports(cc)[0].read_ago_ms).toBe(2_000);
    expect(JSON.stringify(cc.posts)).not.toContain("read_at");
  });

  test("the second batch of ten counts from its own look, not from the start of the cycle", async () => {
    const list = Array.from({ length: 12 }, (_, i) => row(i + 1));
    const cc = codecast(list);
    const gh = fakeGh(answer(list.slice(0, 10).map(() => pullRequest())), answer(list.slice(10).map(() => pullRequest())));
    // Each answer of gh takes forty seconds.
    const slow: PollDeps = { ...deps(gh, cc), run: async (args, stdin) => { now += 40_000; return gh.run(args, stdin); } };
    await watchedPrTick(opts(), slow);
    expect(reports(cc)).toHaveLength(12);
    expect(reports(cc).map((r) => r.read_ago_ms)).toEqual(Array(12).fill(40_000));
  });

  test("a look the server took for a stale one was not heard, so it is sent again next time", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    cc.setResults((body) => (body.reports ?? []).map((r: any) => ({ id: r.id, result: "stale" })));
    await watchedPrTick(opts(), deps(gh, cc));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(2);
    cc.setResults((body) => (body.reports ?? []).map((r: any) => ({ id: r.id, result: "applied" })));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(3);
  });

  test("a cycle slower than a minute is still going when the next is due: the second leaves at once", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const held: PollDeps = { run: gh.run, now: () => now, post: async (url, body) => { await gate; return cc.post(url, body); } };
    const first = watchedPrTick(opts(), held);
    await new Promise((r) => setTimeout(r, 0));
    now += 60_000;
    await watchedPrTick(opts(), held);
    expect(cc.posts).toHaveLength(0);
    expect(gh.calls).toHaveLength(0);
    release();
    await first;
    expect(reports(cc)).toHaveLength(1);
    // The guard lifts when the cycle ends, even on a failure.
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts.length).toBeGreaterThan(1);
  });
});

describe("when something is wrong", () => {
  test("a signed out gh is reported once as the reason, and again only when it changes", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" });
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toEqual([{ id: "w1", read_ago_ms: 0, problem: "signed_out" }]);
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)).toHaveLength(1);
    gh.replace(answer([pullRequest()]));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(reports(cc)[1].problem).toBeUndefined();
    expect(reports(cc)[1].read).toBeDefined();
  });

  test("every request names the machine that makes it, so the server can say which one cannot read", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" });
    const cc = codecast([row()]);
    await watchedPrTick({ ...opts(), deviceId: "dev-mine" }, deps(gh, cc));
    expect(cc.posts.length).toBeGreaterThanOrEqual(2);
    expect(cc.posts.every((p) => p.body.device_id === "dev-mine")).toBe(true);
    resetPoll();
    const older = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, older));
    expect(older.posts.some((p) => "device_id" in p.body)).toBe(false);
  });

  test("a rate limit is told once and waited out", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded" });
    const cc = codecast([row()]);
    const lines: string[] = [];
    await watchedPrTick(opts(lines), deps(gh, cc));
    expect(reports(cc)).toEqual([{ id: "w1", read_ago_ms: 0, problem: "rate_limited" }]);
    expect(lines.join("\n")).toContain("rate limiting");
    for (let i = 0; i < 10; i++) { now += 60_000; await watchedPrTick(opts(), deps(gh, cc)); }
    expect(gh.calls).toHaveLength(1);
    now += 6 * 60_000;
    gh.replace(answer([pullRequest()]));
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(2);
  });

  test("a rate limit that is still there when the wait is over is told again, the card having read the first as a machine gone off by then", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded" });
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    now += 16 * 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(2);
    expect(reports(cc)).toHaveLength(2);
  });

  test("a long wait repeats the problem every heartbeat, and asks GitHub for nothing meanwhile", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded\nretry-after: 3600" });
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    for (let i = 0; i < 30; i++) { now += 60_000; await watchedPrTick(opts(), deps(gh, cc)); }
    expect(gh.calls).toHaveLength(1);
    expect(reports(cc)).toHaveLength(4);
    expect(reports(cc).every((r: any) => r.problem === "rate_limited")).toBe(true);
  });

  test("a codecast that does not answer backs off, doubling to a ceiling, and a good answer ends it", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    const cc = codecast([row()]);
    cc.setStatus(503);
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts).toHaveLength(1);
    now += 30_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts).toHaveLength(1);
    now += 31_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts).toHaveLength(2);
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(cc.posts).toHaveLength(2);
    now += 61_000;
    cc.setStatus(200);
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(1);
    expect(reports(cc)).toHaveLength(1);
  });

  test("a gh that fails in an unknown way is tried again at the next minute and reports nothing", async () => {
    const gh = fakeGh({ code: 1, stdout: "", stderr: "i/o timeout" });
    const cc = codecast([row()]);
    await watchedPrTick(opts(), deps(gh, cc));
    now += 60_000;
    await watchedPrTick(opts(), deps(gh, cc));
    expect(gh.calls).toHaveLength(2);
    expect(reports(cc)).toHaveLength(0);
  });
});
