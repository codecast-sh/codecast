// `cast flow run change --task ct-N --branch <b>` from inside a session (ct-85594):
// the session that started the run is its subject, so a failed stage reaches it
// instead of failing with "This run's change came from no session". From a plain
// shell, the session that owns the task is.
import { describe, expect, test } from "bun:test";
import { landedOutput } from "./flowCommand";
import { callingSubject, changeTitleOf } from "./flowRunSubject";
import { changeReturnWords } from "./workflow/flowChangeFile";

const FULL = "jx756fbmcg1nk6fckmvf4xvhsh8hj4bw";

describe("callingSubject", () => {
  test("the calling session, named by its agent session id, resolves to its conversation", async () => {
    const asked: any[] = [];
    const subject = await callingSubject({
      cliPost: async (route, body) => { asked.push({ route, body }); return { sessions: [{ id: FULL }] }; },
    }, "0b6f1c2e-agent-session");
    expect(subject).toEqual({ session: "jx756fb", conversation: FULL });
    expect(asked[0]).toMatchObject({ route: "/cli/inbox", body: { session_ids: ["0b6f1c2e-agent-session"] } });
  });

  test("a plain shell has none", async () => {
    expect(await callingSubject({ cliPost: async () => { throw new Error("not asked"); } }, undefined)).toBeUndefined();
  });

  test("a plain shell running a task's change takes the session the task's change came from (a run started over ssh)", async () => {
    const asked: any[] = [];
    const subject = await callingSubject({
      cliPost: async (route, body) => { asked.push({ route, body }); return { short_id: "ct-9", change_session: { short_id: "jx756fb", conversation_id: FULL } }; },
    }, undefined, "ct-9");
    expect(subject).toEqual({ session: "jx756fb", conversation: FULL });
    expect(asked).toEqual([{ route: "/cli/work/get", body: { short_id: "ct-9" } }]);
  });

  test("a task no session worked leaves a plain shell with none", async () => {
    expect(await callingSubject({ cliPost: async () => ({ short_id: "ct-9", change_session: null }) }, undefined, "ct-9")).toBeUndefined();
  });

  test("a reviewer named only because nobody else is known is no session to report to", async () => {
    const change_session = { short_id: "jx756fb", conversation_id: FULL, reviewer: true };
    expect(await callingSubject({ cliPost: async () => ({ short_id: "ct-9", change_session }) }, undefined, "ct-9")).toBeUndefined();
  });

  test("a session the server cannot read has none", async () => {
    expect(await callingSubject({ cliPost: async () => ({ sessions: [] }) }, "x")).toBeUndefined();
  });

  test("a subagent's run, or --no-subject, has none: the session the task's change came from does not stand in", async () => {
    const madeBy = { short_id: "ct-9", change_session: { short_id: "jx756fb", conversation_id: FULL } };
    expect(await callingSubject({ cliPost: async () => madeBy }, false, "ct-9")).toBeUndefined();
  });
});

// A change run with --task landed as "feat(cli): recover lost work", its session's title, not its task's (Dec 13).
describe("changeTitleOf", () => {
  const post = (task: any, session: any) => async (route: string) => (route === "/cli/work/get" ? task : { sessions: [session] });
  test("a session's change on a task is named for the task, else for the session", async () => {
    const session = { id: FULL, title: "Recover lost work" };
    expect(await changeTitleOf("ct-9", FULL, { cliPost: post({ short_id: "ct-9", title: "Level the checkout at Land" }, session) })).toBe("Level the checkout at Land");
    expect(await changeTitleOf(undefined, FULL, { cliPost: post(null, session) })).toBe("Recover lost work");
    expect(await changeTitleOf("ct-9", FULL, { cliPost: async (route) => { if (route === "/cli/work/get") throw new Error("down"); return { sessions: [session] }; } })).toBe("Recover lost work");
  });
});

describe("changeReturnWords", () => {
  test("each kind of change says how the run takes the fix back", () => {
    expect(changeReturnWords({ source: "session" })).toBe("When you end your turn the run freezes this session's edits again");
    // The checkout it refreezes from, named: a session running in another checkout would not guess it (ct-115163).
    expect(changeReturnWords({ source: "session" }, "/src/repo/.codecast/worktrees/hosts")).toBe("When you end your turn the run freezes this session's edits in /src/repo/.codecast/worktrees/hosts again");
    expect(changeReturnWords({ source: "checkout" }, "/src/repo")).toBe("When you end your turn the run freezes the shared checkout's change in /src/repo again, your edits included");
    expect(changeReturnWords({ source: "branch", branch: "feat" })).toBe("Commit the fix to branch feat and push it (with --force-with-lease if you rebased it), since the run may be on another machine and read the branch from origin; when you end your turn the run reads that branch again");
    expect(changeReturnWords({ source: "pr", branch: "feat" })).toContain("Push the fix to the pull request's branch feat");
  });
});

describe("landedOutput", () => {
  test("a change upstream already holds is JSON under --json, a sentence otherwise", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(JSON.parse(landedOutput(true, "Session jx7aaaa's change", "origin/main", sha))).toEqual({ landed: sha, upstream: "origin/main" });
    expect(landedOutput(false, "Session jx7aaaa's change", "origin/main", sha)).toBe("Session jx7aaaa's change is already on origin/main at 0123456789: nothing to run.");
  });
});
