// A pull request the owner's machine watches without the App has no team, so on the card its line is the session's own
// person's alone (lib/access prStatusFor). A teammate who may read the session sees the App's lines and never this one.
import { describe, expect, test } from "bun:test";
import { prStatusFor } from "./lib/access";
import { cardStatus } from "./lib/prCardStatus";

const TEAM = "team_one" as any;
const app = (n: number): any => ({ _id: `pr_${n}`, team_id: TEAM, repository: "acme/repo", number: n, title: `App ${n}`, state: "open", created_at: n, updated_at: n, shepherd_state: "review_pending" });
const watched = (n: number, over: Record<string, any> = {}): any => ({
  _id: `w_${n}`, workspace: "user:owner", repository: "acme/private", number: n, title: `Watched ${n}`, state: "open", created_at: n, updated_at: n,
  shepherd_state: "review_pending", looked_at: 1000, problem: "signed_out", ...over,
});
const session = (lines: any[]) => ({ user_id: "owner", pr_status: cardStatus(lines, 5)! });
const reads = (team: any) => team === TEAM;
const read = (viewer: string, s: any) => prStatusFor({ db: {} }, viewer as any, s, reads);
const numbers = (line: any) => line && [line.number, ...(line.others ?? []).map((o: any) => o.number)];

describe("the card line of a watched pull request", () => {
  test("carries no team, and the watch state the chip draws", () => {
    const line = session([watched(9)]).pr_status;
    expect(line).not.toHaveProperty("team_id");
    expect(line.watch).toMatchObject({ looked_at: 1000, problem: "signed_out" });
  });

  test("the owner reads it, with its watch state", async () => {
    const line = await read("owner", session([watched(9)]));
    expect(numbers(line)).toEqual([9]);
    expect(line.watch).toMatchObject({ problem: "signed_out" });
  });

  test("a teammate who may read the session gets nothing of it", async () => {
    expect(await read("bo", session([watched(9)]))).toBeNull();
    expect(JSON.stringify(await read("bo", session([watched(9), app(1)])))).not.toContain("private");
  });

  test("beside an App line, a teammate is shown the App line alone and the owner both", async () => {
    const s = session([watched(9), app(1)]);
    expect(numbers(await read("bo", s))).toEqual([1]);
    expect(numbers(await read("owner", s))?.sort()).toEqual([1, 9]);
  });

  test("a reader of no session (a share link, nobody) gets nothing", async () => {
    expect(await prStatusFor({ db: {} }, null, session([watched(9)]) as any, reads)).toBeNull();
  });
});
