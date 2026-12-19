// A station with hold_unchanged (Union's Fix findings) does not send back to be checked a change its session's turn left
// as it was: 17 of 44 runs agents cancelled Dec 16–18 were re-checking an unchanged branch at each turn's end
// (ct-114124). It waits for the change to move, or for the session's note on the task saying why a finding does not hold.
import { describe, expect, test } from "bun:test";
import { parseWorkflowSource } from "./parser";
import { HAND_KILLED, HELD_UNCHANGED } from "@codecast/shared/contracts/lineWords";
import * as fs from "node:fs";
import * as path from "node:path";
import { CONV, git, graphIn, server, start, useSandbox, world as made } from "./subjectStation.testkit";

useSandbox();

// A repository ignores codecast's own files, as real ones do: the run worktree's setup log is not the session's change.
const world = (content: string) => {
  const w = made(content);
  fs.writeFileSync(path.join(w.root, ".gitignore"), ".codecast/\n");
  git(w.root, "add", ".gitignore");
  git(w.root, "commit", "-qm", "ignore codecast");
  return w;
};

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

/** The fake server, with what the session does a few reads after the run's message says it holds, and the task's comments. */
function play(onHold?: () => void, notes: () => unknown[] = () => []) {
  const s = server(() => {});
  const inner = globalThis.fetch;
  // The session's next turn comes a few reads after the hold's message reaches it, as a real one would.
  let bump = 0;
  let after = -1;
  globalThis.fetch = (async (url: any, init: any) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    const body = JSON.parse(init?.body || "{}");
    if (route === "/cli/work/context") return new Response(JSON.stringify({ comments: notes() }), { status: 200 });
    if (onHold && route === "/cli/messages/send" && /did not send your change back/.test(body.body ?? "") && after < 0) after = 3;
    if (route === "/cli/inbox" && after > 0 && --after === 0) { onHold!(); bump = 50; }
    const res = await inner(url, init);
    if (route !== "/cli/inbox" || !bump) return res;
    const got = await res.json();
    for (const row of got.sessions ?? []) row.message_count += bump;
    return new Response(JSON.stringify(got), { status: 200 });
  }) as typeof fetch;
  const holds = () => s.calls.filter((c) => c.route === "/cli/workflow-runs/progress" && /not checked again/.test(c.body.waiting_on_session?.note ?? ""));
  return { ...s, holds, told: () => s.sent().filter((m) => /did not send your change back/.test(m.body)), briefs: () => s.sent().filter((m) => /^Check failed/.test(m.body)) };
}

