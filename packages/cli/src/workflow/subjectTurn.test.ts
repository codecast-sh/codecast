import { describe, expect, test } from "bun:test";
import { ENDED_QUIET_MS, PUSHED_QUIET_MS, PUSHED_REPLY_QUIET_MS, SubjectTurn } from "./subjectTurn";

const MIN = 60_000;

/** A turn whose branch reads each of `heads` in turn (the last one after), on a clock the test moves. */
function turn(heads: Array<string | null | undefined>) {
  let now = 1_000_000;
  const said: string[] = [];
  let reads = 0;
  const t = new SubjectTurn({
    cwd: "/repo", branch: "codecast/change-ct-1", shortId: "jx7abcd",
    say: (w) => { said.push(w); },
    now: () => now,
    readHead: async () => heads[Math.min(reads++, heads.length - 1)],
  });
  // A row as fresh as the clock, so its status is trusted.
  const row = (agent_status: string | null, message_count = 30, work_state = "working") => ({ work_state, agent_status, message_count, ts: now });
  return { t, said, row, advance: (ms: number) => { now += ms; }, at: () => now };
}

describe("when the run's subject has answered its brief", () => {
  test("idle, done and dormant end the turn, whatever background work keeps its row working; inside a turn never does", async () => {
    const { t, row } = turn(["a"]);
    await t.begin();
    for (const s of ["idle", "done", "dormant"]) {
      expect(t.state(row(s))).toBe("dormant");
      expect(await t.atWork(row(s), false, 10)).toBe(false);
    }
    for (const s of ["working", "thinking", "compacting"]) {
      expect(t.state(row(s))).toBe("working");
      expect(await t.atWork(row(s), false, 10)).toBe(true);
    }
    expect(t.state(row(null))).toBe("working");
    expect(await t.atWork(row(null), false, 10)).toBe(true);
    // Its transcript growing, or not yet past the brief and its reply, is work.
    expect(await t.atWork(row("idle"), true, 10)).toBe(true);
    expect(await t.atWork(row("done", 11, "done"), false, 10)).toBe(true);
  });

  test("waiting on background work it started, with no push, is still the brief's work: the run waits", async () => {
    const { t, row, advance } = turn(["a"]);
    await t.begin();
    for (let i = 0; i < 40; i++) {
      advance(MIN);
      expect(await t.atWork(row("waiting"), false, 10)).toBe(true);
      expect(t.state(row("waiting"))).toBe("working");
    }
  });

  // ct-102698: its subject pushed the fix, ended its turn on waiting (agents still running) and went quiet.
  test("waiting after a push of the change's branch since the brief ends once the session is quiet the window; the words say it pushed", async () => {
    const { t, said, row, advance } = turn(["a", "a", "b"]);
    await t.begin();
    expect(await t.atWork(row("waiting"), false, 10)).toBe(true);
    advance(MIN);
    expect(await t.atWork(row("waiting"), false, 10)).toBe(true);
    expect(said).toEqual([]);
    advance(MIN);
    expect(await t.atWork(row("waiting"), false, 10)).toBe(true);
    expect(said).toEqual(["waiting for jx7abcd to finish; it pushed b just now"]);
    advance(5 * MIN);
    expect(await t.atWork(row("waiting"), false, 10)).toBe(true);
    expect(said.at(-1)).toBe("waiting for jx7abcd to finish; it pushed b 5 min ago");
    expect(t.state(row("waiting"))).toBe("working");
    advance(PUSHED_QUIET_MS);
    expect(await t.atWork(row("waiting"), false, 10)).toBe(false);
    expect(t.state(row("waiting"))).toBe("dormant");
  });

  test("a trusted in-turn status holds the wait after a push, through any silence; one quiet past the trust window reads idle", async () => {
    const { t, row, advance, at } = turn(["a", "b"]);
    await t.begin();
    advance(MIN);
    expect(await t.atWork(row("working"), false, 10)).toBe(true);
    advance(16 * MIN);
    expect(await t.atWork(row("working"), false, 10)).toBe(true);
    expect(t.state(row("working"))).toBe("working");
    // The server's trust decay: an in-turn status whose session synced nothing for an hour is idle.
    const stale = { ...row("working"), ts: at() - 61 * MIN };
    expect(await t.atWork(stale, false, 10)).toBe(false);
  });

  test("the quiet window counts from the transcript's last move", async () => {
    const { t, row, advance } = turn(["a", "b"]);
    await t.begin();
    advance(MIN);
    expect(await t.atWork(row("waiting", 30), false, 10)).toBe(true);
    advance(PUSHED_QUIET_MS - MIN);
    expect(await t.atWork(row("waiting", 31), true, 10)).toBe(true);
    advance(PUSHED_QUIET_MS - MIN);
    expect(await t.atWork(row("waiting", 31), false, 10)).toBe(true);
    advance(2 * MIN);
    expect(await t.atWork(row("waiting", 31), false, 10)).toBe(false);
  });

  test("a head that could not be read at the brief is read again on a later poll; a branch origin lacked at the brief counts once it appears", async () => {
    const failed = turn([undefined, undefined, "a", "b"]);
    await failed.t.begin();
    for (let i = 0; i < 3; i++) { failed.advance(MIN); await failed.t.atWork(failed.row("waiting"), false, 10); }
    expect(failed.said).toEqual(["waiting for jx7abcd to finish; it pushed b just now"]);
    const absent = turn([null, "c"]);
    await absent.t.begin();
    absent.advance(MIN);
    await absent.t.atWork(absent.row("waiting"), false, 10);
    expect(absent.said).toEqual(["waiting for jx7abcd to finish; it pushed c just now"]);
  });

  test("no branch to read never answers by a push", async () => {
    let now = 0;
    const t = await new SubjectTurn({ cwd: "/repo", branch: null, shortId: "jx7abcd", say: () => {}, now: () => now, readHead: async () => "x" }).begin();
    now += PUSHED_QUIET_MS * 4;
    expect(await t.atWork({ work_state: "working", agent_status: "waiting", message_count: 30, ts: now }, false, 10)).toBe(true);
  });

  // A session on a clock set to a real day (UTC), whose pin and transcript tail the test scripts as it goes.
  function day(heads: Array<string | null | undefined>, start: string) {
    let now = utc(start);
    let reads = 0;
    const said: string[] = [];
    const s = { pin: null as null | { status: string; at: number }, tail: [] as Array<{ role: string; timestamp: string; tool_calls?: unknown[] }>, count: 0, calls: 0 };
    const t = new SubjectTurn({
      cwd: "/repo", branch: "pl1206-phase3-eval-worlds", shortId: "jx7dqg4", conversationId: "jx7dqg4full",
      say: (w) => { said.push(w); }, now: () => now,
      readHead: async () => heads[Math.min(reads++, heads.length - 1)],
      call: async (route) => {
        s.calls++;
        if (route === "/cli/sessions/state/get") return s.pin;
        if (route === "/cli/read") return { conversation: { message_count: s.count }, messages: s.tail };
        throw new Error(`unplanned route ${route}`);
      },
    });
    return { t, s, said, to: (hms: string) => { now = utc(hms); }, at: () => now };
  }
  const utc = (hms: string) => Date.parse(`2026-12-15T${hms}Z`);
  const iso = (hms: string) => new Date(utc(hms)).toISOString();

  // th77efwe, Fix findings, subject jx7dqg4: briefed at 03:37:04 (message 658), it fixed the finding, pushed 16ae293 and
  // ended its turn on a final reply at 03:50:51 (680). Its status kept reading working, the conversation unchanged since
  // 03:50:51, so the station waited until 04:50:42, an hour on, saying "it pushed 16ae293 58 min ago" at 04:49.
  test("th77efwe: an in-turn status that outlived the subject's final reply ends the turn after ENDED_QUIET_MS", async () => {
    const { t, s, to } = day(["7ec6e07", "16ae293"], "03:35:49");
    await t.begin();
    const row = (count: number, lastAt: string) => ({ work_state: "working", agent_status: "working", message_count: count, ts: utc(lastAt) });
    s.count = 680;
    s.tail = [
      { role: "assistant", timestamp: iso("03:49:19"), tool_calls: [{ name: "Bash" }] },
      { role: "user", timestamp: iso("03:50:46") },
      { role: "assistant", timestamp: iso("03:50:51") },
    ];
    to("03:51:10");
    expect(await t.atWork(row(680, "03:50:51"), true, 657, utc("03:37:04"))).toBe(true);
    to("03:55:00");
    expect(await t.atWork(row(680, "03:50:51"), false, 657, utc("03:37:04"))).toBe(true);
    to("03:56:30");
    expect(await t.atWork(row(680, "03:50:51"), false, 657, utc("03:37:04"))).toBe(false);
    expect(t.state(row(680, "03:50:51"))).toBe("dormant");
    // The message it was sent at 04:48:44 starts a turn: at work again until that turn shows its own end.
    s.count = 681;
    s.tail = [...s.tail, { role: "user", timestamp: iso("04:48:44") }];
    to("04:48:50");
    expect(await t.atWork(row(681, "04:48:44"), true, 657, utc("03:37:04"))).toBe(true);
  });

  test("an in-turn status whose transcript ends on its own tool call is at work however long the call runs", async () => {
    const { t, s, to } = day(["a"], "10:00:00");
    await t.begin();
    s.count = 40;
    s.tail = [{ role: "assistant", timestamp: iso("10:01:00"), tool_calls: [{ name: "Bash" }] }];
    const row = { work_state: "working", agent_status: "working", message_count: 40, ts: utc("10:01:00") };
    for (const hms of ["10:01:30", "10:10:00", "10:30:00", "10:55:00"]) {
      to(hms);
      expect(await t.atWork(row, false, 10, utc("09:59:00"))).toBe(true);
    }
    // A compaction posts nothing while it runs, whatever the transcript ended on.
    s.tail = [{ role: "assistant", timestamp: iso("10:01:00") }];
    to("10:56:00");
    expect(await t.atWork({ ...row, agent_status: "compacting", ts: utc("10:55:30") }, false, 10, utc("09:59:00"))).toBe(true);
  });

  // th7e85ec0, Fix findings, subject jx75gc44 (statuses from its daemon's log): briefed at 05:21:39 (message 387), it
  // judged the red a flake, pinned dormant at 05:24:18 and ended its turn (dormant, 05:24:24) while ct-101299 waited on
  // ct-111296, so the run held on its task. A trigger's turn ran 05:31:37 to 05:31:59 (to message 411) and settled idle
  // with no new pin; the run read the 05:24:18 pin again, held again, and sat until it was cancelled at 06:33:36.
  test("th7e85ec0: a hold on the run's task stands on one pin until the subject's next turn ends; a new pin holds again", async () => {
    const { t } = day(["b38a295"], "05:21:25");
    await t.begin();
    const pinAt = utc("05:24:18");
    expect(await t.atWork({ work_state: "dormant", agent_status: "dormant", message_count: 404, ts: utc("05:24:24") }, false, 386, utc("05:21:39"))).toBe(false);
    expect(t.holdsOn(pinAt, 404)).toBe(true);
    // Polls with nothing new keep the hold.
    expect(t.holdsOn(pinAt, 404)).toBe(true);
    // The trigger's turn: at work while it runs, then idle at 05:31:59 under the same pin.
    expect(await t.atWork({ work_state: "working", agent_status: "working", message_count: 408, ts: utc("05:31:48") }, true, 386, utc("05:21:39"))).toBe(true);
    expect(await t.atWork({ work_state: "dormant", agent_status: "idle", message_count: 411, ts: utc("05:31:59") }, false, 386, utc("05:21:39"))).toBe(false);
    expect(t.holdsOn(pinAt, 411)).toBe(false);
    // A turn that pins dormant again is a new word on the wait, and holds.
    expect(t.holdsOn(utc("05:31:58"), 411)).toBe(true);
  });

  test("waiting on background work ends on a pin of who acts next set after the brief; a pin from before it does not", async () => {
    const { t, s, to } = day(["a"], "12:00:00");
    await t.begin();
    const row = { work_state: "working", agent_status: "waiting", message_count: 30, ts: utc("12:05:00") };
    s.count = 30;
    s.tail = [{ role: "assistant", timestamp: iso("12:05:00") }];
    s.pin = { status: "dormant", at: utc("11:00:00") };
    to("12:06:00");
    expect(await t.atWork(row, false, 10, utc("12:00:30"))).toBe(true);
    s.pin = { status: "done", at: utc("12:04:50") };
    to("12:07:10");
    expect(await t.atWork(row, false, 10, utc("12:00:30"))).toBe(false);
    expect(t.state(row)).toBe("dormant");
  });

  // chg-40, Fix CI: jx788yr pushed at 08:05:37 and said so at 08:05:45, its background checks still going. A notice about
  // another of its changes at 08:15:20 started the wait over, and the run went on at 08:37.
  test("chg-40: a push and a final reply answer after PUSHED_REPLY_QUIET_MS, before the next notice starts a turn", async () => {
    const { t, s, to } = day(["45ed3a1", "fa60874"], "08:03:52");
    await t.begin();
    s.count = 30;
    const row = { work_state: "working", agent_status: "waiting", message_count: 30, ts: utc("08:05:45") };
    // Its last word calls a tool: the turn goes on, and only the long window counts.
    s.tail = [{ role: "assistant", timestamp: iso("08:05:39"), tool_calls: [{}] }];
    to("08:05:50");
    expect(await t.atWork(row, false, 10, utc("08:03:52"))).toBe(true);
    to("08:10:00");
    expect(await t.atWork(row, false, 10, utc("08:03:52"))).toBe(true);
    s.tail = [{ role: "assistant", timestamp: iso("08:10:05") }];
    to("08:11:00");
    expect(await t.atWork(row, false, 10, utc("08:03:52"))).toBe(true);
    to(new Date(utc("08:10:05") + PUSHED_REPLY_QUIET_MS).toISOString().slice(11, 19));
    expect(await t.atWork(row, false, 10, utc("08:03:52"))).toBe(false);
    expect(t.state(row)).toBe("dormant");
  });

  test("a final reply with no push still leaves the run waiting for the background work", async () => {
    const { t, s, to } = day(["a"], "12:00:00");
    await t.begin();
    s.count = 30;
    s.tail = [{ role: "assistant", timestamp: iso("12:02:00") }];
    to("12:40:00");
    expect(await t.atWork({ work_state: "working", agent_status: "waiting", message_count: 30, ts: utc("12:39:00") }, false, 10, utc("12:00:30"))).toBe(true);
  });

  test("after a push, the quiet window counts the subject's own messages, never what others send it", async () => {
    const { t, s, to } = day(["a", "b"], "12:00:00");
    await t.begin();
    s.tail = [{ role: "assistant", timestamp: iso("12:02:00") }];
    for (let i = 0; i <= 18; i++) {
      // A notification every few minutes that it has not answered grows the transcript.
      s.count = 30 + Math.floor(i / 3);
      if (i % 3 === 0 && i) s.tail = [...s.tail, { role: "user", timestamp: new Date(utc("12:02:00") + i * 60_000).toISOString() }];
      to(new Date(utc("12:02:00") + i * 60_000).toISOString().slice(11, 19));
      const at = await t.atWork({ work_state: "working", agent_status: "waiting", message_count: s.count, ts: utc("12:02:00") }, false, 10, utc("12:00:30"));
      expect(at).toBe(i < 15);
    }
  });
});
