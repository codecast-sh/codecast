// The rule that a pull request's author never approves their own change compares the person answering with the
// author. The row's stored GitHub id decides who the author is: a login can be renamed or taken over, and several
// codecast accounts can carry one id or one login. Ana (id 100) renamed her account to "ana-now", and a stranger
// (id 200) took "ana".
import { describe, expect, test } from "bun:test";
import { approvalCardRefusal, settleCardApproval } from "./lib/changeApprovalRows";
import { authorFromPayloadUser } from "./lib/pullRequestAuthorFields";
import { countedWithoutRun } from "./lib/automaticReviewHold";
import { makeFakeDb } from "./testDb";

const REPO = "union-ai/union-mobile";
const REFUSED = "You opened this pull request, so your approval of it does not count";

type Row = { login: string; id?: string };
type Account = { _id: string; github_username?: string; github_id?: string; name?: string };
const ANA: Account = { _id: "u_ana", name: "Ana", github_username: "ana", github_id: "100" }; // signed in before the rename
const BO: Account = { _id: "u_bo", name: "Bo", github_username: "bo", github_id: "300" };

function world(row: Row | null, users: Account[]) {
  return makeFakeDb({
    users,
    pull_requests: row ? [{
      _id: "pr1", team_id: "team1", repository: REPO, number: 7, state: "open", title: "t", body: "", github_pr_id: 99,
      author_github_username: row.login, ...(row.id ? { author_github_id: row.id } : {}), linked_session_ids: [], created_at: 1, updated_at: 1,
    }] : [],
  });
}

/** An approving answer to a hold's card, from `userId`, who the card asked. Null when it counts. */
async function approve(db: any, userId: string) {
  const asked = db._tables.users.map((u: any) => u._id);
  const card: any = {
    approval_card: true, status: "pending", options: [{ label: "Approve merge" }, { label: "Revise" }], asked_user_ids: asked,
    approval: { asked, repository: REPO, pr_number: 7, reason: "held" },
  };
  return approvalCardRefusal({ db }, card, { kind: "user", user_id: userId as any, signed_in: true }, { status: "answered", answer_index: 0 });
}

