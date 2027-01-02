import { describe, expect, test } from "bun:test";
import { machineAttention } from "../machineAttention";

const machine = (over: Record<string, unknown> = {}): any => ({ device_id: "d", label: "Linux - box", platform: "linux", is_remote: true, online: true, last_seen: 1, local_project_roots: [], ...over });
const texts = (d: any) => machineAttention(d).map((a) => a.text);

describe("machineAttention", () => {
  test("a healthy machine says nothing, and neither does one with a small freeze", () => {
    expect(texts(machine({ git_plane: [{ root: "/home/u/src/app", origin_ok: true }] }))).toEqual([]);
    expect(texts(machine({ loop_freeze_1h_ms: 4_000 }))).toEqual([]);
  });

  test("names every repo the machine cannot fetch, online or asleep", () => {
    const git_plane = [{ root: "/home/u/src/app", origin_ok: false, needs_access: true }, { root: "/home/u/src/ok", origin_ok: true }, { root: "/home/u/src/site/", origin_ok: false, needs_access: true }];
    expect(texts(machine({ git_plane }))).toEqual(["Needs access to app, site"]);
    expect(texts(machine({ git_plane, online: false }))).toEqual(["Needs access to app, site"]);
  });

  test("a daemon frozen past the hourly budget says so while it is online", () => {
    expect(texts(machine({ loop_freeze_1h_ms: 900_000 }))).toEqual(["frozen 900s/h"]);
    expect(texts(machine({ loop_freeze_1h_ms: 900_000, online: false }))).toEqual([]);
  });

  test("a machine whose gh is signed out, or cannot read a repository, says so while its report is fresh", () => {
    const at = Date.now();
    expect(texts(machine({ gh_watch: { problem: "signed_out", at } }))).toEqual(["gh is signed out"]);
    expect(texts(machine({ gh_watch: { problem: "no_access", repos: ["acme/plans", "acme/web"], at } }))).toEqual(["gh has no access to acme/plans, acme/web"]);
    expect(texts(machine({ gh_watch: { problem: "signed_out", at: at - 31 * 60_000 } }))).toEqual([]);
    expect(texts(machine({ online: false, gh_watch: { problem: "signed_out", at } }))).toEqual(["gh is signed out"]);
  });
});
