// @ts-nocheck
import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { buildTaskGroups, canSubGroup, parseTaskGroup, taskGroupDropUpdates } from "../taskGrouping";
import { TRACKER_ORDER } from "../trackerLook";

// The Tracker axis: one group per tracker the rows are in, codecast's own
// tasks included, in the shared provider order. It is read-only: a task cannot
// be dragged to another tracker.
const ctx = { projects: {}, onFilterLabel: () => {}, trackerOrder: TRACKER_ORDER };
const asIs = (tasks) => tasks;
let seq = 0;
const task = (external) => {
  seq += 1;
  return { _id: `t${seq}`, short_id: `ct-${seq}`, title: `task ${seq}`, status: "open", priority: "medium", created_at: seq, updated_at: seq, ...(external ? { external } : {}) };
};
const gh = () => task({ provider: "github", identifier: "a/b#1", url: "https://example.test/1", repo: "a/b" });
const lin = () => task({ provider: "linear", identifier: "ENG-1", url: "https://example.test/2", team_key: "ENG" });
const groups = (rows, group = "tracker", context = ctx) => buildTaskGroups({ group, tasks: rows, sortTasks: asIs, statusFilter: "", ctx: context });

describe("grouping by tracker", () => {
  it("is a grouping the menu and links can name", () => {
    expect(parseTaskGroup("tracker")).toEqual(["tracker"]);
    expect(parseTaskGroup("status+tracker")).toEqual(["status", "tracker"]);
    expect(canSubGroup("status", "tracker")).toBe(true);
  });

  it("makes a group per tracker, codecast first, then the shared provider order", () => {
    const result = groups([lin(), task(), gh(), task(), lin()]);
    expect(result.map((g) => `${g.label} (${g.items.length})`)).toEqual(["codecast (2)", "GitHub (1)", "Linear (2)"]);
  });

  it("draws each group's tracker mark in its header", () => {
    const [own, hub] = groups([task(), gh()]);
    expect(renderToStaticMarkup(own.icon)).toContain('data-tracker="codecast"');
    expect(renderToStaticMarkup(hub.icon)).toContain('data-tracker="github"');
  });

  it("combines with another axis", () => {
    const result = groups([task(), gh()], "status+tracker");
    expect(result.map((g) => g.label)).toEqual(["Open · codecast", "Open · GitHub"]);
  });

  it("refuses a drop onto another tracker's group, and a same-group drop is a no-op", () => {
    const rows = [task(), gh()];
    const [own, hub] = groups(rows);
    expect(taskGroupDropUpdates("tracker", hub.key, rows[0], ctx)).toBeNull();
    expect(taskGroupDropUpdates("tracker", own.key, rows[0], ctx)).toEqual({});
  });
});
