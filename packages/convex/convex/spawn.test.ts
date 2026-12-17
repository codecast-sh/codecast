import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { resolveSpawnParent } from "./spawn";
import { resolveDeviceSelector } from "./lib/deviceSelector";

const devices = [
  { device_id: "dev-laptop-1", label: "Nose" },
  { device_id: "dev-remote-2", label: "mac mini" },
  { device_id: "dev-bare-3" },
];

describe("resolveDeviceSelector — cast spawn --device", () => {
  test("matches a device_id exactly", () => {
    expect(resolveDeviceSelector(devices, "dev-remote-2")).toBe("dev-remote-2");
  });

  test("matches a label case-insensitively", () => {
    expect(resolveDeviceSelector(devices, "nose")).toBe("dev-laptop-1");
    expect(resolveDeviceSelector(devices, "Mac Mini")).toBe("dev-remote-2");
  });

  test("the display names the UI shows resolve too", () => {
    const withHost = [
      ...devices,
      { device_id: "dev-host-4", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true },
      { device_id: "dev-mini-5", label: "macOS - InterGalactic", platform: "darwin", is_remote: true },
    ];
    expect(resolveDeviceSelector(withHost, "cloud linux")).toBe("dev-host-4");
    expect(resolveDeviceSelector(withHost, "Cloud Linux")).toBe("dev-host-4");
    expect(resolveDeviceSelector(withHost, "InterGalactic")).toBe("dev-mini-5");
    // The stored label still resolves as before.
    expect(resolveDeviceSelector(withHost, "linux - ip-172-31-40-243")).toBe("dev-host-4");
    expect(resolveDeviceSelector(withHost, "macOS - InterGalactic")).toBe("dev-mini-5");
  });

  test("a name a person set is the name the machine answers to", () => {
    const named = [{ device_id: "dev-host-4", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true, display_name: "Work box" }];
    expect(resolveDeviceSelector(named, "Work box")).toBe("dev-host-4");
    expect(resolveDeviceSelector(named, "work box")).toBe("dev-host-4");
    expect(resolveDeviceSelector(named, "linux - ip-172-31-40-243")).toBe("dev-host-4");
    expect(() => resolveDeviceSelector(named, "Cloud Linux")).toThrow('Unknown device "Cloud Linux"');
  });

  test("a stored label wins over another machine's chosen name", () => {
    const shadowed = [
      { device_id: "dev-laptop-1", label: "Work box", platform: "darwin" },
      { device_id: "dev-host-4", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true, display_name: "Work box" },
    ];
    expect(resolveDeviceSelector(shadowed, "Work box")).toBe("dev-laptop-1");
  });

  test("a stored label wins over another machine's display name", () => {
    const collision = [
      { device_id: "dev-host-4", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true },
      { device_id: "dev-laptop-1", label: "Cloud Linux", platform: "darwin", is_remote: false },
    ];
    expect(resolveDeviceSelector(collision, "cloud linux")).toBe("dev-laptop-1");
  });

  test("a display name never resolves to a team agent box, and a box still resolves by id/label", () => {
    const mine = [{ device_id: "dev-laptop-1", label: "Nose", platform: "darwin", is_remote: false }];
    const boxes = [{ device_id: "dev-box-9", label: "Linux - ip-10-0-0-9", platform: "linux", is_remote: true }];
    expect(() => resolveDeviceSelector(mine, "Cloud Linux", boxes)).toThrow('Unknown device "Cloud Linux"');
    expect(resolveDeviceSelector(mine, "dev-box-9", boxes)).toBe("dev-box-9");
    expect(resolveDeviceSelector(mine, "linux - ip-10-0-0-9", boxes)).toBe("dev-box-9");
    // With a host of their own the name resolves to THAT one, box or no box.
    const withHost = [...mine, { device_id: "dev-host-4", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true }];
    expect(resolveDeviceSelector(withHost, "Cloud Linux", boxes)).toBe("dev-host-4");
  });

  test("a display name shared by two of the user's devices is ambiguous and names the ids", () => {
    const twoHosts = [
      { device_id: "dev-host-4", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true },
      { device_id: "dev-host-5", label: "Linux - ip-172-31-40-244", platform: "linux", is_remote: true },
    ];
    expect(() => resolveDeviceSelector(twoHosts, "Cloud Linux")).toThrow('"Cloud Linux" names 2 of your devices — use the device id: dev-host-4, dev-host-5');
    expect(resolveDeviceSelector(twoHosts, "dev-host-5")).toBe("dev-host-5");
  });

  // A machine that re-registers leaves its old device rows behind under the
  // same name. Those must not make the name of the one live machine ambiguous.
  const hosts = (...ages: number[]) => ages.map((age, i) => ({
    device_id: `dev-row-${i}`, label: "Linux - buildbox", platform: "linux", last_seen: Date.now() - age,
  }));
  const HOUR = 60 * 60 * 1000;

  test("a shared name resolves to the one device that is online", () => {
    expect(resolveDeviceSelector(hosts(48 * HOUR, 0, 3 * HOUR), "buildbox")).toBe("dev-row-1");
    const chosen = hosts(48 * HOUR, 0).map((d) => ({ ...d, display_name: "Work box" }));
    expect(resolveDeviceSelector(chosen, "work box")).toBe("dev-row-1");
  });

  test("a shared name stays ambiguous with two devices online, or none", () => {
    for (const rows of [hosts(0, 0), hosts(48 * HOUR, 3 * HOUR)]) {
      expect(() => resolveDeviceSelector(rows, "buildbox")).toThrow('"buildbox" names 2 of your devices — use the device id: dev-row-0, dev-row-1');
    }
  });

  test("a sleeping cloud host that can be woken still counts against an online one", () => {
    const report = { managed_by: "dev-laptop-1", state: "stopped", at: Date.now() };
    const rows = hosts(0, 48 * HOUR).map((d) => ({ ...d, is_remote: true, cloud_host: report }));
    expect(() => resolveDeviceSelector(rows, "Cloud Linux")).toThrow('"Cloud Linux" names 2 of your devices');
    const terminated = [rows[0], { ...rows[1], cloud_host: { ...report, state: "missing" } }];
    expect(resolveDeviceSelector(terminated, "Cloud Linux")).toBe("dev-row-0");
  });

  // cast devices ls prints a team box by its hostname ("Mac-mini · bot Aivery");
  // spawn --device has to take that name, while a generic "Cloud Linux" still
  // never lands on a teammate's box.
  test("a team box resolves by the name of its own that cast devices ls prints", () => {
    const mine = [{ device_id: "dev-laptop-1", label: "macOS - MacBook-Pro-182", platform: "darwin" }];
    const boxes = [
      { device_id: "6ebf36a7-box", label: "macOS - Mac-mini", platform: "darwin", is_remote: true },
      { device_id: "dev-box-9", label: "Linux - ip-10-0-0-9", platform: "linux", is_remote: true },
      { device_id: "dev-box-10", label: "Linux - ip-10-0-0-10", platform: "linux", is_remote: true, cloud_host: { name: "union-line-1", managed_by: "x", state: "running", at: 0 } },
    ];
    expect(resolveDeviceSelector(mine, "Mac-mini", boxes)).toBe("6ebf36a7-box");
    expect(resolveDeviceSelector(mine, "mac-mini", boxes)).toBe("6ebf36a7-box");
    expect(resolveDeviceSelector(mine, "union-line-1", boxes)).toBe("dev-box-10");
    // The name it is shown by, with the domain suffix the list drops.
    const internal = [{ device_id: "dev-box-11", label: "macOS - mini.corp.internal", platform: "darwin", is_remote: true }];
    expect(resolveDeviceSelector(mine, "mini", internal)).toBe("dev-box-11");
    expect(() => resolveDeviceSelector(mine, "Cloud Linux", boxes)).toThrow('Unknown device "Cloud Linux"');
    // The user's own machine of that name still wins.
    const ownMini = [...mine, { device_id: "dev-mini-5", label: "macOS - Mac-mini", platform: "darwin" }];
    expect(resolveDeviceSelector(ownMini, "Mac-mini", boxes)).toBe("dev-mini-5");
  });

  test("a device_id wins over another machine's identical label", () => {
    const shadowed = [
      { device_id: "dev-bare-3", label: "workhorse" },
      { device_id: "dev-laptop-1", label: "dev-bare-3" },
    ];
    expect(resolveDeviceSelector(shadowed, "dev-bare-3")).toBe("dev-bare-3");
  });

  test("unknown value throws and names the devices the user has", () => {
    expect(() => resolveDeviceSelector(devices, "noze")).toThrow(
      'Unknown device "noze". Your devices: Nose (dev-lapt), mac mini (dev-remo), dev-bare-3 (dev-bare)',
    );
  });

  // The CLI prints a device as the first eight characters of its id (cast
  // devices ls, the pickDevice candidates), and migrate --to and trigger
  // --device take that; spawn --device has to take what the CLI printed.
  test("a unique device id prefix of eight or more characters resolves", () => {
    const rows = [
      { device_id: "a1b2c3d4-0000-4000-8000-000000000001", label: "Linux - build-1" },
      { device_id: "e5f6a7b8-0000-4000-8000-000000000002", label: "Linux - build-2" },
    ];
    expect(resolveDeviceSelector(rows, "a1b2c3d4")).toBe("a1b2c3d4-0000-4000-8000-000000000001");
    expect(resolveDeviceSelector(rows, "E5F6A7B8-0000")).toBe("e5f6a7b8-0000-4000-8000-000000000002");
    // A team box resolves by id, so it resolves by its printed id too.
    const boxes = [{ device_id: "c9d0e1f2-0000-4000-8000-000000000003", label: "Linux - box" }];
    expect(resolveDeviceSelector(rows, "c9d0e1f2", boxes)).toBe("c9d0e1f2-0000-4000-8000-000000000003");
  });

  test("a prefix shorter than the printed id stays unknown, so a typo never picks a machine", () => {
    const rows = [{ device_id: "a1b2c3d4-0000-4000-8000-000000000001", label: "Linux - build-1" }];
    expect(() => resolveDeviceSelector(rows, "a1b2c3")).toThrow('Unknown device "a1b2c3"');
  });

  test("an id prefix two devices share is ambiguous and names the ids", () => {
    const rows = [
      { device_id: "a1b2c3d4-0000-4000-8000-000000000001", label: "Linux - build-1" },
      { device_id: "a1b2c3d4-0000-4000-8000-000000000002", label: "Linux - build-2" },
    ];
    expect(() => resolveDeviceSelector(rows, "a1b2c3d4")).toThrow(
      '"a1b2c3d4" names 2 of your devices — use the device id: a1b2c3d4-0000-4000-8000-000000000001, a1b2c3d4-0000-4000-8000-000000000002',
    );
  });

  test("a label or a name wins over another machine's id prefix", () => {
    const rows = [
      { device_id: "a1b2c3d4-0000-4000-8000-000000000001", label: "Linux - build-1" },
      { device_id: "e5f6a7b8-0000-4000-8000-000000000002", label: "a1b2c3d4" },
    ];
    expect(resolveDeviceSelector(rows, "a1b2c3d4")).toBe("e5f6a7b8-0000-4000-8000-000000000002");
  });

  test("no registered devices still gives an actionable message", () => {
    expect(() => resolveDeviceSelector([], "nose")).toThrow("(none registered)");
  });
});

