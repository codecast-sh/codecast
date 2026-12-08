import { describe, expect, test } from "bun:test";
import { teamMachineMoveLedger } from "../teamMachineMoveLedger";
import { teamMachinesOf, teamRowNames } from "../../../hooks/useTeamMachines";
import { assertGlance } from "./glance";

// Continuing a running session on a team machine hands it to that machine's
// account: the review says whose, and who can read the history.
describe("teamMachineMoveLedger", () => {
  test("a teammate's machine names whose account and who reads the history", () => {
    const l = teamMachineMoveLedger({ machine: "union-team-armen", runner: "Armen Petrosian", subject: "This session", from: "Ashot Main Mac" });
    assertGlance(l);
    const v = Object.fromEntries(l.rows.map((r) => [r.k, r.v]));
    expect(l.name).toBe("Continue on union-team-armen");
    expect(v["Runs as"]).toBe("Armen's account");
    expect(v.History).toBe("Armen can read it");
    expect(v.You).toBe("Stay an owner");
    expect(v.Here).toBe("Stops on Ashot Main Mac");
  });

  test("an agent box reads as the team's", () => {
    const l = teamMachineMoveLedger({ machine: "Mac-mini", runner: null, subject: "This session" });
    assertGlance(l);
    expect(l.rows.find((r) => r.k === "Runs as")?.v).toBe("The team's agent box");
    expect(l.rows.find((r) => r.k === "Here")?.v).toBe("Stops where it runs");
  });
});

describe("teamMachinesOf", () => {
  test("lists every team machine the composer does, cloud boxes included, never one of your own", () => {
    const boxes = [
      { device_id: "mini", is_remote: false, bot_name: "Aivery", runner_name: "Aivery" },
      { device_id: "offload", is_remote: true, bot_name: null, runner_name: "Ashot Petrosian" },
      { device_id: "mine", is_remote: false, bot_name: null, runner_name: "Me" },
    ];
    const out = teamMachinesOf(boxes, new Set(["mine"]));
    expect(out.map((d) => d.device_id)).toEqual(["mini", "offload"]);
    expect(out.every((d) => Array.isArray(d.local_project_roots))).toBe(true);
    expect(teamMachinesOf(undefined, new Set())).toEqual([]);
  });
});

describe("teamRowNames", () => {
  const mini = (id: string, online: boolean) => ({ device_id: id, label: "macOS - Mac-mini", hostname: "Mac-mini", online, is_remote: false, local_project_roots: [], bot_name: "Aivery", runner_name: "Aivery" }) as any;
  test("two agent boxes with the same name and hostname are told apart by a short machine id", () => {
    const names = teamRowNames([], [mini("6ebf36a73ebbd46f", true), mini("965fa002dd353cd5", false)]);
    expect(names.get("6ebf36a73ebbd46f")).toEqual({ name: "Mac-mini", host: "6ebf36" });
    expect(names.get("965fa002dd353cd5")).toEqual({ name: "Mac-mini", host: "965fa0" });
  });
  test("a team machine with a name of its own shows just the name", () => {
    const names = teamRowNames([], [{ ...mini("a1", true), label: "Linux - union-team-armen", hostname: "union-team-armen" }, mini("b2", true)]);
    expect(names.get("b2")).toEqual({ name: "Mac-mini" });
  });
});
