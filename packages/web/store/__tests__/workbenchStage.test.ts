import { afterEach, describe, expect, it } from "bun:test";
import { captureStage, captureWorkbench } from "../workbench";
import { createWorkspace } from "../workspace";
import { useInboxStore } from "../inboxStore";
import { switchToWorkbench } from "../../lib/workbenchSwitch";

// The stage's panes after they changed under a layout: an old layout that never
// recorded them, and panes showing other conversations than the layout saved.
// The basics (capture, close, widths, one pane) are in workbench.test.ts.
describe("the stage's panes, restored over a stage that moved", () => {
  const split = (left: string, right: string, sizes = [25, 75], ids = ["left", "right"]) => ({
    type: "split", id: "b", dir: "row", sizes,
    children: [{ type: "leaf", id: ids[0], path: left, pinned: true }, { type: "leaf", id: ids[1], path: right }],
  }) as any;
  const onTab = (fields: Record<string, unknown>) =>
    useInboxStore.setState({ tabs: [{ id: "t", title: "", createdAt: 0, ...fields }], activeTabId: "t" } as any);
  const tab = () => useInboxStore.getState().tabs[0] as any;
  const shape = (n: any): unknown => n.type === "leaf" ? [n.path.split("?")[0], !!n.pinned] : [n.dir, n.sizes, n.children.map(shape)];
  const nav = () => ({ pushed: [] as string[], push(p: string) { this.pushed.push(p); } });
  afterEach(() => useInboxStore.setState({ tabs: [], activeTabId: null } as any));

  describe("a save from before panes rode, switched to over a split", () => {
    const old = captureWorkbench(createWorkspace(), { path: "/inbox" });
    const row = (fields: Record<string, unknown> = {}) =>
      useInboxStore.setState({ savedViews: { v: { _id: "v", name: "Personal", page: "workspace", prefs: old, is_mine: true, ...fields } } } as any);
    const saved = () => (useInboxStore.getState().savedViews as any).v.prefs;
    afterEach(() => useInboxStore.setState({ savedViews: {} } as any));

    it("takes that split as its own, so after a pane is expanded the next switch brings it back", () => {
      row();
      const session = "/conversation/" + "c".repeat(32);
      onTab({ path: session, layout: split("/priorities", session, [20, 80]), focusedLeafId: "right" });
      switchToWorkbench(old, nav(), "/inbox", "v");
      expect(shape(saved().stage)).toEqual(["row", [20, 80], [["/priorities", true], [session, false]]]);
      expect(saved().slots).toEqual(old.slots);

      // The incident: Expand on a pane, then the layout's key.
      useInboxStore.getState().stageExpandLeaf("right");
      expect(tab().layout).toBeUndefined();
      switchToWorkbench(saved(), nav(), "/inbox", "v");
      expect(shape(tab().layout)).toEqual(["row", [20, 80], [["/priorities", true], [session, false]]]);
    });

    it("records nothing over one pane, or into a teammate's shared layout", () => {
      row();
      onTab({ path: "/inbox" });
      switchToWorkbench(old, nav(), "/inbox", "v");
      expect("stage" in saved()).toBe(false);

      row({ is_mine: false });
      onTab({ path: "/inbox", layout: split("/priorities", "/inbox"), focusedLeafId: "right" });
      switchToWorkbench(old, nav(), "/inbox", "v");
      expect("stage" in saved()).toBe(false);
    });
  });

  it("the session pane keeps the conversation open now, not the one open when the layout was saved", () => {
    const stage = captureStage(split("/priorities", "/conversation/" + "a".repeat(32)));
    for (const live of ["/inbox?s=" + "b".repeat(32), "/conversation/" + "b".repeat(32)]) {
      onTab({ path: live });
      switchToWorkbench(captureWorkbench(createWorkspace(), { stage }), nav(), live.split("?")[0]);
      const pane = tab().layout.children[1];
      expect([pane.id, pane.path, tab().focusedLeafId]).toEqual(["sl_seed_t", "/conversation/" + "b".repeat(32), "sl_seed_t"]);
    }
  });

  it("a Priorities | Inbox layout over Priorities | a conversation pane brings the inbox back on that conversation", () => {
    const sid = "b".repeat(32);
    onTab({ path: `/inbox?s=${sid}`, layout: split("/priorities", `/conversation/${sid}`), focusedLeafId: "right" });
    switchToWorkbench(captureWorkbench(createWorkspace(), { stage: captureStage(split("/priorities", "/inbox")) }), nav(), "/inbox");
    expect(tab().layout.children.map((l: any) => [l.id, l.path])).toEqual([["left", "/priorities"], ["right", `/inbox?s=${sid}`]]);
  });

  it("an inbox and a session pane each keep their own live pane, whatever order the stage has them in", () => {
    const [a, b, x] = ["a", "b", "x"].map((c) => c.repeat(32));
    const saved = captureStage({
      type: "split", id: "b", dir: "row", sizes: [50, 50],
      children: [{ type: "leaf", id: "s1", path: "/inbox" }, { type: "leaf", id: "s2", path: `/conversation/${a}` }],
    } as any);
    const reversed = (inbox: string) => ({
      type: "split", id: "b", dir: "row", sizes: [50, 50],
      children: [{ type: "leaf", id: "pane", path: `/conversation/${b}` }, { type: "leaf", id: "list", path: inbox }],
    }) as any;
    for (const inbox of ["/inbox", `/inbox?s=${x}`]) {
      onTab({ path: inbox, layout: reversed(inbox), focusedLeafId: "list" });
      switchToWorkbench(captureWorkbench(createWorkspace(), { stage: saved }), nav(), "/inbox");
      expect(tab().layout.children.map((l: any) => [l.id, l.path])).toEqual([["list", inbox], ["pane", `/conversation/${b}`]]);
    }
  });
});
