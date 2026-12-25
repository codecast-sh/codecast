import { describe, expect, test } from "bun:test";
import { deviceListView } from "./listView";

const NOW = Date.UTC(2026, 11, 16);
const DAY = 24 * 60 * 60 * 1000;
const mini = (id: string, online: boolean, ageDays = 0) =>
  ({ device_id: id, label: "macOS - Mac-mini", hostname: "Mac-mini", platform: "darwin", is_remote: false, online, last_seen: NOW - ageDays * DAY });

describe("cast devices list", () => {
  test("a team machine offline for months stays out, and the count of hidden rows says so", () => {
    const view = deviceListView([], [mini("6ebf36a73ebbd46f", true), mini("965fa002dd353cd5", false, 101)], { now: NOW });
    expect(view.team.map((d) => d.device_id)).toEqual(["6ebf36a73ebbd46f"]);
    expect(view.hiddenTeam).toBe(1);
    expect(view.names.get("6ebf36a73ebbd46f")).toEqual({ name: "Mac-mini" });
  });

  test("--all lists it, and two rows with the same name and hostname read apart by a short machine id", () => {
    const view = deviceListView([], [mini("6ebf36a73ebbd46f", true), mini("965fa002dd353cd5", false, 101)], { all: true, now: NOW });
    expect(view.hiddenTeam).toBe(0);
    expect(view.names.get("6ebf36a73ebbd46f")).toEqual({ name: "Mac-mini", host: "6ebf36" });
    expect(view.names.get("965fa002dd353cd5")).toEqual({ name: "Mac-mini", host: "965fa0" });
  });

  test("a team's dedicated worker is in service, so it lists and is not counted as hidden", () => {
    const worker = { ...mini("cccc3333", true), platform: "linux", is_remote: true, infrastructure: true };
    const view = deviceListView([], [worker, mini("bbbb2222", true)], { now: NOW });
    expect(view.team.map((d) => d.device_id)).toEqual(["cccc3333", "bbbb2222"]);
    expect(view.hiddenTeam).toBe(0);
  });

  test("a team machine asleep overnight still lists; your own machines are never hidden", () => {
    const own = [mini("aaaa1111", false, 40)];
    const view = deviceListView(own, [mini("bbbb2222", false, 0.5)], { now: NOW });
    expect(view.team.map((d) => d.device_id)).toEqual(["bbbb2222"]);
    expect(view.names.get("aaaa1111")).toEqual({ name: "Mac-mini", host: "aaaa11" });
  });
});
