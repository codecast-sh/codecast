import { describe, expect, test } from "bun:test";
import { workspaceMoveLedger } from "../workspaceMoveLedger";
import { assertGlance } from "./glance";

const personal = { teamId: null, name: "Personal", current: true };
const acme = { teamId: "t1", name: "Acme", current: false };
const beta = { teamId: "t2", name: "Beta", current: false };

describe("workspaceMoveLedger", () => {
  test("a private session into a team names the session, the team and who gains access", () => {
    const l = workspaceMoveLedger({ title: "Fix the build" }, personal, acme)!;
    expect([l.subject, l.shift, l.rows.find((r) => r.k === "Who")?.v]).toEqual(["Fix the build", ["Personal", "Acme"], "Everyone in Acme"]);
    expect(l.rows.find((r) => r.k === "Loses access")).toBeUndefined();
    assertGlance(l);
  });

  test("from one team to another also says who loses it, and a level set on the session shows", () => {
    const l = workspaceMoveLedger({ title: "Fix the build", team_visibility: "summary" }, { ...beta, current: true }, acme)!;
    expect(l.rows.find((r) => r.k === "Loses access")?.v).toBe("Beta");
    expect(l.rows.find((r) => r.k === "They get")?.v).toBe("See its title and summary");
    assertGlance(l);
    assertGlance(workspaceMoveLedger({ team_visibility: "full" }, personal, acme)!);
  });

  test("Personal, and where it already is, need no review", () => {
    expect(workspaceMoveLedger({}, { ...acme, current: true }, { ...personal, current: false })).toBeNull();
    expect(workspaceMoveLedger({}, { ...acme, current: true }, { ...acme, current: true })).toBeNull();
  });
});
