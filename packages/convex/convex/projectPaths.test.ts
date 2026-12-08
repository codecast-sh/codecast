import { describe, expect, test } from "bun:test";
import { conversationProjectRoot, foldCheckoutsByRepository, knownCheckoutRoots, normalizeProjectPath, pathWithinLocalRoots, pickInheritedGitMeta, projectContainingPath } from "./projectPaths";

describe("normalizeProjectPath", () => {
  // Regression: a session whose cwd fell back to $HOME (e.g. a remote/resume
  // path that couldn't resolve the real project) records git_root="/Users/m1".
  // That phantom must never become a "recent project" chip.
  test("drops bare home directories and shallower paths", () => {
    expect(normalizeProjectPath("/Users/m1")).toBeNull();
    expect(normalizeProjectPath("/Users/ashot")).toBeNull();
    expect(normalizeProjectPath("/home/ubuntu")).toBeNull();
    expect(normalizeProjectPath("/Users")).toBeNull();
    expect(normalizeProjectPath("/home")).toBeNull();
    expect(normalizeProjectPath("/root")).toBeNull();
    expect(normalizeProjectPath("/")).toBeNull();
  });

  test("keeps real project roots", () => {
    expect(normalizeProjectPath("/Users/ashot/src/codecast")).toBe("/Users/ashot/src/codecast");
    expect(normalizeProjectPath("/home/ubuntu/repos/api")).toBe("/home/ubuntu/repos/api");
    expect(normalizeProjectPath("/Users/ashot/Desktop/scratch")).toBe("/Users/ashot/Desktop/scratch");
  });

  test("never guesses a repo from the folder layout", () => {
    expect(normalizeProjectPath("/Users/a/code/work.noindex/GitHub/slack-bot")).toBe("/Users/a/code/work.noindex/GitHub/slack-bot");
    expect(normalizeProjectPath("/Users/ashot/src/codecast/packages/web/")).toBe("/Users/ashot/src/codecast/packages/web");
  });

  test("strips worktree suffixes", () => {
    expect(normalizeProjectPath("/Users/ashot/src/codecast/.conductor/feat-x")).toBe("/Users/ashot/src/codecast");
    expect(normalizeProjectPath("/Users/ashot/src/codecast/.codecast/worktrees/wt1")).toBe("/Users/ashot/src/codecast");
  });

  test("drops temp dirs (incl. macOS /private/var/folders)", () => {
    expect(normalizeProjectPath("/tmp/whatever")).toBeNull();
    expect(normalizeProjectPath("/private/tmp/x")).toBeNull();
    expect(normalizeProjectPath("/var/folders/sr/t5/T/cc-inject-clear-1")).toBeNull();
    expect(normalizeProjectPath("/private/var/folders/sr/t5/T/cc-inject-clear-1")).toBeNull();
  });
});

