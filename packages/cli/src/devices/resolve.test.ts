import { describe, expect, test } from "bun:test";
import { matchDevices, pickDevice } from "./resolve";

const roster = [
  { device_id: "9ab211680798bb4d", label: "Acme AWS 128GB", hostname: "acme-shared", platform: "linux", online: true },
  { device_id: "0c621d6e4176bed7", label: "macOS - Mac-mini", hostname: "Mac-mini", platform: "darwin", online: true },
  { device_id: "6ebf36a73ebbd46f", label: "macOS - Mac-mini 2", hostname: "Mac-mini", platform: "darwin", online: false },
  { device_id: "28d80e225ed21f45", label: "Linux - ip-172-31-40-243", platform: "linux", is_remote: true, online: true },
];

describe("naming a machine", () => {
  test("an id prefix, a label or a hostname fragment each name one machine", () => {
    expect(matchDevices(roster, "9ab2").map((d) => d.device_id)).toEqual(["9ab211680798bb4d"]);
    expect(matchDevices(roster, "acme aws").map((d) => d.device_id)).toEqual(["9ab211680798bb4d"]);
    expect(matchDevices(roster, "acme-shared").map((d) => d.device_id)).toEqual(["9ab211680798bb4d"]);
    expect(matchDevices(roster, "cloud").map((d) => d.device_id)).toEqual(["28d80e225ed21f45"]);
  });

  test("an exact label wins over a longer label that contains it", () => {
    expect(matchDevices(roster, "macOS - Mac-mini").map((d) => d.device_id)).toEqual(["0c621d6e4176bed7"]);
  });

  test("the name a person set, and the name the list prints, each name the machine", () => {
    const named = roster.map((d) => d.device_id === "28d80e225ed21f45" ? { ...d, display_name: "Work box" } : d);
    expect(matchDevices(named, "Work box").map((d) => d.device_id)).toEqual(["28d80e225ed21f45"]);
    expect(matchDevices(named, "work").map((d) => d.device_id)).toEqual(["28d80e225ed21f45"]);
  });

  test("a cloud host answers to its instance name after a person renames it", () => {
    const named = roster.map((d) => d.device_id === "28d80e225ed21f45" ? { ...d, display_name: "Codecast Worker 6", cloud_host: { name: "pl1327-a" } } : d);
    expect(matchDevices(named, "pl1327-a").map((d) => d.device_id)).toEqual(["28d80e225ed21f45"]);
  });

  test("part of an instance name finds a host nobody renamed", () => {
    const named = roster.map((d) => d.device_id === "28d80e225ed21f45" ? { ...d, display_name: undefined, cloud_host: { name: "acme-line-1" } } : d);
    expect(matchDevices(named, "line-1").map((d) => d.device_id)).toEqual(["28d80e225ed21f45"]);
  });

  test("an exact shown name wins over a longer one that contains it", () => {
    expect(matchDevices(roster, "Mac-mini").map((d) => d.device_id)).toEqual(["0c621d6e4176bed7"]);
  });

  test("an ambiguous name lists the candidates instead of guessing", () => {
    const r = pickDevice(roster, "mini");
    expect("error" in r && r.error.split("\n")).toEqual([
      'device "mini" matches 2 machines; be more specific:',
      "  0c621d6e  Mac-mini",
      "  6ebf36a7  Mac-mini 2  offline",
    ]);
  });
});
