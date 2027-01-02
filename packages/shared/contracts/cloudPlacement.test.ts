import { describe, expect, test } from "bun:test";
import { cloudHostRetired, cloudPlacementFor, deviceLacksPath, deviceWakesOnUse, isBusyReservation, isCiReservation, isConditionReservation, isRecordsReservation, pathUnderRoot, platformCanOpenPath } from "./cloudPlacement";

const host = { platform: "linux", local_project_roots: ["/home/ubuntu/work/codecast"] };
const mac = { platform: "darwin", local_project_roots: ["/Users/me/src/app"] };
const linuxLaptop = { platform: "linux", local_project_roots: ["/home/me/code/app"] };

describe("cloudPlacementFor — one verdict for the web and the server", () => {
  test("a laptop folder on a Linux host parks (the laptop prepares the host)", () => {
    expect(cloudPlacementFor({ target: host, locals: [mac], paths: ["/Users/me/src/app"] })).toBe("park");
  });

  test("a worktree under the host's own roots is native", () => {
    expect(cloudPlacementFor({
      target: host, locals: [mac], paths: ["/home/ubuntu/work/codecast/.codecast/worktrees/x"],
    })).toBe("native");
    expect(cloudPlacementFor({ target: host, locals: [mac], paths: ["/home/ubuntu/work/codecast"] })).toBe("native");
  });

  test("a /home path that no Mac-only laptop could open is native even without host roots", () => {
    expect(cloudPlacementFor({ target: { platform: "linux" }, locals: [mac], paths: ["/home/ubuntu/work/x"] })).toBe("native");
  });

  test("a path nobody covers with a Linux laptop around is ambiguous", () => {
    expect(cloudPlacementFor({ target: host, locals: [linuxLaptop, mac], paths: ["/opt/thing"] })).toBe("ambiguous");
  });

  test("a path under a local root parks, even when the host could open it", () => {
    expect(cloudPlacementFor({ target: host, locals: [linuxLaptop], paths: ["/home/me/code/app/sub"] })).toBe("park");
  });

  test("no paths is ambiguous — a pathless eager row carries no evidence", () => {
    expect(cloudPlacementFor({ target: host, locals: [mac], paths: [] })).toBe("ambiguous");
    expect(cloudPlacementFor({ target: host, locals: [mac], paths: [null, undefined, ""] })).toBe("ambiguous");
  });

  test("with no local device only a host-root path is native; anything else parks or stays ambiguous", () => {
    expect(cloudPlacementFor({ target: host, locals: [], paths: ["/home/ubuntu/work/codecast/pkg"] })).toBe("native");
    expect(cloudPlacementFor({ target: host, locals: [], paths: ["/Users/me/src/app"] })).toBe("park");
    expect(cloudPlacementFor({ target: host, locals: [], paths: ["/opt/thing"] })).toBe("ambiguous");
  });

  test("the host root wins over a local root when both cover a path", () => {
    expect(cloudPlacementFor({
      target: { platform: "linux", local_project_roots: ["/home/me/code/app"] },
      locals: [linuxLaptop], paths: ["/home/me/code/app"],
    })).toBe("native");
  });

  test("git root and project path are both evidence", () => {
    expect(cloudPlacementFor({ target: host, locals: [mac], paths: ["/Users/me/src/app", "/Users/me/src/app/pkg"] })).toBe("park");
  });
});

describe("deviceWakesOnUse — the cloud Linux class", () => {
  test("true for remote Linux and Mac boxes", () => {
    expect(deviceWakesOnUse({ is_remote: true, platform: "linux" })).toBe(true);
    expect(deviceWakesOnUse({ is_remote: true, platform: "darwin" })).toBe(true);
    expect(deviceWakesOnUse({ is_remote: false, platform: "linux" })).toBe(false);
    expect(deviceWakesOnUse({ platform: "linux" })).toBe(false);
    expect(deviceWakesOnUse({ is_remote: true })).toBe(false);
  });
});

describe("path helpers", () => {
  test("pathUnderRoot is prefix-by-segment", () => {
    expect(pathUnderRoot("/a/b", "/a")).toBe(true);
    expect(pathUnderRoot("/a/b", "/a/")).toBe(true);
    expect(pathUnderRoot("/ab", "/a")).toBe(false);
    expect(pathUnderRoot("/a", "/a")).toBe(true);
  });
  test("platformCanOpenPath refuses only provably foreign namespaces", () => {
    expect(platformCanOpenPath("linux", "/Users/me")).toBe(false);
    expect(platformCanOpenPath("darwin", "/home/me")).toBe(false);
    expect(platformCanOpenPath("darwin", "/opt/x")).toBe(true);
    expect(platformCanOpenPath(undefined, "/Users/me")).toBe(true);
    expect(platformCanOpenPath("win32", "C:\\x")).toBe(true);
    expect(platformCanOpenPath("win32", "/home/x")).toBe(false);
  });
});

