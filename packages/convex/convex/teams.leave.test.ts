import { describe, expect, test } from "bun:test";
import { leaveRefusal } from "./teams";

const ANA = "ana";
const BEN = "ben";
const ANCHOR = "anchor-bot";

const row = (user_id: string, role: "member" | "admin") => ({ user_id, role });

describe("leaveRefusal: who may leave a team on their own", () => {
  test("a member leaves a team that keeps an admin", () => {
    expect(leaveRefusal(ANA, [row(ANA, "member"), row(BEN, "admin")], [{}, {}])).toBeNull();
  });

  test("an admin leaves when another admin stays", () => {
    expect(leaveRefusal(ANA, [row(ANA, "admin"), row(BEN, "admin")], [{}, {}])).toBeNull();
  });

  test("the only admin is asked to hand the role on first", () => {
    expect(leaveRefusal(ANA, [row(ANA, "admin"), row(BEN, "member")], [{}, {}])).toMatch(/only admin/);
  });

  test("the last person is pointed at deleting the team", () => {
    expect(leaveRefusal(ANA, [row(ANA, "admin")], [{}])).toMatch(/only member/);
  });

  test("a role bot does not count as someone left behind", () => {
    const memberships = [row(ANA, "admin"), row(ANCHOR, "admin")];
    expect(leaveRefusal(ANA, memberships, [{}, { is_bot: true, bot_kind: "anchor" }])).toMatch(/only member/);
  });

  test("someone who isn't a member can't leave", () => {
    expect(leaveRefusal(ANA, [row(BEN, "admin")], [{}])).toMatch(/not a member/);
  });
});
