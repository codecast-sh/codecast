// Setting a project's icon is local-first: the row takes the icon in the same
// tick (so every mark that reads it repaints), the write rides the named
// updateProject dispatch, and a clear lands as absent so the server's echo
// retires the field lock. The card's project sig carries the icon, so a card
// repaints when it changes.
import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { workProjectSig, WORK_PROJECT_SEP } from "../../lib/workProjectSig";

describe("setting a project's icon", () => {
  let dispatches: Array<{ action: string; args: any }>;

  beforeEach(() => {
    dispatches = [];
    useInboxStore.setState({
      projects: { p1: { _id: "p1", title: "Codecast", status: "active", color: "cyan", updated_at: 1 } as any },
      sessions: { s1: { _id: "s1", project_id: "p1" } as any },
      tasks: {}, plans: {}, pending: {}, activeProjectFilter: null,
    } as any);
    useInboxStore.getState()._setDispatch(async (action, args) => { dispatches.push({ action, args }); return null; });
  });

  it("paints the icon and its color at once and dispatches updateProject, never waiting on the server", () => {
    useInboxStore.getState().updateProject("p1", { icon: "glyph:flame", color: "orange" });
    const s = useInboxStore.getState();
    expect(s.projects.p1).toMatchObject({ icon: "glyph:flame", color: "orange" });
    expect(s.pending["projects:p1:icon"]).toMatchObject({ type: "field", value: "glyph:flame" });
    expect(dispatches.find((d) => d.action === "updateProject")?.args).toEqual(["p1", { icon: "glyph:flame", color: "orange" }]);
  });

  it("stores going back to the default as absent, dispatches the clear, and the server's echo retires the lock", () => {
    useInboxStore.getState().updateProject("p1", { icon: "emoji:🚀" });
    useInboxStore.getState().updateProject("p1", { icon: "" });
    let s = useInboxStore.getState();
    expect(s.projects.p1.icon).toBeUndefined();
    expect(s.pending["projects:p1:icon"]).toMatchObject({ type: "field", value: undefined });
    expect(dispatches.filter((d) => d.action === "updateProject").at(-1)?.args).toEqual(["p1", { icon: "" }]);
    useInboxStore.getState().syncRecord("projects", "p1", { _id: "p1", title: "Codecast", status: "active", color: "cyan", updated_at: 99 });
    s = useInboxStore.getState();
    expect(s.pending["projects:p1:icon"]).toBeUndefined();
    expect(s.projects.p1.icon).toBeUndefined();
  });

  it("changes the card's project sig, so a card wearing the project repaints", () => {
    const sigOf = () => workProjectSig(useInboxStore.getState() as any, "s1");
    expect(sigOf().split(WORK_PROJECT_SEP)).toEqual(["p1", "cyan", "Codecast", ""]);
    useInboxStore.getState().updateProject("p1", { icon: "emoji:🚀" });
    expect(sigOf().split(WORK_PROJECT_SEP)).toEqual(["p1", "cyan", "Codecast", "emoji:🚀"]);
  });
});