describe("deviceLacksPath: only what a machine's projects prove", () => {
  test("a folder in another home is lacking; its own home, no projects, or a path outside any home is not", () => {
    const d = { local_project_roots: ["/Users/me/src/app"] };
    expect(deviceLacksPath(d, ["/Users/other/src/app"])).toBe(true);
    expect(deviceLacksPath(d, ["/Users/me/src/new"])).toBe(false);
    expect(deviceLacksPath(d, ["/opt/app"])).toBe(false);
    expect(deviceLacksPath(d, [])).toBe(false);
    expect(deviceLacksPath({ local_project_roots: [] }, ["/Users/other/src/app"])).toBe(false);
    expect(deviceLacksPath({}, ["/Users/other/src/app"])).toBe(false);
  });
});

describe("cloudHostRetired — gone, not asleep", () => {
  const H = 60 * 60 * 1000;
  const host = (at: number | null, extra: Record<string, unknown> = {}) => ({
    is_remote: true, platform: "linux", online: false,
    ...(at === null ? {} : { cloud_host: { managed_by: "laptop", state: "stopped", at } }),
    ...extra,
  });

  test("a host its laptop still reports on is asleep", () => {
    const a = host(10 * H), b = host(10 * H);
    expect(cloudHostRetired(a, [a, b])).toBe(false);
  });

  test("a host the laptop stopped reporting while reporting on another is gone", () => {
    const dead = host(1 * H), live = host(10 * H);
    expect(cloudHostRetired(dead, [dead, live])).toBe(true);
    expect(cloudHostRetired(live, [dead, live])).toBe(false);
  });

  test("another laptop's reports say nothing about this host", () => {
    const mine = host(1 * H), theirs = host(10 * H, { cloud_host: { managed_by: "other", state: "running", at: 10 * H } });
    expect(cloudHostRetired(mine, [mine, theirs])).toBe(false);
  });

  test("missing is gone; online never is; a lone unreported host is asleep", () => {
    const missing = host(10 * H, { cloud_host: { managed_by: "laptop", state: "missing", at: 10 * H } });
    expect(cloudHostRetired(missing, [missing])).toBe(true);
    const unreported = host(null), live = host(10 * H);
    expect(cloudHostRetired(unreported, [unreported, live])).toBe(true);
    expect(cloudHostRetired(unreported, [unreported])).toBe(false);
    expect(cloudHostRetired({ ...unreported, online: true }, [unreported, live])).toBe(false);
  });
});

describe("isCiReservation", () => {
  test("a reservation whose purpose starts ci: marks a CI machine, whatever its case or leading space", () => {
    expect(isCiReservation({ reserved_for: "ci: codecast-sh/codecast pool (pl-1157)" })).toBe(true);
    expect(isCiReservation({ reserved_for: "  CI:union" })).toBe(true);
  });
  test("no reservation, another purpose, or ci in the middle is not one", () => {
    for (const reserved_for of [undefined, null, "", "evals", "union ci box", "cinema"]) expect(isCiReservation({ reserved_for })).toBe(false);
    expect(isCiReservation(null)).toBe(false);
    expect(isCiReservation(undefined)).toBe(false);
  });
});

test("a reservation that says only what state the machine is in is a condition; a job, its records or off is not", () => {
  for (const reserved_for of ["short of memory, new runs elsewhere", "short of disk, new runs and checkouts elsewhere (Union Line 1)", "low disk: no new work until its disk is enlarged", "Low on memory", "out of disk", "load too high, new runs elsewhere until it is under 24", "its Claude account is used up"]) expect(isConditionReservation({ reserved_for })).toBe(true);
  for (const reserved_for of [undefined, null, "", "records: short of disk", "off: out of disk", "ci: low disk", "low disk tests", "paid tests until Jan 2", "short of hands", "nora, named work only"]) expect(isConditionReservation({ reserved_for })).toBe(false);
});

test("a reservation that says only that the machine is overloaded is a busy one; a job, or another shortage, is not", () => {
  for (const reserved_for of ["load too high, new runs elsewhere until it is under 40", " Busy", "overloaded: tests", "its Claude account is used up, new runs elsewhere", "Codex usage is spent"]) expect(isBusyReservation({ reserved_for })).toBe(true);
  for (const reserved_for of [undefined, null, "", "load tests", "loader builds", "business", "short of memory, new runs elsewhere", "records: load", "records: its Claude account is used up", "needs-claude-login", "Claude account tests"]) expect(isBusyReservation({ reserved_for })).toBe(false);
});

describe("isRecordsReservation", () => {
  test("a reservation whose purpose starts with records marks a machine kept for its records", () => {
    for (const reserved_for of ["records, until further notice", "  Records", "records"]) expect(isRecordsReservation({ reserved_for })).toBe(true);
  });
  test("no reservation, another purpose, or records in the middle is not one", () => {
    for (const reserved_for of [undefined, null, "", "build line", "ci: records", "keep records"]) expect(isRecordsReservation({ reserved_for })).toBe(false);
    expect(isRecordsReservation(null)).toBe(false);
  });
});
