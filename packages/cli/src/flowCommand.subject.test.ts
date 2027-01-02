// `cast flow run change --task ct-N --branch <b>` from inside a session (ct-85594):
// the session that started the run is its subject, so a failed stage reaches it
// instead of failing with "This run's change came from no session". From a plain
// shell, the session that owns the task is.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { landedOutput } from "./flowCommand";
import { branchSessions, callingSubject, changeTaskDescription, changeTitleOf, writersOf } from "./flowRunSubject";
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

// A lead dropped a feature a person had asked for: its task said only which flow ran it, while the branch's first
// commit named the session the person had asked in (ct-118709).
describe("changeTaskDescription", () => {
  const flow = { label: "Ship", slug: "change" };
  test("names the sessions the change was written in, and says where the request is, claiming an order only when there is one", () => {
    expect(changeTaskDescription(flow, [])).toBe("A change run through the Ship flow (change).");
    expect(changeTaskDescription(flow, ["jx7aaaa"], true)).toBe("A change run through the Ship flow (change).\n\nWritten in jx7aaaa. What was asked for, and by whom, is in that session: read it before changing what this delivers.");
    expect(changeTaskDescription(flow, ["jx7aaaa", "jx7bbbb"], true)).toContain("Written in jx7aaaa, jx7bbbb. What was asked for, and by whom, is in those sessions, the first one first: read");
    expect(changeTaskDescription(flow, ["jx7aaaa", "jx7bbbb"])).toContain("is in those sessions: read");
    expect(changeTaskDescription(flow, Array.from({ length: 11 }, (_, i) => `jx7000${i}`))).toContain("jx70007 and 3 more.");
  });

  test("commits a change carries name their writers, the oldest commit's first, each once", () => {
    const commit = (session?: string) => ({ sha: "a", subject: "s", files: [], ...(session ? { session } : {}) });
    expect(writersOf([commit("jx7bbbb"), commit(), commit("jx7aaaa"), commit("jx7bbbb")])).toEqual(["jx7bbbb", "jx7aaaa"]);
  });
});

describe("branchSessions", () => {
  const OTHER = "jx7othrmcg1nk6fckmvf4xvhsh8hj4bw", FIX = "jx7fixbmcg1nk6fckmvf4xvhsh8hj4bw";
  /** An origin, the author's clone, and `top`, the checkout the flow runs in, cloned while main held one commit. */
  function repos() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "branch-sessions-"));
    const origin = path.join(root, "origin.git"), author = path.join(root, "author"), top = path.join(root, "top");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
    const commit = (cwd: string, subject: string, id?: string) => git(cwd, "commit", "-q", "--allow-empty", "-m", id ? `${subject}\n\nCodecast-Session: https://codecast.sh/conversation/${id}` : subject);
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "clone", "-q", origin, author);
    git(author, "checkout", "-q", "-B", "main");
    commit(author, "start");
    git(author, "push", "-q", "-u", "origin", "main");
    git(root, "clone", "-q", origin, top);
    return { root, author, top, git, commit };
  }
  const withRepos = async (body: (r: ReturnType<typeof repos>) => Promise<void>) => {
    const r = repos();
    try { await body(r); } finally { fs.rmSync(r.root, { recursive: true, force: true }); }
  };

  test("a branch only origin has is read there, the first writer first, each once", () => withRepos(async ({ author, top, git, commit }) => {
    git(author, "checkout", "-q", "-b", "feat");
    commit(author, "the feature", FULL);
    commit(author, "no trailer");
    commit(author, "a review fix", FIX);
    commit(author, "more of the feature", FULL);
    git(author, "push", "-q", "origin", "feat");
    expect(await branchSessions(top, "feat")).toEqual(["jx756fb", "jx7fixb"]);
  }));

  test("a branch rebased onto a main this checkout has not fetched names none of main's sessions", () => withRepos(async ({ author, top, git, commit }) => {
    commit(author, "someone else's work", OTHER);
    git(author, "push", "-q", "origin", "main");
    git(author, "checkout", "-q", "-b", "feat");
    commit(author, "the feature", FULL);
    git(author, "push", "-q", "origin", "feat");
    // What --pr does before the task is made: the branch arrives, origin/main here stays behind.
    git(top, "fetch", "-q", "--refmap=", "origin", "feat:feat");
    expect(await branchSessions(top, "feat")).toEqual(["jx756fb"]);
  }));

  test("a branch nobody has names no session", () => withRepos(async ({ top }) => {
    expect(await branchSessions(top, "nope")).toEqual([]);
  }));
});
