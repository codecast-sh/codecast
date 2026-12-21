// End to end (flows.md FL4): a subject that pins dormant at its own station while its task waits on another task
// (ct-110065). Its change is not ready, so the run holds until the session's next turn instead of re-checking it now;
// a dormant pin with nothing to wait on is the answer, as before. Same sandbox and fake server as
// subjectStation.e2e.test.ts.
import { describe, expect, test } from "bun:test";
import { git, server, start, useSandbox, world } from "./subjectStation.testkit";

useSandbox();

describe("a subject that pins dormant while its task waits: the run holds for its next turn (ct-110065)", () => {
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  /**
   * ct-9 is blocked by ct-8. The session pins dormant when the brief reaches it and goes quiet. ct-8 closes after
   * `closesAfter` quiet reads of its row, and two reads later the session works, fixes a.txt and pins dormant again.
   * With `closesAfter` 0, ct-8 is closed from the start and the session fixes a.txt with the brief.
   */
  function waitsOnATask(edit: (t: string) => void, closesAfter: number) {
    let phase: "brief" | "waiting" | "working" | "answered" = "brief";
    let quietReads = 0;
    let pinnedAt = 0;
    const s = server(() => { if (closesAfter === 0) edit("good\n"); }, {
      row: (briefed) => {
        if (!briefed) return {};
        if (phase === "brief") phase = closesAfter === 0 ? "answered" : "waiting";
        if (phase === "waiting" && pinnedAt && ++quietReads >= closesAfter + 2) {
          phase = "working";
          return { work_state: "working", agent_status: "working", message_count: 20 };
        }
        if (phase === "working") {
          edit("good\n");
          phase = "answered";
          pinnedAt = Date.now();
        }
        return { work_state: "dormant", ...(phase === "answered" && closesAfter > 0 ? { message_count: 25 } : {}) };
      },
    });
    const serve = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      if (route === "/cli/work/get") {
        s.calls.push({ route, body });
        if (body.short_id === "ct-8") return json({ short_id: "ct-8", status: quietReads >= closesAfter ? "done" : "in_progress" });
        return json({ short_id: "ct-9", title: "Make a.txt good", status: "in_progress", blocked_by: ["ct-8"] });
      }
      if (route !== "/cli/sessions/state/get" || phase === "brief") return serve(url, init);
      s.calls.push({ route, body });
      pinnedAt ||= Date.now();
      return json({ state: phase === "answered" ? "Fixed a.txt; the run re-checks" : "Waiting on ct-8 to land", status: "dormant", at: pinnedAt });
    }) as typeof fetch;
    return { s, quietReads: () => quietReads };
  }
  const briefs = (s: ReturnType<typeof server>) => s.sent().filter((m) => /^Check failed/.test(m.body));

  test("the run waits through the blocker, and the turn after it clears answers the station", async () => {
    const { root, edit } = world("bad\n");
    const p = waitsOnATask(edit, 6);
    const { outcome } = await start(root);
    expect(outcome).toBe("completed");
    // One brief: the dormant pin while ct-8 was open was never read as the answer, so the check never ran on "bad" twice.
    expect(briefs(p.s)).toHaveLength(1);
    expect(p.quietReads()).toBeGreaterThanOrEqual(8);
    expect(p.s.calls.some((c) => c.route === "/cli/work/get" && c.body.short_id === "ct-8")).toBe(true);
    // The run's row names what it waits on, never as a person's wait; back at work, the brief's note returns.
    const notes = p.s.calls.filter((c) => c.route === "/cli/workflow-runs/progress" && c.body.waiting_on_session).map((c) => c.body.waiting_on_session);
    const held = notes.findIndex((w) => /^Waiting on ct-8;/.test(w.note));
    expect(held).toBeGreaterThan(0);
    expect(notes[held].blocked).toBeUndefined();
    expect(notes[held + 1]?.note).toBe(notes[0].note);
    expect(git(root, "show", "codecast/change-ct-9:a.txt")).toBe("good");
  }, 60_000);

  test("a dormant pin whose blocking task has closed is the answer, as before", async () => {
    const { root, edit } = world("bad\n");
    const p = waitsOnATask(edit, 0);
    const { outcome } = await start(root);
    expect(outcome).toBe("completed");
    expect(briefs(p.s)).toHaveLength(1);
    expect(git(root, "show", "codecast/change-ct-9:a.txt")).toBe("good");
  }, 60_000);

  // th7e85ec0 (ct-101299, blocked by ct-111296): the subject pinned dormant at the brief, a trigger's turn later ended
  // with no new pin while the blocker stayed open, and the run held on the old pin until it was cancelled 72 minutes on.
  test("a turn that ends without a new pin answers the station, though the blocker is still open", async () => {
    const { root, edit } = world("bad\n");
    let phase: "brief" | "waiting" | "turn" | "ended" = "brief";
    let quietReads = 0;
    let pinnedAt = 0;
    const s = server(() => {}, {
      row: (briefed) => {
        if (!briefed) return {};
        if (phase === "brief") phase = "waiting";
        if (phase === "waiting" && pinnedAt && ++quietReads >= 3) {
          phase = "turn";
          return { work_state: "working", agent_status: "working", message_count: 20 };
        }
        if (phase === "turn") {
          edit("good\n");
          phase = "ended";
        }
        return phase === "ended" ? { work_state: "dormant", agent_status: "idle", message_count: 22 } : { work_state: "dormant" };
      },
    });
    const serve = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      if (route === "/cli/work/get") {
        s.calls.push({ route, body });
        if (body.short_id === "ct-8") return json({ short_id: "ct-8", status: "in_progress" });
        return json({ short_id: "ct-9", title: "Make a.txt good", status: "in_progress", blocked_by: ["ct-8"] });
      }
      if (route !== "/cli/sessions/state/get" || phase === "brief") return serve(url, init);
      s.calls.push({ route, body });
      pinnedAt ||= Date.now();
      return json({ state: "Going back through CI after a flaky red", status: "dormant", at: pinnedAt });
    }) as typeof fetch;
    const { outcome } = await start(root);
    expect(outcome).toBe("completed");
    expect(briefs(s)).toHaveLength(1);
    expect(s.calls.filter((c) => c.route === "/cli/workflow-runs/progress" && /^Waiting on ct-8;/.test(c.body.waiting_on_session?.note ?? ""))).not.toHaveLength(0);
    expect(git(root, "show", "codecast/change-ct-9:a.txt")).toBe("good");
  }, 60_000);

  // ct-114154 (th724mgva): blocked by ct-114099, then in review. jx752cc fixed the change with the brief and pinned
  // dormant naming the run as its wake, not the blocker. The station held on ct-114099, which went done at 13:54, and
  // nothing woke either side: the session waited on the run and the run on the session's next turn, for 52 minutes
  // until the session cancelled it (ct-115163). Once the wait clears, the dormant pin from after the brief answers.
  test("a hold on the task's wait ends when the wait clears, though the session takes no further turn", async () => {
    const { root, edit } = world("bad\n");
    let briefed = false;
    let pinnedAt = 0;
    let blockerReads = 0;
    const startedAt = Date.now();
    const s = server(() => { briefed = true; edit("good\n"); }, { row: (b) => (b ? { work_state: "dormant", agent_status: "dormant" } : {}) });
    const serve = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      const body = JSON.parse(init?.body || "{}");
      if (route === "/cli/work/get") {
        s.calls.push({ route, body });
        if (body.short_id === "ct-8") return json({ short_id: "ct-8", status: ++blockerReads > 2 ? "done" : "in_review" });
        return json({ short_id: "ct-9", title: "Make a.txt good", status: "in_progress", blocked_by: ["ct-8"] });
      }
      // Bounded: a run still held well after the wait cleared is ended, so the test fails on its outcome, not its timeout.
      if (route === "/cli/workflow-runs/poll-gate" && Date.now() - startedAt > 15_000) return json({ status: "failed" });
      if (route !== "/cli/sessions/state/get" || !briefed) return serve(url, init);
      s.calls.push({ route, body });
      pinnedAt ||= Date.now();
      return json({ state: "Review fix made; the change flow re-checks it now", status: "dormant", at: pinnedAt });
    }) as typeof fetch;
    const { outcome } = await start(root, undefined, { run: { taskWaitReadMs: 50 } });
    expect(outcome).toBe("completed");
    expect(briefs(s)).toHaveLength(1);
    expect(blockerReads).toBeGreaterThan(2);
    expect(s.calls.some((c) => c.route === "/cli/workflow-runs/progress" && /^Waiting on ct-8;/.test(c.body.waiting_on_session?.note ?? ""))).toBe(true);
    expect(git(root, "show", "codecast/change-ct-9:a.txt")).toBe("good");
  }, 60_000);
});
