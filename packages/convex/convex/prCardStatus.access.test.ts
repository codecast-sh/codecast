// The card of a session holds every pull request it shepherds, each with its own team, and a reader is shown the ones they may
// open (lib/access prStatusFor, prStatusCargo). The card is one stored value, so nothing about who reads the session is
// decided when it is written: a change of readers, of owners or of a team needs no redraw.
import { describe, expect, test } from "bun:test";
import { prStatusCargo, prStatusFor } from "./lib/access";
import { cardStatus } from "./lib/prCardStatus";

const ONE = "team_one" as any;
const TWO = "team_two" as any;
const pr = (n: number, team: any, over: Record<string, any> = {}): any => ({
  _id: `pr_${n}`, team_id: team, repository: team === ONE ? "acme/repo" : "acme/secret-repo", number: n, title: team === ONE ? `Visible ${n}` : `Hidden ${n}`,
  state: "open", created_at: n, updated_at: n * 10, shepherd_state: "review_pending", ...over,
});
/** Team two's pull request is the newest, so it leads the card. */
const status = () => cardStatus([pr(1, ONE), pr(2, ONE), pr(3, TWO)], 5)!;
const session = (over: Record<string, any> = {}) => ({ user_id: "owner", pr_status: status(), ...over });
const reads = (teams: string[]) => (team: any) => teams.includes(String(team));
const read = (viewer: string, teams: string[], s = session()) => prStatusFor({ db: {} }, viewer as any, s as any, reads(teams));
const numbers = (line: any) => line && [line.number, ...(line.others ?? []).map((o: any) => o.number)];

describe("the card, per reader", () => {
  test("every line on the card carries its own team", () => {
    const card = status();
    expect(card.team_id).toBe(TWO);
    expect(card.others!.map((o) => String(o.team_id))).toEqual([ONE, ONE]);
  });

  test("a reader of team one is shown team one's pull requests, the first of them as the card's own", async () => {
    const line = await read("bo", [ONE]);
    expect(numbers(line)).toEqual([2, 1]);
    expect(JSON.stringify(line)).not.toContain("secret");
    expect(line).not.toHaveProperty("team_id");
    expect(line!.others![0]).not.toHaveProperty("team_id");
    expect(line!.at).toBe(5);
  });

  test("a reader of both teams gets all of it, the leading one as it stands", async () => {
    expect(numbers(await read("ann", [ONE, TWO]))).toEqual([3, 2, 1]);
  });

  test("a reader of team two alone gets one line and no others", async () => {
    const line = await read("cy", [TWO]);
    expect(numbers(line)).toEqual([3]);
    expect(line).not.toHaveProperty("others");
  });

  test("a reader of neither team, or nobody, gets nothing", async () => {
    expect(await read("dee", [])).toBeNull();
    expect(await prStatusFor({ db: {} }, null, session() as any, reads([ONE, TWO]))).toBeNull();
  });

  test("a line written before it held its team is the session's own person's alone, the others of a newer card stay by their teams", async () => {
    const old = session({ pr_status: { ...status(), team_id: undefined, others: status().others!.map(({ team_id: _t, ...o }) => o) } });
    expect(await read("bo", [ONE, TWO], old)).toBeNull();
    expect(numbers(await read("owner", [], old))).toEqual([3, 2, 1]);
    const half = session({ pr_status: { ...status(), team_id: undefined } });
    expect(numbers(await read("bo", [ONE], half))).toEqual([2, 1]);
  });

  test("a session private to its owner shows the owner what the owner may open, as it does anyone", async () => {
    expect(numbers(await read("owner", [ONE, TWO], session({ user_id: "owner" })))).toEqual([3, 2, 1]);
    expect(numbers(await read("owner", [ONE], session({ user_id: "owner" })))).toEqual([2, 1]);
  });
});

describe("the same card in the sync log", () => {
  const cargo = (held: string[], userId = "bo") => prStatusCargo({ patch: { pr_status: status(), title: "x" } }, { userId, heldKeys: new Set(held.map((t) => `team:${t}`)) }, "owner");

  test("a reader's copy holds the lines of the teams they hold, and the rest of the change is untouched", () => {
    const shown: any = cargo([ONE]);
    expect(numbers(shown.patch.pr_status)).toEqual([2, 1]);
    expect(shown.patch.title).toBe("x");
    expect(JSON.stringify(shown)).not.toContain("secret");
  });

  test("a reader who may open none has the status they held cleared", () => {
    const shown: any = cargo([]);
    expect(shown.patch).not.toHaveProperty("pr_status");
    expect(shown.unset).toEqual(["pr_status"]);
  });
});
