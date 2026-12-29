import { describe, expect, test } from "bun:test";
import type { SavedViewRow } from "../../store/inboxStore";
import { reorderedWorkbenchKeys, sortedWorkbenches } from "../workbenchSwitch";

function row(id: string, name: string, created_at: number, extra: Partial<SavedViewRow> = {}): SavedViewRow {
  return { _id: id, name, page: "workspace", prefs: {} as any, created_at, updated_at: created_at, is_mine: true, ...extra };
}

const views = (...rows: SavedViewRow[]) => Object.fromEntries(rows.map((r) => [r._id, r]));
const names = (rows: SavedViewRow[]) => rows.map((r) => r.name);

describe("layout order", () => {
  const zed = row("v1", "Zed", 1);
  const alpha = row("v2", "Alpha", 2);
  const mid = row("v3", "Mid", 3, { is_mine: false, shared: true, team_id: "t1" });
  const other = row("v4", "Other team", 4, { team_id: "t2" });
  const all = views(zed, alpha, mid, other);

  const railIn = (team: string | undefined, layout_order?: string[]) => names(sortedWorkbenches({ savedViews: all, clientState: { ui: { active_team_id: team, layout_order } } }));

  test("never dragged: creation order, not alphabetical, teammates' shared ones after yours", () => {
    expect(railIn("t1")).toEqual(["Zed", "Alpha", "Other team", "Mid"]);
  });

  test("your own keep the same places in every workspace; a teammate's shows only in the team it is shared with", () => {
    for (const order of [undefined, ["v3", "v4", "v1", "v2"]]) {
      const own = order ? ["Other team", "Zed", "Alpha"] : ["Zed", "Alpha", "Other team"];
      expect(railIn(undefined, order)).toEqual(own);
      expect(railIn("t2", order)).toEqual(own);
      expect(railIn("t1", order)).toEqual([...own, "Mid"]);
    }
  });

  test("dragged order wins; a layout missing from it goes at the end", () => {
    const fresh = row("temp_view_k9", "Fresh", 9, { client_key: "k9" });
    const ui = { active_team_id: "t1", layout_order: ["v3", "v2", "v1"] };
    expect(names(sortedWorkbenches({ savedViews: { ...all, [fresh._id]: fresh }, clientState: { ui } }))).toEqual(["Alpha", "Zed", "Other team", "Fresh", "Mid"]);
  });

  test("a layout keeps its place when its stub is replaced by the server row", () => {
    const stub = row("temp_view_k9", "Fresh", 9, { client_key: "k9" });
    const order = reorderedWorkbenchKeys({ ...all, [stub._id]: stub }, undefined, stub._id, "v1", false)!;
    const server = row("srv9", "Fresh", 9, { client_key: "k9" });
    expect(names(sortedWorkbenches({ savedViews: { ...all, [server._id]: server }, clientState: { ui: { active_team_id: "t1", layout_order: order } } }))).toEqual(["Fresh", "Zed", "Alpha", "Other team", "Mid"]);
  });

  test("a drag moves a layout among its own group, never between yours and teammates'", () => {
    const order = reorderedWorkbenchKeys(all, undefined, "v1", "v4", true)!;
    expect(order).toEqual(["v2", "v4", "v1", "v3"]);
    expect(railIn("t1", order)).toEqual(["Alpha", "Other team", "Zed", "Mid"]);
    expect(reorderedWorkbenchKeys(all, undefined, "v1", "v3", true)).toBeNull();
    expect(reorderedWorkbenchKeys(all, undefined, "v3", "v1", false)).toBeNull();
  });

  test("a drop that changes nothing writes nothing; deleted layouts drop out of the stored order", () => {
    expect(reorderedWorkbenchKeys(all, undefined, "v1", "v2", false)).toBeNull();
    expect(reorderedWorkbenchKeys(all, undefined, "v1", "v1", true)).toBeNull();
    expect(reorderedWorkbenchKeys(all, ["gone", "v2", "v1"], "v4", "v2", false)).toEqual(["v4", "v2", "v1", "v3"]);
  });
});
