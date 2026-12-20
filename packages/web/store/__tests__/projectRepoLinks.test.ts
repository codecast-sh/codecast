// Linking a project to a repo is local-first: the viewer's own row takes the link
// in the same tick (a stub keyed by client_key until the server row supersedes it),
// the write rides the named dispatch, and a target another project held changes hands.
// The move and its undo are server runs: they paint nothing and only dispatch.
import { beforeEach, describe, expect, it } from "bun:test";
import { RUN_STALE_MS } from "@codecast/shared/contracts/projectRepoLink";
import { useInboxStore } from "../inboxStore";

const REPO = { repo_key: "github.com/a/b" };
const FOLDER = { device_id: "box", folder_path: "/home/me/scratch" };

describe("project repo links", () => {
  let dispatches: Array<{ action: string; args: any }>;
  const links = () => Object.values(useInboxStore.getState().projectRepoLinks);
  beforeEach(() => {
    dispatches = [];
    useInboxStore.setState({ currentUser: { _id: "me" }, projectRepoLinks: {}, pending: {} } as any);
    useInboxStore.getState()._setDispatch(async (action, args) => { dispatches.push({ action, args }); return null; });
  });

  it("paints a stub for the viewer at once and dispatches setProjectRepoLink", () => {
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    expect(links()).toHaveLength(1);
    expect(links()[0]).toMatchObject({ user_id: "me", project_id: "p1", repo_key: "github.com/a/b", client_key: "p1|repo:github.com/a/b" });
    expect(dispatches.find((d) => d.action === "setProjectRepoLink")?.args).toEqual(["p1", REPO]);
  });

  it("links a remote-less folder on one machine by its path", () => {
    useInboxStore.getState().setProjectRepoLink("p1", { device_id: "box", folder_path: "/home/me/scratch/" });
    expect(links()[0]).toMatchObject({ device_id: "box", folder_path: "/home/me/scratch/" });
    expect(links()[0].client_key).toBe("p1|folder:box\n/home/me/scratch");
  });

  it("a repo another of the viewer's projects held changes hands, one row per target", () => {
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    useInboxStore.setState({ projectRepoLinks: { srv: { ...links()[0], _id: "srv" } } } as any);
    useInboxStore.getState().setProjectRepoLink("p2", REPO);
    expect(links()).toHaveLength(1);
    expect(links()[0]).toMatchObject({ _id: "srv", project_id: "p2", client_key: "p2|repo:github.com/a/b" });
  });

  it("a link holding a move that can be undone, or running one, is neither handed on nor unlinked", () => {
    for (const held of [{ move_mark: "move:5", moved_count: 3 }, { move_run: "moving", run_at: Date.now() }]) {
      useInboxStore.setState({ projectRepoLinks: {} } as any);
      useInboxStore.getState().setProjectRepoLink("p1", REPO);
      useInboxStore.setState({ projectRepoLinks: { srv: { ...links()[0], _id: "srv", ...held } } } as any);
      useInboxStore.getState().setProjectRepoLink("p2", REPO);
      useInboxStore.getState().removeProjectRepoLink("p1", REPO);
      expect(links()).toHaveLength(1);
      expect(links()[0]).toMatchObject({ _id: "srv", project_id: "p1" });
    }
  });

  it("a run that died holds nothing: the link can be handed on, or unlinked", () => {
    const dead = { move_run: "moving", run_at: Date.now() - RUN_STALE_MS - 1000 };
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    useInboxStore.setState({ projectRepoLinks: { srv: { ...links()[0], _id: "srv", ...dead } } } as any);
    useInboxStore.getState().setProjectRepoLink("p2", REPO);
    expect(links()[0]).toMatchObject({ _id: "srv", project_id: "p2" });
    useInboxStore.getState().removeProjectRepoLink("p2", REPO);
    expect(links()).toHaveLength(0);
  });

  it("ignores a target the server would refuse", () => {
    useInboxStore.getState().setProjectRepoLink("p1", { repo_key: "git@github.com:a/b.git" });
    useInboxStore.getState().setProjectRepoLink("p1", { folder_path: "/x" });
    expect(links()).toHaveLength(0);
  });

  it("unlinking takes the row away and only for the project that holds it", () => {
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    useInboxStore.getState().setProjectRepoLink("p1", FOLDER);
    useInboxStore.getState().removeProjectRepoLink("p2", REPO);
    expect(links()).toHaveLength(2);
    useInboxStore.getState().removeProjectRepoLink("p1", REPO);
    expect(links().map((l) => l.device_id ?? l.repo_key)).toEqual(["box"]);
    expect(dispatches.map((d) => d.action)).toContain("removeProjectRepoLink");
  });

  it("the move, its undo and the count paint nothing and dispatch their own actions", () => {
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    const before = JSON.stringify(links());
    useInboxStore.getState().previewProjectRepoLinkMove("p1", REPO, "n1");
    useInboxStore.getState().moveSessionsToProjectRepoLink("p1", REPO);
    useInboxStore.getState().undoProjectRepoLinkMove("p1", REPO);
    expect(JSON.stringify(links())).toBe(before);
    expect(dispatches.filter((d) => /Move|Link$/.test(d.action)).map((d) => d.action)).toEqual(["setProjectRepoLink", "previewProjectRepoLinkMove", "moveSessionsToProjectRepoLink", "undoProjectRepoLinkMove"]);
    expect(dispatches.find((d) => d.action === "previewProjectRepoLinkMove")?.args).toEqual(["p1", REPO, "n1"]);
  });

  it("a run's progress and the count arrive on the server row", () => {
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    const row = (extra: Record<string, unknown>) => ({ _id: "srv1", client_key: "p1|repo:github.com/a/b", user_id: "me", project_id: "p1", repo_key: "github.com/a/b", updated_at: 5, ...extra });
    useInboxStore.getState().syncTable("projectRepoLinks" as any, [row({ move_run: "moving", move_mark: "move:9", moved_count: 100, preview: { nonce: "n", count: 400, done: true, capped: false } })] as any);
    expect(links()[0]).toMatchObject({ move_run: "moving", moved_count: 100, preview: { nonce: "n", count: 400, done: true, capped: false } });
    useInboxStore.getState().syncTable("projectRepoLinks" as any, [row({ move_mark: "move:9", moved_count: 400 })] as any);
    expect(links()[0]).toMatchObject({ moved_count: 400 });
    expect(links()[0].move_run).toBeUndefined();
  });

  it("the server's row with the same client_key supersedes the stub", () => {
    useInboxStore.getState().setProjectRepoLink("p1", REPO);
    useInboxStore.getState().syncTable("projectRepoLinks" as any, [
      { _id: "srv1", client_key: "p1|repo:github.com/a/b", user_id: "me", project_id: "p1", repo_key: "github.com/a/b", move_mark: "move:9", moved_count: 4, updated_at: 5 },
    ] as any);
    expect(links()).toHaveLength(1);
    expect(links()[0]).toMatchObject({ _id: "srv1", moved_count: 4 });
  });
});
