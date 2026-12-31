// The project's repo link control: the rows of a project's own links, the review before the
// one-time move with the count the server wrote on the link row, the one-press undo, how far a
// run is, unlinking (not while a move can be undone), and a typed remote showing only the key
// it matched.
import { beforeEach, describe, expect, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";

// The DOM goes in first and React after it (dynamic imports), as the other mount tests do.
const dom = installModernDom();
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { tickCoarseClocks } = await import("../../hooks/useCoarseNow");
const { RUN_STALE_MS } = await import("@codecast/shared/contracts/projectRepoLink");
const { LinkByRemote, ProjectRepoLinks } = await import("./ProjectRepoLinks");
type Root = ReturnType<typeof createRoot>;

let root: Root | null = null;
const body = () => dom.window.document.body;
const mount = async (el: React.ReactElement) => {
  const host = dom.window.document.createElement("div");
  body().appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(el); });
};
const click = async (el: Element | null) => { await act(async () => { (el as HTMLElement).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); }); };
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
};

/** The review's confirm button: its label names the act, and the keycap hint rides beside it. */
const confirmButton = () => body().querySelector("[data-switch-confirm]") as HTMLButtonElement | null;
const PROJECT = { _id: "p1", title: "Mobile app" };
const link = (over: Record<string, unknown> = {}) => ({ _id: "l1", client_key: "p1|repo:github.com/a/b", user_id: "me", project_id: "p1", repo_key: "github.com/a/b", updated_at: 1, ...over });
const session = (id: string, over: Record<string, unknown> = {}) => ({ _id: id, user_id: "me", git_remote_url: "git@github.com:A/B.git", ...over });
let dispatches: Array<{ action: string; args: any }>;

beforeEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  body().innerHTML = "";
  dispatches = [];
  useInboxStore.setState({
    currentUser: { _id: "me" },
    projectRepoLinks: { l1: link() },
    sessions: { s1: session("s1"), s2: session("s2"), s3: session("s3", { project_id: "px" }), s4: session("s4", { user_id: "mate" }) },
    projects: { p1: { title: "Mobile app" } },
    machineRoster: [],
    pending: {},
  } as any);
  useInboxStore.getState()._setDispatch(async (action, args) => { dispatches.push({ action, args }); return null; });
});