describe("who the author is", () => {
  test("a renamed author cannot approve their own pull request", async () => {
    // The row has the login Ana has now, her user row the one she signed in with.
    expect(await approve(world({ login: "ana-now", id: "100" }, [ANA, BO]), "u_ana")).toStartWith(REFUSED);
  });

  test("the former owner of the login can approve the stranger's pull request", async () => {
    expect(await approve(world({ login: "ana", id: "200" }, [ANA, BO]), "u_ana")).toBeNull();
  });

  test("a user with the row's login and no stored id counts as the author", async () => {
    const old = { _id: "u_old", name: "Old", github_username: "ana" };
    expect(await approve(world({ login: "ana", id: "200" }, [old, BO]), "u_old")).toStartWith(REFUSED);
  });

  test("an author with no stored id stays the author when a webhook moves the row to their new login", async () => {
    const db = world({ login: "ana" }, [{ _id: "u_old", name: "Ana", github_username: "ana" }, BO]);
    expect(await approve(db, "u_old")).toStartWith(REFUSED);
    await db.patch("pr1", authorFromPayloadUser({ login: "ana-now", id: 100 }));
    expect(await approve(db, "u_old")).toStartWith(REFUSED);
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("a user with no GitHub account can approve", async () => {
    expect(await approve(world({ login: "ana-now", id: "100" }, [ANA, { _id: "u_cy", name: "Cy" }]), "u_cy")).toBeNull();
  });

  test("a row without an id goes by the login, as before", async () => {
    const db = world({ login: "ana" }, [ANA, BO]);
    expect(await approve(db, "u_ana")).toStartWith(REFUSED);
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("a login compares without regard to case", async () => {
    expect(await approve(world({ login: "Ana" }, [ANA, BO]), "u_ana")).toStartWith(REFUSED);
  });

  test("two accounts with one GitHub id are both the author", async () => {
    // The placeholder an org sync made and the account the person signed in with later.
    const second = { _id: "u_ana_2", name: "Ana", github_username: "ana-placeholder", github_id: "100" };
    const db = world({ login: "ana-now", id: "100" }, [second, ANA, BO]);
    expect(await approve(db, "u_ana")).toStartWith(REFUSED);
    expect(await approve(db, "u_ana_2")).toStartWith(REFUSED);
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("two accounts with one login and no id are both the author", async () => {
    const a = { _id: "u_a", name: "A", github_username: "ana" };
    const b = { _id: "u_b", name: "B", github_username: "ana" };
    const db = world({ login: "ana" }, [a, b, BO]);
    expect(await approve(db, "u_a")).toStartWith(REFUSED);
    expect(await approve(db, "u_b")).toStartWith(REFUSED);
  });

  test("an author no codecast account matches bars no one", async () => {
    const db = world({ login: "dependabot[bot]", id: "49699333" }, [ANA, BO]);
    expect(await approve(db, "u_ana")).toBeNull();
    expect(await approve(db, "u_bo")).toBeNull();
  });

  test("a pull request codecast does not hold bars no one", async () => {
    expect(await approve(world(null, [ANA, BO]), "u_ana")).toBeNull();
  });
});

describe("settling an approval card", () => {
  const HELD = "the automatic review called it a mechanism";
  const settleAs = async (userId: string, approval: object) => {
    const db = world({ login: "ana-now", id: "100" }, [ANA, BO]);
    db._tables.change_approvals = [];
    db._tables.workflow_runs = [{ _id: "run1", status: "completed" }];
    db._tables.pull_requests[0].approval = { held: HELD };
    const asked = ["u_ana", "u_bo"];
    const card: any = {
      _id: "d1", approval_card: true, conversation_id: "c1", options: [{ label: "Approve merge" }], asked_user_ids: asked,
      approval: { asked, repository: REPO, pr_number: 7, judged_key: "k", files: [], held: true, ...approval },
    };
    await settleCardApproval({ db, scheduler: { runAfter: async () => {} } } as any, card, { status: "answered", answer_index: 0 }, { kind: "user", user_id: userId as any }, 10);
    return { approvals: db._tables.change_approvals.length, held: db._tables.pull_requests[0].approval.held };
  };

  test("a renamed author's answer to a hold's card approves nothing and keeps the hold", async () => {
    expect(await settleAs("u_ana", { reason: "held" })).toEqual({ approvals: 0, held: HELD });
    expect(await settleAs("u_bo", { reason: "held" })).toEqual({ approvals: 1, held: undefined });
  });

  test("on a run's own card the author's answer counts, and still never clears the hold", async () => {
    expect(await settleAs("u_ana", { reason: "judged", run_id: "run1" })).toEqual({ approvals: 1, held: HELD });
    expect(await settleAs("u_bo", { reason: "judged", run_id: "run1" })).toEqual({ approvals: 1, held: undefined });
  });
});

describe("the approvals that count with no run behind the pull request", () => {
  const counted = async (db: any) => {
    const decisions = [{ _id: "d1", approval_card: true, approval: { asked: ["u_ana", "u_bo"] } }];
    db._tables.session_decisions = decisions;
    const rows: any[] = [{ _id: "a1", user_id: "u_ana", decision_id: "d1" }, { _id: "a2", user_id: "u_bo", decision_id: "d1" }];
    return (await countedWithoutRun({ db }, REPO, 7, rows)).map((r: any) => r._id);
  };

  test("a renamed author's own approval does not count", async () => {
    expect(await counted(world({ login: "ana-now", id: "100" }, [ANA, BO]))).toEqual(["a2"]);
  });

  test("the former owner of the login's approval counts on the stranger's pull request", async () => {
    expect(await counted(world({ login: "ana", id: "200" }, [ANA, BO]))).toEqual(["a1", "a2"]);
  });
});
