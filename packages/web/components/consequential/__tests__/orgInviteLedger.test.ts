import { expect, test } from "bun:test";
import { orgInviteLedger } from "../orgInviteLedger";
import { assertGlance } from "./glance";

test("the review of an organization invite names the team, who is emailed, the role and what it reads", () => {
  const l = orgInviteLedger({ org: "acme", team: "Rockets" });
  expect(l.subject).toBe("Rockets");
  const row = (k: string) => l.rows.find((r) => r.k === k)?.v;
  expect(row("Emails")).toContain("acme");
  expect(row("Join as")).toBe("Member");
  expect(row("Can read")).toContain("sessions");
  expect(l.confirm).toBe("Send invites");
  assertGlance(l);
});
