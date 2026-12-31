// Land with no pull request asks what its run's review covers (docs/architecture/changes.md CH10), through the whole
// station on real git: exit 8 sends the change back to its reviewer with nothing landed.
import { describe, expect, test } from "bun:test";
import { landExit } from "./mergeStation";
import { setup, T } from "./mergeStation.testkit";

type World = ReturnType<typeof setup>;
/** The server's merge proof for a run whose verdict lives on it. */
const proves = (s: World, proof: object) => { s.answers["/cli/workflow-runs/merge-proof"] = () => ({ review_required: true, enforce: true, unreviewed: null, ...proof }); };
const ship = (head_sha: string, verdict = "ship") => ({ verdict, head_sha });

/** Land `head` as a stamped run after `arrange` said what the server holds; `landed` is whether main moved. */
async function landing(arrange: (s: World, head: string) => void, stamped = true) {
  const s = setup();
  try {
    const head = s.branch("feature.txt", "new\n");
    arrange(s, head);
    const before = s.originMain();
    const r = await s.land(head, { stamped });
    return { ...r, head, landed: s.originMain() !== before, logged: s.logged.join("\n") };
  } finally { s.done(); }
}

describe("a direct landing and its review", () => {
  test("a ship verdict on the head lands", async () => {
    const r = await landing((s, head) => proves(s, { direct: { review: ship(head), rebases: [] } }));
    expect([r.code, r.landed]).toEqual([0, true]);
  }, T);

  test("no ship verdict, or one on another commit, lands nothing and goes back to review (exit 8)", async () => {
    const none = await landing((s) => proves(s, { direct: { review: null, rebases: [] } }));
    expect([none.code, none.landed]).toEqual([8, false]);
    expect(none.line).toContain(`no review covers ${none.head.slice(0, 10)}: no ship verdict is recorded on this run`);
    // The flow's edge reads the exit as it is.
    expect(landExit(none).code).toBe(8);
    const other = await landing((s) => proves(s, { direct: { review: ship(s.main()), rebases: [] } }));
    expect([other.code, other.landed]).toEqual([8, false]);
    expect(other.line).toContain("not the commit to land");
    const changes = await landing((s, head) => proves(s, { direct: { review: ship(head, "changes"), rebases: [] } }));
    expect(changes.code).toBe(8);
  }, T);

  test("a verdict covers the head a recorded rebase made of the one it read, and not one that only says it is a rebase", async () => {
    for (const forged of [false, true]) {
      const s = setup();
      try {
        const read = s.branch("feature.txt", "new\n");
        s.advanceMain("other.txt", "theirs\n");
        s.git(s.work, "fetch", "-q", "origin");
        s.git(s.work, "checkout", "-q", "-B", "rebased", read);
        s.git(s.work, "rebase", "-q", "origin/main");
        if (forged) { s.write(s.work, "feature.txt", "nobody read this\n"); s.git(s.work, "commit", "-q", "-a", "--amend", "--no-edit"); }
        const head = s.git(s.work, "rev-parse", "HEAD");
        s.git(s.work, "checkout", "-q", "main");
        proves(s, { direct: { review: ship(read), rebases: [{ from: read, to: head }] } });
        const r = await s.land(head, { stamped: true });
        expect(r.code).toBe(forged ? 8 : 0);
        if (forged) expect(r.line).toContain("is not a rebase of it onto main");
      } finally { s.done(); }
    }
  }, T);

  test("the server's own reading of why stands", async () => {
    const r = await landing((s, head) => proves(s, { unreviewed: "chg-7 is dropped", direct: { review: ship(head), rebases: [] } }));
    expect([r.code, r.line.includes("chg-7 is dropped")]).toEqual([8, true]);
  }, T);

  test("with the server's switch off it says what it would refuse, and lands", async () => {
    const r = await landing((s) => proves(s, { enforce: false, direct: { review: null, rebases: [] } }));
    expect([r.code, r.landed]).toEqual([0, true]);
    expect(r.logged).toContain("would refuse to land");
  }, T);

  test("a flow with no reviewer before Land, an older server, and a run whose verdict is on its task land with no verdict on the run", async () => {
    const noReviewer = await landing((s) => proves(s, { review_required: false, direct: { review: null, rebases: [] } }));
    expect(noReviewer.code).toBe(0);
    const older = await landing((s) => { s.answers["/cli/workflow-runs/merge-proof"] = () => ({ review: null, rebases: [] }); });
    expect(older.code).toBe(0);
    const onTask = await landing((s) => proves(s, { direct: { review: null, rebases: [] } }), false);
    expect([onTask.code, onTask.landed]).toEqual([0, true]);
  }, T);

  test("a dropped change lands nothing, with the switch off, no reviewer in its flow, or its verdict on its task", async () => {
    for (const [proof, stamped] of [[{ enforce: false }, true], [{ review_required: false }, true], [{ enforce: false }, false]] as const) {
      const r = await landing((s, head) => proves(s, { ...proof, closed: "chg-7 was dropped", direct: { review: ship(head), rebases: [] } }), stamped);
      expect([r.code, r.landed, r.line]).toEqual([2, false, "chg-7 was dropped, so nothing of it lands"]);
    }
  }, T);

  test("a run that asked a person lands only on a Ship that covers the commit (exit 2)", async () => {
    const answered = (refused: string | null, shown: object | null = null) => landing((s, head) => proves(s, { direct: { review: ship(head), rebases: [] }, ship: { refused, shown } }));
    const no = await answered("a person answered Revise on sd-3");
    expect([no.code, no.landed, no.line]).toEqual([2, false, "a person answered Revise on sd-3, so nothing of it lands"]);
    expect((await answered(null)).code).toBe(0);
    // The server read a recorded rebase from the commit the card showed, and git does not find one.
    const forged = await landing((s, head) => proves(s, { direct: { review: ship(head), rebases: [] }, ship: { refused: null, shown: { head_sha: s.main(), rebases: [{ from: s.main(), to: head }] } } }));
    expect([forged.code, forged.landed]).toEqual([2, false]);
    expect(forged.line).toContain("the Ship covers");
  }, T);

  test("a rebase the last question's yes rests on is checked in git too, and one git does not find takes the mark back", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      proves(s, { direct: { review: ship(head), rebases: [] } });
      const read = s.main(), before = s.originMain();
      s.answers["/cli/workflow-runs/ask-landing"] = (b) => ({ refused: null, shown: b.going ? { head_sha: read, rebases: [{ from: read, to: head }] } : null });
      const r = await s.land(head, { stamped: true });
      expect([r.code, s.originMain()]).toEqual([2, before]);
      expect(r.line).toContain(`the Ship covers ${read.slice(0, 10)}, and git does not confirm`);
      expect(s.posts.filter((p) => p.path === "/cli/workflow-runs/ask-landing").map((p) => p.body.going)).toEqual([true, false]);
    } finally { s.done(); }
  }, T);

  test("the last question before the push: a no lands nothing, and a push that does not go through takes the mark back", async () => {
    const no = await landing((s, head) => { proves(s, { direct: { review: ship(head), rebases: [] } }); s.answers["/cli/workflow-runs/ask-landing"] = () => ({ refused: "chg-7 was dropped" }); });
    expect([no.code, no.landed, no.line]).toEqual([2, false, "chg-7 was dropped, so nothing of it lands"]);
    const older = await landing((s, head) => { proves(s, { direct: { review: ship(head), rebases: [] } }); s.answers["/cli/workflow-runs/ask-landing"] = () => { throw new Error("this codecast server has no /cli/workflow-runs/ask-landing route"); }; });
    expect(older.code).toBe(0);
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      proves(s, { direct: { review: ship(head), rebases: [] } });
      let pushes = 0;
      const r = await s.land(head, { stamped: true, exec: (cmd, args, cwd, env) => {
        if (cmd === "git" && args.includes("push") && args.some((a) => a.endsWith(":refs/heads/main") || a.endsWith(":main")) && ++pushes === 1) return { status: 1, stdout: "", stderr: "! [rejected] main (fetch first)" };
        return s.exec(cmd, args, cwd, env);
      } });
      expect(r.code).toBe(0);
      expect(s.posts.filter((p) => p.path === "/cli/workflow-runs/ask-landing").map((p) => p.body.going)).toEqual([true, false, true]);
    } finally { s.done(); }
  }, T);

  test("a proof that cannot be read lands nothing, and is no verdict on the review", async () => {
    const r = await landing((s) => { s.answers["/cli/workflow-runs/merge-proof"] = () => { throw new Error("no answer"); }; });
    expect([r.code, r.landed]).toEqual([2, false]);
    expect(r.line).toContain("could not read what the review covers: no answer");
  }, T);
});