describe("a subject station that holds an unchanged change", () => {
  test("a turn that changed nothing is not checked again: the station waits, and goes on once the change moves", async () => {
    const { root, edit } = world("bad\n");
    const s = play(() => edit("good\n"));
    const { outcome } = await start(root, holding(root));
    expect(outcome).toBe("completed");
    expect(s.briefs()).toHaveLength(1);
    expect(s.holds().length).toBeGreaterThan(0);
    // The session is told it is held, and how to go on, in a message that wakes it.
    expect(s.told()).toHaveLength(1);
    expect(s.told()[0]).toMatchObject({ to: CONV, wake: true });
    expect(s.told()[0].body).toContain("cast task comment ct-9");
  }, 60_000);

  test("a session told it is held that takes no further turn ends the run as held, not as a hand gone quiet", async () => {
    const { root } = world("bad\n");
    const s = play();
    // The session takes no turn after the message, so the wait's quiet window ends it.
    const { outcome } = await start(root, holding(root), { run: { agentTimeout: 1500 } });
    expect(outcome).toBe("failed");
    expect(s.told()).toHaveLength(1);
    expect(s.briefs()).toHaveLength(1);
    // The stop keeps the kill note's form the web reads (lineWords.ts HAND_KILLED), closed with what it held.
    const said = s.calls.map((c) => String(c.body?.fail_reason ?? c.body?.error ?? "")).find((r) => HELD_UNCHANGED.test(r));
    expect(said).toMatch(HAND_KILLED);
    expect(said).toMatch(/^hand jx7ssss killed after \d+m at fix_check \(it showed no work for \d+m\); held unchanged:/);
  }, 60_000);

  test("a comment the session left on the task after the brief, of any kind but progress, sends the change back to be checked", async () => {
    const { root } = world("bad\n");
    const s = play(undefined, () => [{ comment_type: "review", conversation_id: CONV, created_at: Date.now(), text: "the check is wrong" }]);
    const { outcome } = await start(root, holding(root));
    expect(outcome).toBe("failed");
    expect(s.told()).toHaveLength(0);
    expect(s.briefs().length).toBeGreaterThan(1);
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

// A runner that stops mid-wait (a restart, a sleep) is resumed by its daemon at the station it stood in. ct-113672's
// Fix findings sent its subject the same findings three times in one visit, once per restart, each a turn spent on a
// change that had not moved (ct-114674).
describe("a runner resumed while its subject station waits", () => {
  /** The server, playing a session that takes a turn and pins blocked once `enough` (what it was sent) says the runner
   *  has gone as far as wanted, and then ends the run, as a runner parked on that pin reads before it stops. */
  function stopping(enough: (sent: any[]) => boolean, count?: number) {
    let stop = false;
    // The turn shows a read after the stop, so a wait started at the stop (the hold's, after its message) sees it.
    let reads = 0;
    const play = server(() => {}, { row: () => (stop ? { message_count: (count ?? 40) + (++reads > 1 ? 15 : 10) } : count ? { message_count: count } : {}) });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => {
      const route = String(url).replace(/^https?:\/\/[^/]+/, "");
      stop ||= enough(play.sent());
      const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (stop && route === "/cli/sessions/state/get") return reply({ state: "Waiting on ct-8", status: "blocked", at: Date.now() });
      if (stop && route === "/cli/workflow-runs/poll-gate") return reply({ status: "failed" });
      return inner(url, init);
    }) as typeof fetch;
    return play;
  }
  const resume = { status: "running", current_node_id: "fix_check", node_statuses: [{ node_id: "start", status: "completed", completed_at: 1 }] };
  // The session fixes the change in the run's worktree, which the refreeze reads, while the runner is down.
  const fixInRunTree = (root: string) => fs.writeFileSync(path.join(root, ".codecast", "worktrees", "change-ct-9", "a.txt"), "good\n");
  const briefs = (sent: any[]) => sent.filter((m) => /^Check failed/.test(m.body));
  const told = (sent: any[]) => sent.filter((m) => /did not send your change back/.test(m.body));

  test("waits on the brief it already sent rather than sending it again", async () => {
    const { root } = world("bad\n");
    const graph = graphIn(root);
    const first = stopping((sent) => briefs(sent).length > 0);
    expect((await start(root, graph)).outcome).toBe("failed");
    expect(briefs(first.sent())).toHaveLength(1);
    fixInRunTree(root);
    const second = server(() => {}, { row: () => ({ message_count: 90 }) });
    const { outcome } = await start(root, graph, { run: { resume } as any });
    expect(outcome).toBe("completed");
    expect(briefs(second.sent())).toHaveLength(0);
  }, 60_000);

  test("a held station resumed does not brief or tell the session again, and goes on once the change moves", async () => {
    const { root } = world("bad\n");
    const graph = holding(root);
    const first = stopping((sent) => told(sent).length > 0);
    expect((await start(root, graph)).outcome).toBe("failed");
    expect(briefs(first.sent())).toHaveLength(1);
    expect(told(first.sent())).toHaveLength(1);
    fixInRunTree(root);
    const second = server(() => {}, { row: () => ({ message_count: 90 }) });
    const { outcome } = await start(root, graph, { run: { resume } as any });
    expect(outcome).toBe("completed");
    expect(briefs(second.sent())).toHaveLength(0);
    expect(told(second.sent())).toHaveLength(0);
  }, 60_000);

  test("a held station resumed whose session's next turn still leaves the change as it was does not tell it again", async () => {
    const { root } = world("bad\n");
    const graph = holding(root);
    const first = stopping((sent) => told(sent).length > 0);
    expect((await start(root, graph)).outcome).toBe("failed");
    expect(told(first.sent())).toHaveLength(1);
    // The session takes a turn and changes nothing; the run then ends while it waits.
    const until = Date.now() + 1500;
    const second = stopping(() => Date.now() > until, 90);
    expect((await start(root, graph, { run: { resume } as any })).outcome).toBe("failed");
    expect(second.calls.some((c) => c.route === "/cli/workflow-runs/progress" && /not checked again/.test(c.body.waiting_on_session?.note ?? ""))).toBe(true);
    expect(briefs(second.sent())).toHaveLength(0);
    expect(told(second.sent())).toHaveLength(0);
  }, 60_000);
});
