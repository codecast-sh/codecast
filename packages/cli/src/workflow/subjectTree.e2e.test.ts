// A session can freeze a change from a checkout other than its own: jx752cc ran in gtm-parlour and its brief sent it to
// work in the communities-hosts worktree, where `cast flow run change` froze ct-114154. Review asked for one change, the
// session fixed it there and then committed it on the change's branch, and Fix findings sat 52 minutes without moving
// (ct-115163). The station watches the checkout the change was frozen from and the change's branch, wherever the
// session itself runs.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseWorkflowSource } from "./parser";
import { git, sandbox, server, start, useSandbox, world as made } from "./subjectStation.testkit";

useSandbox();

/** The session's own checkout, a repository apart from the one it edits. */
function ownCheckout(): string {
  const own = fs.mkdtempSync(path.join(sandbox, "gtm-parlour-"));
  git(own, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(own, "x.txt"), "x\n");
  git(own, "add", "-A");
  git(own, "commit", "-qm", "own");
  return own;
}

const world = (content: string, sessionCwd: string) => {
  const w = made(content, { sessionCwd });
  fs.writeFileSync(path.join(w.root, ".gitignore"), ".codecast/\n");
  git(w.root, "add", ".gitignore");
  git(w.root, "commit", "-qm", "ignore codecast");
  return w;
};

const holding = (root: string) => parseWorkflowSource(`digraph change {
  graph [label="Change", on_failure=stop]
  start [shape=Mdiamond]
  check [flow="tcheck"]
  fix_check [label="Fix check", backend=subject, max_visits=3, hold_unchanged=true, prompt="Check failed on $task_id.\\n\\n$stop_reason\\n\\n$change_return."]
  exit [shape=Msquare, label="Done"]
  start -> check
  check -> exit [condition="outcome = success"]
  check -> fix_check [condition="outcome = failure"]
  fix_check -> check
}`, root);

const briefs = (sent: any[]) => sent.filter((m) => /^Check failed/.test(m.body));
const held = (sent: any[]) => sent.filter((m) => /did not send your change back/.test(m.body));

describe("a subject that runs in another checkout than the one its change was frozen from", () => {
  test("a fix it makes in the frozen-from checkout moves the change", async () => {
    const own = ownCheckout();
    const { root, edit } = world("bad\n", own);
    const s = server(() => edit("good\n"));
    const { outcome } = await start(root, holding(root), { run: { agentTimeout: 4000 } });
    expect(held(s.sent())).toHaveLength(0);
    expect(briefs(s.sent())).toHaveLength(1);
    // The brief names the checkout the run freezes again, which is not the one the session runs in.
    expect(briefs(s.sent())[0].body).toContain(`When you end your turn the run freezes this session's edits in ${root} again.`);
    expect(outcome).toBe("completed");
  }, 60_000);

  test("a fix it commits on the change's branch in the run's worktree moves the change", async () => {
    const own = ownCheckout();
    const { root } = world("bad\n", own);
    const s = server(() => {
      const tree = path.join(root, ".codecast", "worktrees", "change-ct-9");
      fs.writeFileSync(path.join(tree, "a.txt"), "good\n");
      git(tree, "commit", "-qam", "fix");
    });
    const { outcome } = await start(root, holding(root), { run: { agentTimeout: 4000 } });
    expect(held(s.sent())).toHaveLength(0);
    expect(outcome).toBe("completed");
  }, 60_000);

  test("a fix it commits on the change's branch from the frozen-from checkout moves the change", async () => {
    const own = ownCheckout();
    const { root } = world("bad\n", own);
    const s = server(() => {
      // The session cuts its own worktree of the branch elsewhere and commits there; the run's tree holds the branch.
      const other = path.join(sandbox, `fix-elsewhere-${Date.now()}`);
      git(root, "worktree", "add", "-q", "--detach", other, "codecast/change-ct-9");
      fs.writeFileSync(path.join(other, "a.txt"), "good\n");
      git(other, "commit", "-qam", "fix");
      git(root, "update-ref", "refs/heads/codecast/change-ct-9", git(other, "rev-parse", "HEAD"));
    });
    const { outcome } = await start(root, holding(root), { run: { agentTimeout: 4000 } });
    expect(held(s.sent())).toHaveLength(0);
    expect(outcome).toBe("completed");
  }, 60_000);
});
