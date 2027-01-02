import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { T, setup } from "./mergeStation.testkit";
import { defaultExec, type Exec } from "../lineMerge";
import { landExit } from "./mergeStation";

// `cast ship land`: the Merge station with no pull request, a direct repository's ship command. It lands the commit
// the run checked as a fast forward of main, rebased onto whatever main gained meanwhile, under the same lease,
// interaction judgement and before-merge steps as a pull request's merge.

describe("cast ship land", () => {
  test("the checked commit lands as a fast forward of main, with no pull request, CI file or review file", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(s.originMain()).toBe(r.line);
      expect(s.gh().calls).toEqual([]);
      expect(JSON.parse(readFileSync(join(s.runDir, "merge.json"), "utf-8"))).toEqual({ sha: r.line, pr: null, url: `https://github.com/o/r/commit/${r.line}` });
      expect(s.posts.map((p) => p.path)).not.toContain("/cli/line/merge/check");
      expect(s.posts.find((p) => p.path === "/cli/line/merge/record")!.body).toMatchObject({ sha: r.line, into: "main" });
    } finally { s.done(); }
  }, T);

  test("a person's push.followTags sends none of their tags with a landing", async () => {
    const s = setup();
    try {
      s.git(s.work, "config", "push.followTags", "true");
      const head = s.branch("feature.txt", "new\n");
      s.git(s.work, "tag", "-a", "mine", "-m", "mine", `${head}^`);
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.work, "ls-remote", "--tags", "origin")).toBe("");
    } finally { s.done(); }
  }, T);

  test("the landing is recorded as observed: the server holds no clearance for a run with no pull request", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      // The server's answer to a merge record no role, stamp or person's Ship authorizes (orgLineMerge personAuthorized).
      s.answers["/cli/line/merge/record"] = (body) => {
        if (body.observed !== true) throw new Error("No role started this run, its graph did not clear it to land, and no person answered Ship on a card, so nothing authorizes the merge");
        return { observed: true };
      };
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(s.marked(r.line, head)).toBe(true);
      expect(s.posts.find((p) => p.path === "/cli/line/merge/record")!.body).toMatchObject({ sha: r.line, into: "main", observed: true });
      expect(s.logged.filter((l) => l.includes("could not be recorded"))).toEqual([]);
    } finally { s.done(); }
  }, T);

  test("main gained an unrelated commit since the check: the change goes onto it and lands, history flat", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      const theirs = s.advanceMain("other.txt", "theirs\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(r.line).not.toBe(head);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.work, "fetch", "-q", "origin")).toBe("");
      expect(s.git(s.work, "rev-parse", `${r.line}^`)).toBe(theirs);
      expect(s.git(s.work, "show", `${r.line}:feature.txt`)).toBe("new");
    } finally { s.done(); }
  }, T);

  // chg-64 and chg-65, 2026-12-31: a loaded machine's fetch hit its 2 minute limit, and both read "Not merged".
  for (const where of ["under the lease", "before it asks for the lease"] as const) {
    test(`main cannot be fetched ${where}: the run asks again in its place, three visits at most, and lands once it can`, async () => {
      const s = setup();
      try {
        const head = s.branch("feature.txt", "new\n");
        const usual = s.answers["/cli/repo-lease"];
        s.answers["/cli/repo-lease"] = (body) => (body.op === "park" ? { parked: true, until: Date.now() + 600_000 } : usual?.(body) ?? { granted: true });
        const visit = async () => {
          const from = s.posts.length;
          const lease = () => s.posts.slice(from).filter((p) => p.path === "/cli/repo-lease").map((p) => p.body);
          const slow: Exec = (cmd, args, cwd, env) => cmd === "git" && args[0] === "fetch" && args[2] === "main" && (where !== "under the lease" || lease().some((b) => b.op === "take"))
            ? { status: 1, stdout: "", stderr: "git fetch was stopped at its 120s limit" } : defaultExec(cmd, args, cwd, env);
          return { r: await s.land(head, { exec: slow }), lease: lease() };
        };
        const tokens = new Set<unknown>();
        for (let i = 1; i <= 3; i++) {
          const { r, lease } = await visit();
          expect(r.code).toBe(4);
          expect(r.line).toContain("nothing landed, and the run asks again in the same place");
          if (where === "under the lease") { expect(lease.at(-1)).toMatchObject({ op: "park" }); tokens.add(lease.at(-1)!.token); } else expect(lease).toEqual([]);
        }
        expect(tokens.size).toBe(where === "under the lease" ? 1 : 0);
        const last = await visit();
        expect(last.r.code).toBe(2);
        expect(last.r.line).toContain("git fetch origin main failed 4 times");
        if (where === "under the lease") expect(last.lease.at(-1)).toMatchObject({ op: "release" });
        expect((await s.land(head)).code).toBe(0);
      } finally { s.done(); }
    }, T);
  }

  test("main changed the same lines and a model judges the changes interact: check again (exit 3), nothing pushed", async () => {
    const s = setup();
    try {
      const head = s.branch("shared.txt", s.numbered(40, [5, "ours"]));
      const before = s.advanceMain("shared.txt", s.numbered(40, [30, "theirs"]));
      s.answers["/cli/model/call"] = () => ({ ok: true, json: { interact: true, why: "both rename the same helper" } });
      const r = await s.land(head);
      expect(r.code).toBe(3);
      expect(r.line).toContain("both rename the same helper");
      expect(r.line).toContain("checked again");
      expect(s.originMain()).toBe(before);
      expect(s.originBranch()).toBe(head);
    } finally { s.done(); }
  }, T);

  const noTree = async () => { throw new Error("a tree was made"); };

  test("a change that conflicts with main is told before it takes a place in line or makes a tree", async () => {
    const s = setup();
    try {
      const head = s.branch("a.txt", "mine\n");
      s.advanceMain("a.txt", "theirs\n", "main rewrites a");
      const main = s.originMain();
      const r = await s.land(head, { scratch: noTree });
      expect(r.code).toBe(1);
      expect(r.line).toMatch(/^change conflicts with main in a\.txt; main's commits that touched them: [0-9a-f]+ main rewrites a$/);
      expect(s.posts.filter((p) => p.path === "/cli/repo-lease")).toEqual([]);
      expect(s.originMain()).toBe(main);
    } finally { s.done(); }
  }, T);

  test("one that came to conflict while it waited keeps its place for the rebased change, without making a tree", async () => {
    const s = setup();
    try {
      const head = s.branch("a.txt", "mine\n");
      const ops: string[] = [], tokens: string[] = [];
      s.answers["/cli/repo-lease"] = (body) => {
        ops.push(String(body.op));
        tokens.push(String(body.token));
        if (body.op === "release") return { released: true };
        if (body.op === "park") return { parked: true, until: Date.now() + 600_000 };
        if (ops.length === 1) s.advanceMain("a.txt", "theirs\n", "main rewrites a");
        return { held: true, expires_at: Date.now() + 600_000 };
      };
      const r = await s.land(head, { scratch: noTree });
      expect(r.code).toBe(1);
      expect(r.line).toStartWith("change conflicts with main in a.txt;");
      expect(ops.at(-1)).toBe("park");
      // The next visit asks as the same waiter.
      await s.land(head, { scratch: noTree });
      expect(new Set(tokens).size).toBe(1);
    } finally { s.done(); }
  }, T);

  test("a change whose first commit main took on its own lands: the whole conflicts, the rest replays clean", async () => {
    const s = setup();
    try {
      s.branch("a.txt", "half way\n", "half way");
      s.git(s.work, "checkout", "-q", "change");
      writeFileSync(join(s.work, "a.txt"), "all the way\n");
      s.git(s.work, "commit", "-qam", "all the way");
      const head = s.git(s.work, "rev-parse", "HEAD");
      s.git(s.work, "push", "-q", "origin", "change");
      s.git(s.work, "checkout", "-q", "main");
      const theirs = s.advanceMain("a.txt", "half way\n", "main goes half way too");
      s.answers["/cli/model/call"] = () => ({ ok: true, json: { interact: false, why: "the same first step" } });
      const r = await s.land(head);
      expect(r.code).toBe(0);
      s.git(s.work, "fetch", "-q", "origin");
      expect(s.git(s.work, "rev-parse", `${r.line}^`)).toBe(theirs);
      expect(s.git(s.work, "show", `${r.line}:a.txt`)).toBe("all the way");
    } finally { s.done(); }
  }, T);

  test("a change whose commits do not replay one by one but merges whole lands as one commit that keeps their messages", async () => {
    const s = setup();
    try {
      // The first commit rewrites a line main has rewritten since; the second goes over to main's words.
      s.branch("a.txt", "mine\n", "first try");
      s.git(s.work, "checkout", "-q", "change");
      writeFileSync(join(s.work, "a.txt"), "theirs\n");
      writeFileSync(join(s.work, "b.txt"), "new\n");
      s.git(s.work, "add", "-A");
      s.git(s.work, "commit", "-qm", "main's way, and b");
      const head = s.git(s.work, "rev-parse", "HEAD");
      s.git(s.work, "push", "-q", "origin", "change");
      s.git(s.work, "checkout", "-q", "main");
      const theirs = s.advanceMain("a.txt", "theirs\n", "main rewrites a");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      s.git(s.work, "fetch", "-q", "origin");
      expect(s.git(s.work, "rev-parse", `${r.line}^`)).toBe(theirs);
      expect(s.git(s.work, "show", `${r.line}:b.txt`)).toBe("new");
      const message = s.git(s.work, "log", "-1", "--format=%B", r.line);
      expect(message).toStartWith("main's way, and b\n\n* first try\n\n* main's way, and b");
    } finally { s.done(); }
  }, T);

  test("a before-merge step goes out from the rebased tree before main moves, and its target is recorded at the landed sha", async () => {
    const s = setup();
    try {
      s.profile(`git merge-base --is-ancestor origin/main HEAD && git rev-parse HEAD > ${join(s.root, "deployed")}`);
      const head = s.branch("api/route.ts", "export {}\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(readFileSync(join(s.root, "deployed"), "utf-8").trim()).toBe(r.line);
      const pass = s.posts.find((p) => p.path === "/cli/deploys/ship-pass")!.body;
      expect(pass).toMatchObject({ pushed: r.line, deploys: [{ name: "convex", ok: true, target: "backend" }] });
    } finally { s.done(); }
  }, T);

  test("main moves under a before-merge step on paths it does not deploy: the refused push goes onto main again and lands", async () => {
    const s = setup();
    try {
      // Another landing pushes while this one's deploy runs. git's refusal is seven lines with the advice hints on, and
      // the one naming it a non-fast-forward is the second.
      const other = join(s.root, "other-lander");
      const once = join(s.root, "moved");
      s.profile([
        `if [ ! -e ${once} ]; then touch ${once}`,
        `git clone -q ${s.origin} ${other} && cd ${other} && echo theirs > other.txt && git add other.txt`,
        `git -c user.email=t@t -c user.name=t -c advice.pushNonFFCurrent=true commit -qm other && git push -q origin HEAD:main; fi`,
      ].join("; "));
      const head = s.branch("api/route.ts", "export {}\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.work, "fetch", "-q", "origin")).toBe("");
      expect(s.git(s.work, "show", `${r.line}:other.txt`)).toBe("theirs");
      expect(s.git(s.work, "show", `${r.line}:api/route.ts`)).toBe("export {}");
    } finally { s.done(); }
  }, T);

  test("GitHub refuses the push because another landing locked main first: another round onto main, and it lands", async () => {
    const s = setup();
    try {
      const head = s.branch("feature.txt", "new\n");
      // ct-112206: two pushes reached GitHub together, and the losing one came back "[remote rejected]", not "[rejected]".
      let raced = false;
      const exec: typeof s.exec = (cmd, args, cwd, env) => {
        if (!raced && cmd === "git" && args[0] === "push" && args.at(-1)?.endsWith(":refs/heads/main")) {
          raced = true;
          const was = s.main();
          const now = s.advanceMain("other.txt", "theirs\n");
          return { status: 1, stdout: "", stderr: `To github.com:o/r.git\n ! [remote rejected]       ${head} -> main (cannot lock ref 'refs/heads/main': is at ${now} but expected ${was})\nerror: failed to push some refs to 'github.com:o/r.git'\n` };
        }
        return s.exec(cmd, args, cwd, env);
      };
      const r = await s.land(head, { exec });
      expect(raced).toBe(true);
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(s.git(s.work, "fetch", "-q", "origin")).toBe("");
      expect(s.git(s.work, "show", `${r.line}:other.txt`)).toBe("theirs");
      expect(s.git(s.work, "show", `${r.line}:feature.txt`)).toBe("new");
    } finally { s.done(); }
  }, T);

  test("a push cut off at its time limit after GitHub took it has landed: exit 0, and nothing is sent out again", async () => {
    // 92ed12a242, 2026-12-30: main held it, its landing said nothing merged, and the backend was deployed a second time.
    const s = setup();
    try {
      const sends = join(s.root, "sends");
      s.profile(`echo sent >> ${sends}`);
      const head = s.branch("api/route.ts", "export {}\n");
      const cut = (reaches: boolean): typeof s.exec => (cmd, args, cwd, env) => {
        if (cmd !== "git" || args[0] !== "push" || !args.at(-1)?.endsWith(":refs/heads/main")) return s.exec(cmd, args, cwd, env);
        if (reaches) s.exec(cmd, args, cwd, env);
        return { status: 1, stdout: "", stderr: "git push was stopped at its 120s limit" };
      };
      const lost = await s.land(head, { exec: cut(false) });
      expect(lost.code).toBe(2);
      expect(lost.line).toContain("nothing merged, so backend went out again");
      rmSync(sends);
      const r = await s.land(head, { exec: cut(true) });
      expect(r.code).toBe(0);
      expect(s.originMain()).toBe(r.line);
      expect(readFileSync(sends, "utf-8")).toBe("sent\n");
    } finally { s.done(); }
  }, T);

  test("a push cut off after GitHub took it has landed even when another push followed it onto main", async () => {
    const s = setup();
    try {
      const sends = join(s.root, "sends");
      s.profile(`echo sent >> ${sends}`);
      const r = await s.land(s.branch("api/route.ts", "export {}\n"), { exec: (cmd, args, cwd, env) => {
        const ran = s.exec(cmd, args, cwd, env);
        if (cmd !== "git" || args[0] !== "push" || !args.at(-1)?.endsWith(":refs/heads/main")) return ran;
        s.advanceMain("other.txt", "theirs\n");
        return { status: 1, stdout: "", stderr: "git push was stopped at its 120s limit" };
      } });
      expect(r.code).toBe(0);
      expect(s.git(s.origin, "rev-parse", "main^")).toBe(r.line);
      expect(readFileSync(sends, "utf-8")).toBe("sent\n");
    } finally { s.done(); }
  }, T);

  test("a failing before-merge step lands nothing (exit 2)", async () => {
    const s = setup();
    try {
      s.profile("echo 'typecheck failed' >&2; exit 4");
      const main = s.main();
      const head = s.branch("api/route.ts", "export {}\n");
      const r = await s.land(head);
      expect(r.code).toBe(2);
      expect(r.line).toContain("before-merge step convex failed");
      expect(s.originMain()).toBe(main);
    } finally { s.done(); }
  }, T);

  test("a commit main already holds is landed: exit 0 with its sha, nothing pushed again", async () => {
    const s = setup();
    try {
      const head = s.main();
      const r = await s.land(head);
      expect(r).toEqual({ code: 0, line: head });
      expect(s.posts.map((p) => p.path)).not.toContain("/cli/repo-lease");
    } finally { s.done(); }
  }, T);

  test("no commit to land refuses (exit 2)", async () => {
    const s = setup();
    try {
      expect((await s.land("")).code).toBe(2);
      expect((await s.land("abc")).line).toContain("not a full sha");
    } finally { s.done(); }
  }, T);

  // A wait in line keeps exit 4 so the flow asks again straight away with its kept place, before the server's minute
  // of grace runs out; sent round the rebase and check first, it rejoined at the back of the line (ct-112910).
  test("as a ship command, a conflict goes back round (exit 3); a wait in line, landed and refused stay as they are", () => {
    expect(landExit({ code: 1, line: "conflicts" })).toEqual({ code: 3, line: "conflicts" });
    expect(landExit({ code: 4, line: "still in line" })).toEqual({ code: 4, line: "still in line" });
    expect(landExit({ code: 0, line: "abc" })).toEqual({ code: 0, line: "abc" });
    expect(landExit({ code: 2, line: "refused" })).toEqual({ code: 2, line: "refused" });
  });
});

describe("cast ship land tells the role that guards the files it lands", () => {
  const notify = `[[ship.notify]]\nrole = "prompting"\npaths = ["prompts/**"]\n`;
  const answer = (s: ReturnType<typeof setup>) => {
    s.answers["/cli/teams/projects"] = () => ({ projects: [], mappings: [] });
    s.answers["/cli/workflows/workspace-facts"] = () => null;
    s.answers["/cli/org/roles"] = () => ({ roles: [{ _id: "role_prompting", handle: "prompting" }], people: [] });
    s.answers["/cli/role/wake"] = () => ({ short_id: "jx7role" });
  };

  test("a landing that changes a guarded path sends the role one message with the landed sha and the change's session", async () => {
    const s = setup();
    try {
      answer(s);
      s.onMain({ ".codecast/workspace.toml": notify });
      const head = s.branch("prompts/broker.njk", "v2\n");
      writeFileSync(join(s.runDir, "change.json"), JSON.stringify({ source: "session", session: "jx7land", base: s.main(), tip: head, branch: "change", worktree: s.work, paths: ["prompts/broker.njk"], shared: [], held: [] }));
      const r = await s.land(head);
      expect(r.code).toBe(0);
      const wakes = s.posts.filter((p) => p.path === "/cli/role/wake");
      expect(wakes).toHaveLength(1);
      expect(wakes[0].body.role_id).toBe("role_prompting");
      expect(wakes[0].body.message).toContain(r.line);
      expect(wakes[0].body.message).toContain("- prompts/broker.njk");
      expect(wakes[0].body.message).toContain("Edits by: jx7land");
    } finally { s.done(); }
  }, T);

  test("a landing that touches no guarded path sends nothing", async () => {
    const s = setup();
    try {
      answer(s);
      s.onMain({ ".codecast/workspace.toml": notify });
      const head = s.branch("feature.txt", "new\n");
      const r = await s.land(head);
      expect(r.code).toBe(0);
      expect(s.posts.filter((p) => p.path === "/cli/role/wake" || p.path === "/cli/org/roles")).toEqual([]);
    } finally { s.done(); }
  }, T);
});
