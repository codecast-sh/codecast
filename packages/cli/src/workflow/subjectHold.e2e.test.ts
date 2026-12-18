// A station with hold_unchanged (Union's Fix findings) does not send back to be checked a change its session's turn left
// as it was: 17 of 44 runs agents cancelled Dec 16–18 were re-checking an unchanged branch at each turn's end
// (ct-114124). It waits for the change to move, or for the session's note on the task saying why a finding does not hold.
import { describe, expect, test } from "bun:test";
import { parseWorkflowSource } from "./parser";
import { CONV, server, start, useSandbox, world } from "./subjectStation.testkit";

useSandbox();

const holding = (root: string) => parseWorkflowSource(`digraph change {
  graph [label="Change", on_failure=stop]
  start [shape=Mdiamond]
  check [flow="tcheck"]
  fix_check [label="Fix check", backend=subject, max_visits=3, hold_unchanged=true, prompt="Check failed on $task_id.\\n\\n$stop_reason"]
  exit [shape=Msquare, label="Done"]
  start -> check
  check -> exit [condition="outcome = success"]
  check -> fix_check [condition="outcome = failure"]
  fix_check -> check
}`, root);

/** The fake server, with what the session does once the run says it holds, and the task's notes. */
function play(onHold: () => void, notes: () => unknown[] = () => []) {
  const s = server(() => {});
  const inner = globalThis.fetch;
  // The session's next turn comes a few reads after the run says it holds, as a real one would.
  let bump = 0;
  let after = -1;
  globalThis.fetch = (async (url: any, init: any) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    const body = JSON.parse(init?.body || "{}");
    if (route === "/cli/work/context") return new Response(JSON.stringify({ comments: notes() }), { status: 200 });
    if (route === "/cli/workflow-runs/progress" && /not checked again/.test(body.waiting_on_session?.note ?? "") && after < 0) after = 3;
    if (route === "/cli/inbox" && after > 0 && --after === 0) { onHold(); bump = 50; }
    const res = await inner(url, init);
    if (route !== "/cli/inbox" || !bump) return res;
    const got = await res.json();
    for (const row of got.sessions ?? []) row.message_count += bump;
    return new Response(JSON.stringify(got), { status: 200 });
  }) as typeof fetch;
  const holds = () => s.calls.filter((c) => c.route === "/cli/workflow-runs/progress" && /not checked again/.test(c.body.waiting_on_session?.note ?? ""));
  return { ...s, holds, briefs: () => s.sent().filter((m) => /^Check failed/.test(m.body)) };
}

describe("a subject station that holds an unchanged change", () => {
  test("a turn that changed nothing is not checked again: the station waits, and goes on once the change moves", async () => {
    const { root, edit } = world("bad\n");
    const s = play(() => edit("good\n"));
    const { outcome } = await start(root, holding(root));
    expect(outcome).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.holds().length).toBeGreaterThan(0);
    expect(s.holds()[0].body.waiting_on_session.note).toContain(`cast task comment ct-9`);
  }, 60_000);

  test("a note the session left on the task after the brief sends the change back to be checked as it is", async () => {
    const { root } = world("bad\n");
    const s = play(() => {}, () => [{ comment_type: "note", conversation_id: CONV, created_at: Date.now(), text: "the check is wrong" }]);
    const { outcome } = await start(root, holding(root));
    expect(outcome).toBe("failed");
    expect(s.holds()).toHaveLength(0);
    expect(s.briefs().length).toBeGreaterThan(1);
  }, 60_000);
});
