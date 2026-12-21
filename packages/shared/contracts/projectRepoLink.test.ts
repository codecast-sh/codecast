import { describe, expect, test } from "bun:test";
import {
  LINK_MARK_NEW,
  RUN_STALE_MS,
  checkedRepoLinkTarget,
  isLinkMark,
  isMoveMark,
  moveMarkOf,
  normalizeFolderPath,
  projectForSession,
  repoLinkCandidates,
  repoLinkCountText,
  repoLinkCanUndo,
  repoLinkHoldsMove,
  repoLinkRunLive,
  repoLinkTargetKey,
  repoLinkTargetOf,
} from "./projectRepoLink";

describe("repoLinkTargetOf", () => {
  test("every spelling of one remote is one repo target, on any machine", () => {
    const a = repoLinkTargetOf({ git_remote_url: "git@github.com:Acme/Widget.git", owner_device_id: "mac", git_root: "/Users/me/dev/widget" });
    const b = repoLinkTargetOf({ git_remote_url: "https://github.com/acme/widget/", owner_device_id: "box", git_root: "/home/me/src/widget" });
    expect(a).toEqual({ kind: "repo", repo_key: "github.com/acme/widget" });
    expect(repoLinkTargetKey(a!)).toBe(repoLinkTargetKey(b!));
  });

  test("a remote-less folder is named per machine by its path", () => {
    const a = repoLinkTargetOf({ git_root: "/home/me/scratch/", owner_device_id: "box" });
    const other = repoLinkTargetOf({ git_root: "/home/me/scratch", owner_device_id: "mac" });
    expect(a).toEqual({ kind: "folder", device_id: "box", path: "/home/me/scratch" });
    expect(repoLinkTargetKey(a!)).not.toBe(repoLinkTargetKey(other!));
  });

  test("a local-path remote falls back to the folder, and a session with neither names nothing", () => {
    expect(repoLinkTargetOf({ git_remote_url: "/srv/git/x.git", project_path: "/work/x", owner_device_id: "box" })).toEqual({ kind: "folder", device_id: "box", path: "/work/x" });
    expect(repoLinkTargetOf({ project_path: "/work/x" })).toBeNull();
    expect(repoLinkTargetOf({})).toBeNull();
  });

  test("credentials in a remote never reach the target", () => {
    const secret = ["hunter", "2"].join("");
    const t = repoLinkTargetOf({ git_remote_url: `https://me:${secret}@github.com/o/r.git` });
    expect(JSON.stringify(t)).not.toContain(secret);
    expect(t).toEqual({ kind: "repo", repo_key: "github.com/o/r" });
  });
});

describe("checkedRepoLinkTarget", () => {
  test("takes a repo key the normalizer made, and refuses a raw remote or a half folder", () => {
    expect(checkedRepoLinkTarget({ repo_key: "github.com/o/r" })).toEqual({ kind: "repo", repo_key: "github.com/o/r" });
    expect(checkedRepoLinkTarget({ repo_key: "git@github.com:o/r.git" })).toBeNull();
    expect(checkedRepoLinkTarget({ repo_key: "github.com/o/r", device_id: "box", folder_path: "/x" })).toBeNull();
    expect(checkedRepoLinkTarget({ folder_path: "/x" })).toBeNull();
    expect(checkedRepoLinkTarget({ device_id: "box" })).toBeNull();
    expect(checkedRepoLinkTarget({})).toBeNull();
    expect(checkedRepoLinkTarget({ device_id: "box", folder_path: "/x/y/" })).toEqual({ kind: "folder", device_id: "box", path: "/x/y" });
  });
  test("a folder path is bounded and clean", () => {
    expect(normalizeFolderPath("")).toBeNull();
    expect(normalizeFolderPath("/a\nb")).toBeNull();
    expect(normalizeFolderPath("/".repeat(2000))).toBeNull();
    expect(normalizeFolderPath("/")).toBe("/");
  });
});

describe("projectForSession", () => {
  const links = [
    { project_id: "p-repo", repo_key: "github.com/o/r" },
    { project_id: "p-folder", device_id: "box", folder_path: "/home/me/scratch" },
  ];
  test("matches a repo across spellings and a folder on its own machine only", () => {
    expect(projectForSession({ git_remote_url: "ssh://git@github.com/O/R.git" }, links)).toBe("p-repo");
    expect(projectForSession({ git_root: "/home/me/scratch", owner_device_id: "box" }, links)).toBe("p-folder");
    expect(projectForSession({ git_root: "/home/me/scratch", owner_device_id: "mac" }, links)).toBeNull();
    expect(projectForSession({ git_remote_url: "https://github.com/o/other" }, links)).toBeNull();
  });
});