describe("conversationProjectRoot", () => {
  // Regression: repos moved to ~/code/work.noindex/GitHub/<repo>, and trimming
  // to one level below "code" turned every one of them into a single chip for
  // ~/code/work.noindex, which is not a checkout.
  test("a git_root is the checkout, however deep below a code parent", () => {
    const root = "/Users/a/code/work.noindex/GitHub/littlebird";
    expect(conversationProjectRoot({ git_root: root })).toBe(root);
    expect(conversationProjectRoot({ git_root: root, project_path: `${root}/apps/web` })).toBe(root);
    expect(conversationProjectRoot({ git_root: `${root}/` })).toBe(root);
  });

  test("a bare cwd joins the deepest known checkout containing it, else stands as it is", () => {
    const known = ["/Users/a/src/app", "/Users/a/src/app/vendor/lib", "/Users/a/code/work/GitHub/bot"];
    expect(conversationProjectRoot({ project_path: "/Users/a/src/app/packages/web" }, known)).toBe("/Users/a/src/app");
    expect(conversationProjectRoot({ project_path: "/Users/a/src/app/vendor/lib/x" }, known)).toBe("/Users/a/src/app/vendor/lib");
    expect(conversationProjectRoot({ git_root: "", project_path: "/Users/a/code/work/GitHub/bot" }, known)).toBe("/Users/a/code/work/GitHub/bot");
    expect(conversationProjectRoot({ project_path: "/Users/a/src/application" }, known)).toBe("/Users/a/src/application");
    expect(conversationProjectRoot({ project_path: "/Users/a/code/work/GitHub/other/sub" })).toBe("/Users/a/code/work/GitHub/other/sub");
  });

  test("knownCheckoutRoots reads git_roots only", () => {
    const roots = knownCheckoutRoots([
      { git_root: "/Users/a/src/app/.codecast/worktrees/wt1" },
      { git_root: "/Users/a" },
      { project_path: "/Users/a/src/cwd-only" },
    ]);
    expect([...roots]).toEqual(["/Users/a/src/app"]);
  });

  test("a managed worktree's git_root is its repository's checkout", () => {
    const root = "/Users/a/code/work/GitHub/app";
    expect(conversationProjectRoot({ git_root: `${root}/.codecast/worktrees/wt1` })).toBe(root);
    expect(conversationProjectRoot({ git_root: `${root}/.claude/worktrees/wt1` })).toBe(root);
    expect(conversationProjectRoot({ git_root: `${root}/.conductor/wt1` })).toBe(root);
  });

  test("phantoms stay out, and a phantom git_root does not fall back to the cwd", () => {
    expect(conversationProjectRoot({ git_root: "/Users/a", project_path: "/Users/a/src/app" })).toBeNull();
    expect(conversationProjectRoot({ git_root: "/private/tmp/x" })).toBeNull();
    expect(conversationProjectRoot({ git_root: "/Users/a/.claude/worktrees/wt1" })).toBeNull();
    expect(conversationProjectRoot({})).toBeNull();
  });
});

describe("foldCheckoutsByRepository", () => {
  const tally = (path: string, count: number, repository?: string, lastActive = 100) => ({ path, count, lastActive, repository });
  const GH = "/Users/a/code/work/GitHub";

  test("worktrees of one repo become one entry with all their sessions", () => {
    const folded = foldCheckoutsByRepository([
      tally(`${GH}/lb-feature`, 40, "acme/littlebird", 500),
      tally(`${GH}/littlebird`, 2, "acme/littlebird", 100),
      tally("/Users/a/code/work/lb2/wt-1", 8, "acme/littlebird", 300),
    ]);
    expect(folded).toEqual([tally(`${GH}/littlebird`, 50, "acme/littlebird", 500)]);
  });

  test("with no checkout named after the repo, the most used one stands for it", () => {
    expect(foldCheckoutsByRepository([
      tally(`${GH}/app-a`, 2, "acme/app"),
      tally(`${GH}/app-b`, 9, "acme/app"),
    ])).toEqual([tally(`${GH}/app-b`, 11, "acme/app")]);
  });

  test("the repo name matches whatever the case", () => {
    expect(foldCheckoutsByRepository([
      tally(`${GH}/wt`, 9, "acme/littlebird"),
      tally(`${GH}/LittleBird`, 1, "acme/littlebird"),
    ])[0].path).toBe(`${GH}/LittleBird`);
  });

  test("a worktree under a dot folder never stands for the repo by borrowing its name", () => {
    expect(foldCheckoutsByRepository([
      tally("/Users/a/.codex/worktrees/abc/app", 50, "acme/app"),
      tally(`${GH}/app-main`, 1, "acme/app"),
    ])[0].path).toBe("/Users/a/.codex/worktrees/abc/app");
    expect(foldCheckoutsByRepository([
      tally("/Users/a/.codex/worktrees/abc/app", 50, "acme/app"),
      tally(`${GH}/app`, 1, "acme/app"),
    ])[0].path).toBe(`${GH}/app`);
  });

  test("plain folders and other repositories stay separate", () => {
    const rows = [tally("/Users/a/notes", 3), tally("/Users/a/draft", 1), tally(`${GH}/one`, 2, "acme/one"), tally(`${GH}/two`, 2, "acme/two")];
    expect(foldCheckoutsByRepository(rows)).toEqual(rows);
  });

  test("the same repo on several machines is one entry listing each machine's checkout", () => {
    const [entry, ...rest] = foldCheckoutsByRepository([
      tally("/Users/a/src/app", 3, "acme/app", 100),
      tally("/Users/m1/work/app", 5, "acme/app", 400),
      tally("/home/ubuntu/work/app", 1, "acme/app", 50),
      tally("/Users/a/src/app-ct912", 4, "acme/app", 200),
    ]);
    expect(rest).toEqual([]);
    expect(entry).toEqual({
      // ~/src/app with its sibling worktree outvotes the other layouts (7 to 5).
      path: "/Users/a/src/app",
      repository: "acme/app",
      count: 13,
      lastActive: 400,
      checkouts: ["/Users/a/src/app", "/Users/m1/work/app", "/home/ubuntu/work/app"],
    });
  });
});

