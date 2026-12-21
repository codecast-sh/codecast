import { describe, expect, test } from "bun:test";
import { githubConnectLedger } from "../githubConnectLedger";
import { assertGlance } from "./glance";

describe("githubConnectLedger", () => {
  test("names what it hands over, who it is for and how to undo it", () => {
    const l = githubConnectLedger({ login: "ada", need: "repo" });
    expect(l.subject).toBe("@ada");
    expect(l.shift).toEqual(["Profile only", "Repos and orgs"]);
    expect(l.rows.find((r) => r.k === "Repositories")).toEqual({ k: "Repositories", v: "Read and write, public and private", tone: "warn" });
    expect(l.rows.find((r) => r.k === "Undo")?.v).toBe("Disconnect, or revoke on GitHub");
    expect(l.confirm).toBe("Continue to GitHub");
    assertGlance(l);
  });

  test("the org step is named for what it is for", () => {
    const l = githubConnectLedger({ need: "read:org" });
    expect(l.name).toBe("Organization access");
    expect(l.subject).toBe("GitHub");
    assertGlance(l);
  });
});