// resolveSpawnParent — cast spawn --subagent. The contract: the parent must be
// one of the caller's own sessions, both link fields come back together
// (parent_conversation_id nests the row, is_subagent makes it self-identify on
// every emission path), and an unresolved ref throws rather than silently
// producing a first-class inbox card.
describe("resolveSpawnParent — cast spawn --subagent", () => {
  const OWNER = "u_owner";
  const OTHER = "u_other";
  const PARENT = {
    _id: "conv-parent-1",
    user_id: OWNER,
    session_id: "11111111-2222-3333-4444-555555555555",
    short_id: "conv-pa",
  };
  const FOREIGN = {
    _id: "conv-foreign-1",
    user_id: OTHER,
    session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    short_id: "conv-fo",
  };

  const ctx = () =>
    ({ db: makeFakeDb({ conversations: [PARENT, FOREIGN], managed_sessions: [] }) }) as any;

  test("resolves the caller's session by its session UUID (detectCurrentSessionId shape)", async () => {
    expect(await resolveSpawnParent(ctx(), OWNER as any, PARENT.session_id)).toEqual({
      parent_conversation_id: PARENT._id as any,
      is_subagent: true,
    });
  });

  test("resolves by short_id", async () => {
    expect(await resolveSpawnParent(ctx(), OWNER as any, PARENT.short_id)).toEqual({
      parent_conversation_id: PARENT._id as any,
      is_subagent: true,
    });
  });

  test("another user's session is not a valid parent", async () => {
    await expect(resolveSpawnParent(ctx(), OWNER as any, FOREIGN.session_id)).rejects.toThrow(
      "not found among your sessions",
    );
  });

  test("an unknown ref throws instead of falling back to a first-class spawn", async () => {
    await expect(resolveSpawnParent(ctx(), OWNER as any, "nope-nope")).rejects.toThrow(
      'Parent session "nope-nope" not found',
    );
  });
});