describe("marks", () => {
  test("a move's mark names its run and is told apart from a birth placement", () => {
    expect(moveMarkOf(1700000000123.9)).toBe("move:1700000000123");
    expect(isMoveMark("move:1700000000123")).toBe(true);
    expect(isMoveMark(LINK_MARK_NEW)).toBe(false);
    expect(isLinkMark(LINK_MARK_NEW)).toBe(true);
    expect(isLinkMark("move:1")).toBe(true);
    expect(isLinkMark("pick")).toBe(false);
  });
});

describe("what a link says about its move", () => {
  test("a count reads as the server counted it, with a plus when it stopped at its cap", () => {
    expect(repoLinkCountText({ count: 37, capped: false })).toBe("37");
    expect(repoLinkCountText({ count: 1000, capped: true })).toBe("1000+");
  });
  test("a link in a live run, or with a move that can be undone, is held", () => {
    const now = 1_000_000;
    expect(repoLinkHoldsMove({}, now)).toBe(false);
    expect(repoLinkHoldsMove({ move_mark: "move:1", moved_count: 3 }, now)).toBe(true);
    expect(repoLinkHoldsMove({ move_run: "undoing", run_at: now - 1000 }, now)).toBe(true);
  });
  test("a marker with nothing moved under it offers no Undo and holds nothing", () => {
    const now = 1_000_000;
    expect(repoLinkCanUndo({ move_mark: "move:1", moved_count: 3 })).toBe(true);
    expect(repoLinkCanUndo({ move_mark: "move:1" })).toBe(false);
    expect(repoLinkCanUndo({ move_mark: "move:1", moved_count: 0 })).toBe(false);
    expect(repoLinkHoldsMove({ move_mark: "move:1", move_run: "moving", run_at: now - RUN_STALE_MS }, now)).toBe(false);
  });
  test("a run whose last page is older than RUN_STALE_MS is dead: it holds nothing and may be started again", () => {
    const now = 10 * RUN_STALE_MS;
    expect(repoLinkRunLive({ move_run: "moving", run_at: now - RUN_STALE_MS + 1 }, now)).toBe(true);
    expect(repoLinkRunLive({ move_run: "moving", run_at: now - RUN_STALE_MS }, now)).toBe(false);
    expect(repoLinkRunLive({ move_run: "undoing", run_at: now - RUN_STALE_MS - 1 }, now)).toBe(false);
    expect(repoLinkRunLive({ move_run: "moving" }, now)).toBe(false);
    expect(repoLinkRunLive({ run_at: now }, now)).toBe(false);
    expect(repoLinkHoldsMove({ move_run: "moving", run_at: now - RUN_STALE_MS }, now)).toBe(false);
  });
});

describe("repoLinkCandidates", () => {
  const at = (updated_at: number, over: Record<string, unknown>) => ({ updated_at, user_id: "me", ...over });
  test("groups the person's own sessions by repo across spellings and machines, newest first", () => {
    const got = repoLinkCandidates([
      at(10, { git_remote_url: "git@github.com:o/old.git" }),
      at(30, { git_remote_url: "https://github.com/o/new" }),
      at(20, { git_remote_url: "https://github.com/o/new.git", owner_device_id: "mac" }),
      at(25, { git_root: "/scratch", owner_device_id: "box" }),
      at(99, { git_remote_url: "https://github.com/o/theirs", user_id: "mate" }),
      at(98, {}),
    ], "me");
    expect(got.map((c) => [c.key, c.sessions])).toEqual([["repo:github.com/o/new", 2], ["folder:box\n/scratch", 1], ["repo:github.com/o/old", 1]]);
  });
  test("caps the list", () => {
    const many = Array.from({ length: 80 }, (_, i) => at(i, { git_remote_url: `https://github.com/o/r${i}` }));
    expect(repoLinkCandidates(many, "me")).toHaveLength(50);
    expect(repoLinkCandidates(many, "me", 3)).toHaveLength(3);
  });
});