describe("project folding for the picker", () => {
  test("worktrees inside a repository's .git folder fold into the repository", () => {
    const root = "/Users/a/src/union-mobile";
    for (const wt of [`${root}/.git/worktrees/union-mobile-ct91614`, `${root}/.git/cast-line/run-42`, `${root}/.git/codecast/tree-merge`, `${root}/.git`]) {
      expect(conversationProjectRoot({ git_root: wt })).toBe(root);
      expect(normalizeProjectPath(wt)).toBe(root);
      expect(conversationProjectRoot({ project_path: `${wt}/packages/app` })).toBe(root);
    }
    expect(conversationProjectRoot({ git_root: `${root}/.codecast/worktrees/wt1/sub` })).toBe(root);
  });

  test("a non-git subfolder counts toward the machine's project folder that holds it", () => {
    const deviceRoots = ["/Users/a/src/video-runs", "/Users/a/src/video", "/Users/a/src/codecast"];
    expect(conversationProjectRoot({ project_path: "/Users/a/src/video-runs/gen-04" }, deviceRoots)).toBe("/Users/a/src/video-runs");
    expect(conversationProjectRoot({ project_path: "/Users/a/src/video/projects/ads-x/w49-climate-3" }, deviceRoots)).toBe("/Users/a/src/video");
    // A checkout another session named is deeper than the device root: it wins.
    expect(conversationProjectRoot({ project_path: "/Users/a/src/video/projects/x/y" }, [...deviceRoots, "/Users/a/src/video/projects/x"])).toBe("/Users/a/src/video/projects/x");
    // A git_root is a checkout of its own and is never folded upward.
    expect(conversationProjectRoot({ git_root: "/Users/a/src/video/projects/x", project_path: "/Users/a/src/video/projects/x" }, deviceRoots)).toBe("/Users/a/src/video/projects/x");
    // Outside every root it stands as it is.
    expect(conversationProjectRoot({ project_path: "/Users/a/Desktop/scratch" }, deviceRoots)).toBe("/Users/a/Desktop/scratch");
  });

  test("subfolder sessions and sibling worktrees tally as one repository row", () => {
    const deviceRoots = ["/Users/a/src/video-runs", "/Users/a/src/union-mobile", "/Users/a/src/union-mobile-ct91614"];
    const convs = [
      { project_path: "/Users/a/src/video-runs/gen-04" },
      { project_path: "/Users/a/src/video-runs/gen-05" },
      { project_path: "/Users/a/src/video-runs" },
      { git_root: "/Users/a/src/union-mobile", repository: "acme/union-mobile" },
      { git_root: "/Users/a/src/union-mobile-ct91614", repository: "acme/union-mobile" },
      { git_root: "/Users/a/src/union-mobile/.git/cast-line/r1", repository: "acme/union-mobile" },
    ];
    const known = new Set([...knownCheckoutRoots(convs), ...deviceRoots]);
    const tallies = new Map<string, { path: string; count: number; lastActive: number; repository?: string }>();
    for (const c of convs) {
      const path = conversationProjectRoot(c, known)!;
      const t = tallies.get(path) ?? { path, count: 0, lastActive: 0, repository: c.repository };
      t.count += 1;
      tallies.set(path, t);
    }
    expect(foldCheckoutsByRepository([...tallies.values()]).map((p) => [p.path, p.count])).toEqual([
      ["/Users/a/src/video-runs", 3],
      ["/Users/a/src/union-mobile", 3],
    ]);
  });
});
