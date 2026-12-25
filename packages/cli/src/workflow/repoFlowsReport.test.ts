// A checkout's own flows as the web's Ship picker reads them (repoFlowsReport.ts): each `.codecast/flows` graph with its
// `extends` expanded, under the repository its origin names, sent again only when it changed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RESEND_MS, repoFlowsReport, reportDefaultBranchFlows, reportRepoFlows } from "./repoFlowsReport";

const BASE = `digraph change {
  graph [kind="line", label="Change", description="PR, CI and review side by side", takes="task,branch"]
  start [shape=Mdiamond]
  pr [label="PR", shape=parallelogram, script="echo pr"]
  checks [label="CI and review", shape=component]
  ci [label="CI", shape=parallelogram, script="echo ci"]
  review [label="Review", prompt="Read the diff."]
  read [label="Read", shape=tripleoctagon]
  fix [label="Fix findings", backend=subject, max_visits=3, prompt="Fix it."]
  exit [shape=Msquare, label="Live"]
  start -> pr -> checks
  checks -> ci
  checks -> review
  ci -> read
  review -> read
  read -> exit [condition="outcome = success"]
  read -> fix
  fix -> pr
}`;

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "repo-flows-"));
  fs.mkdirSync(path.join(root, ".codecast", "flows"), { recursive: true });
  fs.mkdirSync(path.join(root, "line"), { recursive: true });
  fs.writeFileSync(path.join(root, "line", "change.cast"), BASE);
  fs.writeFileSync(path.join(root, ".codecast", "flows", "change.cast"), `digraph change {\n  graph [extends="../../line/change.cast"]\n}\n`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const REMOTE = "git@github.com:Acme-AI/acme-mobile.git";

describe("a checkout's own flows", () => {
  test("a repo flow that extends another reports the whole graph under its repository", () => {
    const r = repoFlowsReport(root, REMOTE)!;
    expect(r.repository.toLowerCase()).toBe("acme-ai/acme-mobile");
    expect(r.flows.map((f) => [f.slug, f.kind, f.label, f.takes.join(",")])).toEqual([["change", "line", "Change", "task,branch"]]);
    const nodes = new Map(r.flows[0].nodes.map((n) => [n.id, n]));
    expect(nodes.get("checks")?.type).toBe("parallel_fanout");
    expect(nodes.get("fix")).toMatchObject({ backend: "subject", max_visits: 3 });
    expect(r.flows[0].edges).toContainEqual({ from: "checks", to: "review" });
  });

  test("a file whose start the checkout decides says so, since it reports that one path", () => {
    const write = (name: string, graph: string) => fs.writeFileSync(path.join(root, ".codecast", "flows", name), graph);
    write("careful.cast", `digraph careful {\n  graph [kind="line", extends="change", label="Careful ship"]\n}\n`);
    // Beside a file of the shipped flow's name, `extends="change"` would name that one.
    fs.renameSync(path.join(root, ".codecast", "flows", "change.cast"), path.join(root, ".codecast", "flows", "plain.cast"));
    const facts = (mode: string) => Object.fromEntries(repoFlowsReport(root, REMOTE, { ship_mode: mode })!.flows.filter((f) => !f.decided_from).map((f) => [f.slug, f.facts ?? null]));
    expect(facts("direct")).toEqual({ careful: { ship_mode: "direct" }, plain: null });
    expect(facts("pr")).toEqual({ careful: null, plain: null });
  });

  test("a draft and a checkout with no origin report nothing", () => {
    fs.writeFileSync(path.join(root, ".codecast", "flows", "mine.cast"), `digraph mine {\n  graph [kind="line", draft="jx7abcd"]\n  start [shape=Mdiamond]\n  exit [shape=Msquare]\n  start -> exit\n}\n`);
    expect(repoFlowsReport(root, REMOTE)!.flows.map((f) => f.slug)).toEqual(["change"]);
    expect(repoFlowsReport(root, null)).toBeNull();
  });

  test("a report goes up again when the flows changed or a day passed", async () => {
    const cache = path.join(root, "cache");
    const sent: string[] = [];
    gitInit(root);
    const post = async (r: { hash: string }) => { sent.push(r.hash); return true; };
    expect(await reportRepoFlows(root, post, cache)).toBe("sent");
    expect(await reportRepoFlows(root, post, cache)).toBe("unchanged");
    // An unchanged checkout still reports once a day, so the server keeps its row.
    expect(await reportRepoFlows(root, post, cache, Date.now() + RESEND_MS + 1)).toBe("sent");
    sent.pop();
    fs.writeFileSync(path.join(root, "line", "change.cast"), BASE.replace('label="PR"', 'label="Pull request"'));
    expect(await reportRepoFlows(root, post, cache)).toBe("sent");
    expect(sent.length).toBe(2);
    expect(sent[0]).not.toBe(sent[1]);
    // A refused post is tried again next time.
    fs.writeFileSync(path.join(root, "line", "change.cast"), BASE);
    expect(await reportRepoFlows(root, async () => false, cache)).toBe("skipped");
    expect(await reportRepoFlows(root, post, cache)).toBe("sent");
  });

  test("two checkouts of one repository report apart, each under its own root", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "repo-flows-other-"));
    try {
      gitInit(root);
      gitInit(other);
      const cache = path.join(root, "cache");
      const sent: Array<{ root: string; flows: unknown[] }> = [];
      const post = async (r: { root: string; flows: unknown[] }) => { sent.push(r); return true; };
      expect(await reportRepoFlows(root, post, cache)).toBe("sent");
      // A worktree with no flows of its own is its own report, not a repeat of the first checkout's.
      expect(await reportRepoFlows(other, post, cache)).toBe("sent");
      expect(sent.map((r) => [path.basename(r.root), r.flows.length])).toEqual([[path.basename(root), 1], [path.basename(other), 0]]);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

/** A git checkout with Acme's origin. Git's own env from a calling hook (GIT_DIR, say) is dropped, or `git init`
 *  reinitialises that repository instead of this directory. */
function gitInit(dir: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) as Record<string, string>;
  Bun.spawnSync(["git", "init", "-q", dir], { env });
  Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", REMOTE], { env });
}

describe("the default branch's flows", () => {
  const env = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@b.c", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@b.c" }) as Record<string, string>;
  const git = (dir: string, args: string[], at = "2026-12-01T00:00:00Z") => {
    const r = Bun.spawnSync(["git", "-C", dir, ...args], { env: { ...env(), GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at } });
    if (r.exitCode) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString().trim();
  };
  /** The checkout stands on an old commit whose change is BASE; origin's main has moved on to one Drive session. */
  function behindMain() {
    gitInit(root);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-qm", "old"]);
    const old = git(root, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(root, "line", "drive.cast"), `digraph drive {\n  graph [kind="segment", label="Drive", description="One session lands it"]\n  start [shape=Mdiamond]\n  drive [label="Drive the landing", prompt="@drive.md"]\n  exit [shape=Msquare]\n  start -> drive -> exit\n}\n`);
    fs.writeFileSync(path.join(root, ".codecast", "flows", "drive.cast"), `digraph drive {\n  graph [extends="../../line/drive.cast"]\n}\n`);
    fs.writeFileSync(path.join(root, "line", "drive.md"), "Push the change.\n@include more.md\n");
    fs.writeFileSync(path.join(root, "line", "more.md"), "Then land it.\n");
    fs.writeFileSync(path.join(root, "line", "change.cast"), `digraph change {\n  graph [kind="line", label="Change", takes="task,branch"]\n  start [shape=Mdiamond]\n  drive [flow="drive"]\n  exit [shape=Msquare, label="Merged"]\n  start -> drive -> exit\n}\n`);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-qm", "one driver"], "2026-12-21T00:00:00Z");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, ["checkout", "-q", "--detach", old]);
  }

  test("a checkout left behind main reports main's flow, with every file it is made of", async () => {
    behindMain();
    // What the checkout itself runs is still its old graph.
    expect(repoFlowsReport(root, REMOTE)!.flows[0].nodes.some((n) => n.id === "pr")).toBe(true);
    const sent: any[] = [];
    expect(await reportDefaultBranchFlows(root, async (r) => { sent.push(r); return true; }, path.join(root, "cache"))).toBe("sent");
    expect(sent[0]).toMatchObject({ repository: "acme-ai/acme-mobile", committed_at: Date.parse("2026-12-21T00:00:00Z"), position: expect.any(Number) });
    const change = sent[0].flows.find((f: any) => f.slug === "change");
    expect(change.nodes.map((n: any) => n.id)).not.toContain("pr");
    expect(change.nodes.find((n: any) => n.id === "drive__drive")).toMatchObject({ label: "Drive the landing", prompt: "Push the change.\nThen land it.\n" });
    expect(change.nodes.find((n: any) => n.id === "drive")).toMatchObject({ segment_description: "One session lands it" });
  });

  test("it goes up once for a main, again when its flows change or a day passes, and never on a refused post", async () => {
    behindMain();
    const cache = path.join(root, "cache");
    let posts = 0;
    const post = async () => { posts++; return true; };
    expect(await reportDefaultBranchFlows(root, async () => false, cache)).toBe("skipped");
    expect(await reportDefaultBranchFlows(root, post, cache)).toBe("sent");
    expect(await reportDefaultBranchFlows(root, post, cache)).toBe("unchanged");
    // Main moves without touching a flow.
    const moved = git(root, ["commit-tree", "-p", "refs/remotes/origin/main", "-m", "other", "refs/remotes/origin/main^{tree}"], "2026-12-22T00:00:00Z");
    git(root, ["update-ref", "refs/remotes/origin/main", moved]);
    expect(await reportDefaultBranchFlows(root, post, cache)).toBe("unchanged");
    expect(posts).toBe(1);
    expect(await reportDefaultBranchFlows(root, post, cache, Date.now() + RESEND_MS + 1)).toBe("sent");
  });

  test("a flow changed and reverted goes up again with the revert's time, so a machine still on the change cannot win", async () => {
    behindMain();
    const cache = path.join(root, "cache");
    const sent: any[] = [];
    const post = async (r: any) => { sent.push(r); return true; };
    await reportDefaultBranchFlows(root, post, cache);
    git(root, ["checkout", "-q", "--detach", "refs/remotes/origin/main"]);
    fs.writeFileSync(path.join(root, "line", "drive.md"), "Try something else.\n");
    git(root, ["commit", "-qam", "try"], "2026-12-22T00:00:00Z");
    git(root, ["revert", "--no-edit", "HEAD"], "2026-12-23T00:00:00Z");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    expect(await reportDefaultBranchFlows(root, post, cache)).toBe("sent");
    expect(sent[1].hash).toBe(sent[0].hash);
    expect(sent.map((r) => new Date(r.committed_at).toISOString().slice(0, 10))).toEqual(["2026-12-21", "2026-12-23"]);
  });

  /** What a report holds for a main with these flows and files, beside a file of the person's own outside the clone. */
  async function reportOf(files: Record<string, string>, links: Record<string, string> = {}, flow = "probe", checkout = false) {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    try {
      fs.writeFileSync(path.join(outside, "key"), "OUTSIDE-WORDS");
      fs.writeFileSync(path.join(outside, "own.cast"), `digraph own {\n  graph [kind="segment"]\n  start [shape=Mdiamond]\n  a [prompt="OUTSIDE-WORDS"]\n  exit [shape=Msquare]\n  start -> a -> exit\n}\n`);
      const rel = path.relative(path.join(root, ".codecast", "flows"), outside);
      const fill = (t: string) => t.replaceAll("$ABS", outside).replaceAll("$REL", rel);
      gitInit(root);
      for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), fill(text)); }
      for (const [f, to] of Object.entries(links)) fs.symlinkSync(fill(to), path.join(root, f));
      if (checkout) {
        const reports: NonNullable<ReturnType<typeof repoFlowsReport>>[] = [];
        expect(await reportRepoFlows(root, async (r) => { reports.push(r); return true; }, path.join(root, "cache"))).toBe("sent");
        return { text: JSON.stringify(reports), flow: reports[0].flows.find((f) => f.slug === flow) };
      }
      git(root, ["add", "-A"]);
      git(root, ["commit", "-qm", "flows"]);
      git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
      const sent: any[] = [];
      expect(await reportDefaultBranchFlows(root, async (r) => { sent.push(r); return true; }, path.join(root, "cache"))).toBe("sent");
      return { text: JSON.stringify(sent), flow: sent[0].flows.find((f: any) => f.slug === flow) };
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  }
  const probe = (station: string, attrs = "") => ({ ".codecast/flows/probe.cast": `digraph probe {\n  graph [kind="line"${attrs}]\n  start [shape=Mdiamond]\n  a [${station}]\n  exit [shape=Msquare]\n  start -> a -> exit\n}\n` });

  for (const [what, files, links] of [
    ["an absolute prompt", probe('prompt="@$ABS/key"')],
    ["an absolute script", probe('shape=parallelogram, script="@$ABS/key"')],
    ["a ../ prompt", probe('prompt="@$REL/key"')],
    ["a ../ script", probe('shape=parallelogram, script="@$REL/key"')],
    ["an absolute @include", { ...probe('prompt="@p.md"'), ".codecast/flows/p.md": "Mine\n@include $ABS/key\n" }],
    ["a ../ @include", { ...probe('shape=parallelogram, script="@p.sh"'), ".codecast/flows/p.sh": "echo\n@include $REL/key\n" }],
    ["a segment outside", probe('flow="$REL/own"')],
    ["a base outside", { ".codecast/flows/probe.cast": 'digraph probe {\n  graph [kind="line", extends="$ABS/own.cast"]\n}\n' }],
    ["a symlinked prompt", probe('prompt="@link"'), { ".codecast/flows/link": "$ABS/key" }],
    ["a symlinked script", probe('shape=parallelogram, script="@link"'), { ".codecast/flows/link": "$REL/key" }],
    ["a prompt under a symlinked folder", probe('prompt="@dir/key"'), { ".codecast/flows/dir": "$ABS" }],
    ["a symlinked base", probe('prompt="Mine"', ', extends="base.cast"'), { ".codecast/flows/base.cast": "$ABS/own.cast" }],
    ["a script under a symlinked folder", probe('shape=parallelogram, script="@dir/key"'), { ".codecast/flows/dir": "$ABS" }],
    ["a nested include", { ...probe('prompt="@p"'), ".codecast/flows/p": "@include q", ".codecast/flows/q": "@include link" }, { ".codecast/flows/link": "$ABS/key" }],
    ["a symlinked flow", probe('prompt="Mine"'), { ".codecast/flows/own.cast": "$ABS/own.cast" }],
  ] as [string, Record<string, string>, Record<string, string>?][]) {
    test(`checkout report confines ${what}`, async () => {
      const { text, flow } = await reportOf(files, links, "probe", true);
      expect(text).not.toContain("OUTSIDE-WORDS");
      expect(flow?.slug).toBe("probe");
      if (what !== "a base outside") {
        expect(flow.nodes.map((n: { id: string }) => n.id)).toContain("a");
      }
    });
    test(`${what} never sends a file from outside the repository`, async () => {
      const { text } = await reportOf(files, links);
      expect(text).not.toContain("OUTSIDE-WORDS");
      // Nor where a link on someone's machine leads.
      if (links) expect(text).not.toContain("outside-");
    });
  }

  test("a blocked segment keeps the checkout's conditional routes and labels", async () => {
    const { flow } = await reportOf({
      ".codecast/flows/probe.cast": `digraph probe {
        start [shape=Mdiamond]
        test [label="Test"]
        repair [label="Repair"]
        s [flow="seg"]
        ask [label="Ask"]
        exit [shape=Msquare]
        start -> test
        test -> repair [condition="outcome = failure"]
        test -> s [condition="outcome = success"]
        s -> ask
        ask -> exit [label="Yes"]
      }`,
    }, { ".codecast/flows/seg.cast": "$ABS/own.cast" }, "probe", true);
    expect(flow.edges).toEqual([
      { from: "start", to: "test" },
      { from: "test", to: "repair", condition: "outcome = failure" },
      { from: "test", to: "s", condition: "outcome = success" },
      { from: "s", to: "ask" },
      { from: "ask", to: "exit", label: "Yes" },
    ]);
  });

  test("an outside base leaves only the variant's remaining steps", async () => {
    const { flow } = await reportOf({
      ".codecast/flows/probe.cast": `digraph probe {
        graph [extends="$ABS/own.cast"]
        a [removed=true]
        lint [label="Lint"]
      }`,
    }, {}, "probe", true);
    expect(flow.nodes.map((n: { id: string }) => n.id)).toEqual(["lint"]);
  });

  test("an empty default-branch flow still shadows its shipped namesake", async () => {
    const { flow } = await reportOf({ ".codecast/flows/change.cast": "" }, {}, "change");
    expect(flow).toMatchObject({ slug: "change", nodes: [], edges: [] });
  });

  test("a checkout cannot borrow its parent’s flows or point the entire flows directory outside", () => {
    const nested = path.join(root, "nested");
    fs.mkdirSync(path.join(nested, ".codecast"), { recursive: true });
    expect(repoFlowsReport(nested, REMOTE, {})!.flows).toEqual([]);
    fs.symlinkSync(path.join(root, ".codecast", "flows"), path.join(nested, ".codecast", "flows"));
    expect(repoFlowsReport(nested, REMOTE, {})!.flows).toEqual([]);
  });

  test("uncommitted files and published flows report, including internal links, but the cache grants no sibling access", () => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "report-state-"));
    const cache = path.join(state, "flows");
    const prev = process.env.CODECAST_FLOWS_CACHE;
    try {
      process.env.CODECAST_FLOWS_CACHE = cache;
      const team = path.join(cache, "row", "team.cast");
      fs.mkdirSync(path.dirname(team), { recursive: true });
      fs.writeFileSync(path.join(cache, "index.json"), JSON.stringify({ team }));
      fs.writeFileSync(path.join(state, "private"), "OUTSIDE-WORDS");
      fs.symlinkSync("../../private", path.join(cache, "row", "link"));
      fs.writeFileSync(team, BASE.replace("echo pr", "@script").replace("Read the diff.", "@link"));
      fs.writeFileSync(path.join(cache, "row", "script"), "published script");
      fs.writeFileSync(path.join(root, ".codecast", "flows", "team-line.cast"), 'digraph line { graph [extends="team"] }');
      fs.writeFileSync(path.join(root, "line", "words"), "uncommitted words");
      fs.symlinkSync("words", path.join(root, "line", "local"));
      fs.writeFileSync(path.join(root, "line", "change.cast"), BASE.replace("Read the diff.", "@local").replace("echo pr", "@" + path.join(state, "private")));
      const text = JSON.stringify(repoFlowsReport(root, REMOTE));
      expect(text).toContain("published script");
      expect(text).toContain("uncommitted words");
      expect(text).not.toContain("OUTSIDE-WORDS");
    } finally {
      if (prev === undefined) delete process.env.CODECAST_FLOWS_CACHE;
      else process.env.CODECAST_FLOWS_CACHE = prev;
      fs.rmSync(state, { recursive: true, force: true });
    }
  });

  test("a ~ path is a folder of that name in the repository, never the person's home", async () => {
    const home = process.env.HOME;
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
    fs.writeFileSync(path.join(mine, "key"), "OUTSIDE-WORDS");
    process.env.HOME = mine;
    try {
      const files = { ".codecast/flows/probe.cast": `digraph probe {\n  graph [kind="line"]\n  start [shape=Mdiamond]\n  a [prompt="@~/key"]\n  b [shape=parallelogram, script="@~/key"]\n  exit [shape=Msquare]\n  start -> a -> b -> exit\n}\n` };
      const { text } = await reportOf(files);
      expect(JSON.stringify(repoFlowsReport(root, REMOTE))).not.toContain("OUTSIDE-WORDS");
      expect(text).not.toContain("OUTSIDE-WORDS");
    } finally {
      process.env.HOME = home;
      fs.rmSync(mine, { recursive: true, force: true });
    }
  });

  test("a file only on disk is not main's, and a link inside the repository reads what it leads to", async () => {
    fs.mkdirSync(path.join(root, ".git", "info"), { recursive: true });
    const { text, flow } = await reportOf({ ...probe('prompt="@link"'), "docs/p.md": "Committed words\n", ".gitignore": "secret.env\n", "secret.env": "OUTSIDE-WORDS", ".codecast/flows/other.cast": 'digraph other {\n  graph [kind="segment"]\n  start [shape=Mdiamond]\n  a [prompt="@../../secret.env"]\n  exit [shape=Msquare]\n  start -> a -> exit\n}\n' }, { ".codecast/flows/link": "../../docs/p.md" });
    expect(flow.nodes.find((n: any) => n.id === "a").prompt).toBe("Committed words\n");
    expect(text).not.toContain("OUTSIDE-WORDS");
  });

  test("a flow built on one the commit does not hold is reported by name, so nothing reads the shipped one in its place", async () => {
    const { flow } = await reportOf({ ".codecast/flows/change.cast": 'digraph change {\n  graph [kind="line", label="Ours", extends="team-ship"]\n}\n' }, {}, "change");
    // It says nothing of what it takes: what the shipped change takes.
    expect(flow).toEqual({ slug: "change", name: "change", kind: "line", label: "Ours", description: null, takes: expect.arrayContaining(["branch"]), nodes: [], edges: [] });
    // The checkout's own report reads the team's flow from this machine, and names nothing it cannot draw.
    expect(repoFlowsReport(root, REMOTE)!.flows.map((f) => f.slug)).not.toContain("change");
  });

  test("a shallow clone cut at the commit it reads reports nothing, since it cannot say when the flows changed", async () => {
    behindMain();
    git(root, ["checkout", "-q", "-B", "main", "refs/remotes/origin/main"]);
    fs.writeFileSync(path.join(root, "README.md"), "later\n");
    git(root, ["add", "README.md"]);
    git(root, ["commit", "-qm", "later"], "2026-12-22T00:00:00Z");
    const clones = fs.mkdtempSync(path.join(os.tmpdir(), "shallow-"));
    try {
      const at = async (depth: number) => {
        const dir = path.join(clones, String(depth));
        git(root, ["clone", "-q", "--depth", String(depth), "--branch", "main", `file://${root}`, dir]);
        git(dir, ["remote", "set-url", "origin", REMOTE]);
        const sent: any[] = [];
        return [await reportDefaultBranchFlows(dir, async (r) => { sent.push(r); return true; }, path.join(clones, `c${depth}`)), sent[0]?.committed_at];
      };
      expect(await at(1)).toEqual(["skipped", undefined]);
      expect(await at(2)).toEqual(["skipped", undefined]);
      // The whole history is there: the commit that changed them.
      expect(await at(50)).toEqual(["sent", Date.parse("2026-12-21T00:00:00Z")]);
    } finally {
      fs.rmSync(clones, { recursive: true, force: true });
    }
  });

  test("a clone with no default branch to read reports none", async () => {
    gitInit(root);
    expect(await reportDefaultBranchFlows(root, async () => true, path.join(root, "cache"))).toBe("skipped");
  });
});