describe("ProjectRepoLinks", () => {
  test("names the repo key a link matches, and only this project's links", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link(), l2: link({ _id: "l2", project_id: "p2", repo_key: "github.com/a/other" }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().textContent).toContain("github.com/a/b");
    expect(body().textContent).not.toContain("github.com/a/other");
  });

  test("a folder with no remote shows its path and the machine it is on", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ repo_key: undefined, device_id: "box-1", folder_path: "/home/me/scratch" }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().textContent).toContain("/home/me/scratch");
    expect(body().textContent).toContain("box-1");
  });

  test("the move's review counts on the server, shows what it wrote, and confirming dispatches the move", async () => {
    await mount(<ProjectRepoLinks project={PROJECT} />);
    await click(body().querySelector("[data-repo-link-move]"));
    // The count is asked of the server under this review's own nonce, and cannot be confirmed until it is in.
    const ask = dispatches.find((d) => d.action === "previewProjectRepoLinkMove");
    expect(ask?.args.slice(0, 2)).toEqual(["p1", { repo_key: "github.com/a/b" }]);
    expect(confirmButton()?.disabled).toBe(true);
    expect(confirmButton()?.textContent).toContain("Counting");
    // An older count under another nonce is not this review's.
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ preview: { nonce: "old", count: 99, done: true, capped: false } }) } } as any); });
    expect(confirmButton()?.disabled).toBe(true);
    // The server's count, not the sessions the store happens to hold (three here, two of them the viewer's own).
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ preview: { nonce: ask!.args[2], count: 412, done: true, capped: false } }) } } as any); });
    const review = body().ownerDocument.body.textContent ?? "";
    expect(review).toContain("Move sessions");
    expect(review).toContain("412");
    expect(dispatches.map((d) => d.action)).toEqual(["previewProjectRepoLinkMove"]);
    await click(confirmButton());
    expect(dispatches.map((d) => d.action)).toEqual(["previewProjectRepoLinkMove", "moveSessionsToProjectRepoLink"]);
    expect(dispatches[1].args).toEqual(["p1", { repo_key: "github.com/a/b" }]);
  });

  test("a capped count says so", async () => {
    await mount(<ProjectRepoLinks project={PROJECT} />);
    await click(body().querySelector("[data-repo-link-move]"));
    const nonce = dispatches[0].args[2];
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ preview: { nonce, count: 1000, done: true, capped: true } }) } } as any); });
    expect(body().ownerDocument.body.textContent).toContain("1000+");
  });

  test("with nothing to move the review cannot be confirmed", async () => {
    await mount(<ProjectRepoLinks project={PROJECT} />);
    await click(body().querySelector("[data-repo-link-move]"));
    const nonce = dispatches[0].args[2];
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ preview: { nonce, count: 0, done: true, capped: false } }) } } as any); });
    const confirm = confirmButton();
    expect(confirm?.disabled).toBe(true);
    expect(confirm?.textContent).toContain("No sessions here to move");
  });

  test("while a run goes the row says how far it is and offers neither move nor undo", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "moving", run_at: Date.now(), move_mark: "move:5", moved_count: 40 }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().querySelector("[data-repo-link-running=moving]")?.textContent).toContain("40 sessions so far");
    expect(body().querySelector("[data-repo-link-move]")).toBeNull();
    expect(body().querySelector("[data-repo-link-undo]")).toBeNull();
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "undoing", run_at: Date.now(), move_mark: "move:5", moved_count: 12 }) } } as any); });
    expect(body().querySelector("[data-repo-link-running=undoing]")?.textContent).toContain("12 sessions left");
  });

  test("a run whose last page is long past is dead: the row offers Undo again in place of the progress", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "moving", run_at: Date.now() - RUN_STALE_MS - 1000, move_mark: "move:5", moved_count: 40 }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().querySelector("[data-repo-link-running]")).toBeNull();
    expect(body().textContent).toContain("Undo move of 40 sessions");
    await click(body().querySelector("[data-repo-link-undo]"));
    expect(dispatches.map((d) => d.action)).toEqual(["undoProjectRepoLinkMove"]);
  });

  test("a dead run with no marker offers the move again and can be unlinked, a live one cannot", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "moving", run_at: Date.now() - RUN_STALE_MS - 1000 }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().querySelector("[data-repo-link-running]")).toBeNull();
    expect(body().querySelector("[data-repo-link-move]")).not.toBeNull();
    const remove = body().querySelector("[data-repo-link-remove]") as HTMLButtonElement;
    expect(remove.disabled).toBe(false);
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "moving", run_at: Date.now() }) } } as any); });
    expect((body().querySelector("[data-repo-link-remove]") as HTMLButtonElement).disabled).toBe(true);
    expect(body().querySelector("[data-repo-link-running=moving]")).not.toBeNull();
  });

  test("a run that was live when the row drew goes dead as the clock passes, with no data change", async () => {
    // The clock is moved by hand: a margin of real milliseconds ran out while a busy host drew the row.
    const realNow = Date.now;
    const start = realNow();
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "moving", run_at: start - RUN_STALE_MS + 60_000, move_mark: "move:5", moved_count: 2 }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().querySelector("[data-repo-link-running=moving]")).not.toBeNull();
    try {
      Date.now = () => start + 61_000;
      await act(async () => { tickCoarseClocks(); });
    } finally {
      Date.now = realNow;
    }
    expect(body().querySelector("[data-repo-link-running]")).toBeNull();
    expect(body().querySelector("[data-repo-link-undo]")).not.toBeNull();
  });

  test("a link whose move can be undone cannot be unlinked until it is", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_mark: "move:5", moved_count: 3 }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    const remove = body().querySelector("[data-repo-link-remove]") as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    expect(remove.title).toContain("Undo the move first");
    await click(remove);
    expect(dispatches).toEqual([]);
  });

  test("after a move the link offers Undo in one press, with the count", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_mark: "move:5", moved_count: 3 }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().querySelector("[data-repo-link-move]")).toBeNull();
    expect(body().textContent).toContain("Undo move of 3 sessions");
    await click(body().querySelector("[data-repo-link-undo]"));
    expect(dispatches.map((d) => d.action)).toEqual(["undoProjectRepoLinkMove"]);
  });

  test("a done project offers no move, and still offers the undo of one made before", async () => {
    await mount(<ProjectRepoLinks project={{ ...PROJECT, status: "done" }} />);
    expect(body().querySelector("[data-repo-link-move]")).toBeNull();
    expect((body().querySelector("[data-repo-link-remove]") as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { useInboxStore.setState({ projectRepoLinks: { l1: link({ move_mark: "move:5", moved_count: 3 }) } } as any); });
    expect(body().textContent).toContain("Undo move of 3 sessions");
  });

  test("a move that died before moving anything leaves no Undo: the row offers the move again and can be unlinked", async () => {
    useInboxStore.setState({ projectRepoLinks: { l1: link({ move_run: "moving", run_at: Date.now() - RUN_STALE_MS - 1000, move_mark: "move:5" }) } } as any);
    await mount(<ProjectRepoLinks project={PROJECT} />);
    expect(body().querySelector("[data-repo-link-undo]")).toBeNull();
    expect(body().querySelector("[data-repo-link-move]")).not.toBeNull();
    expect((body().querySelector("[data-repo-link-remove]") as HTMLButtonElement).disabled).toBe(false);
  });

  test("unlinking is one press and dispatches the removal", async () => {
    await mount(<ProjectRepoLinks project={PROJECT} />);
    await click(body().querySelector("[data-repo-link-remove]"));
    expect(dispatches.map((d) => d.action)).toEqual(["removeProjectRepoLink"]);
    expect(Object.keys(useInboxStore.getState().projectRepoLinks)).toEqual([]);
  });
});

describe("LinkByRemote", () => {
  test("shows the repo key a remote in any spelling matches and links only the key", async () => {
    const linked: string[] = [];
    await mount(<LinkByRemote onLink={(k) => linked.push(k)} onCancel={() => {}} />);
    const input = body().querySelector("input") as HTMLInputElement;
    const secret = ["hun", "ter2"].join("");
    await type(input, `https://me:${secret}@github.com/Acme/App.git`);
    expect(body().querySelector("[data-repo-link-key]")?.textContent).toBe("github.com/acme/app");
    expect(body().textContent).not.toContain(secret);
    await act(async () => { body().querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
    expect(linked).toEqual(["github.com/acme/app"]);
  });

  test("a local path matches nothing and cannot be linked", async () => {
    const linked: string[] = [];
    await mount(<LinkByRemote onLink={(k) => linked.push(k)} onCancel={() => {}} />);
    await type(body().querySelector("input") as HTMLInputElement, "/home/me/repo");
    expect(body().querySelector("[data-repo-link-key]")?.textContent).toBe("");
    expect((body().querySelector("button[type=submit]") as HTMLButtonElement).disabled).toBe(true);
  });
});
