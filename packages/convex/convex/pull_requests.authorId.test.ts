import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { recordPRMergedActivity, resolveActorUserIdForTeam } from "./pull_requests";
import { matchPRToConversation } from "./githubWebhooks";

// A login is not an identity: after a GitHub rename its old name can belong to someone else, so a pull request
// author is matched on the numeric GitHub id whenever the payload carries one.

const TEAM = "team_1";
const member = (id: string, userId: string, team = TEAM) => ({ _id: `m_${id}`, user_id: userId, team_id: team, role: "member" });

function resolve(users: any[], memberships: any[], login: string, id?: string | number | null) {
  const ctx = { db: makeFakeDb({ users, team_memberships: memberships }) } as any;
  return resolveActorUserIdForTeam(ctx, TEAM, login, id);
}

describe("resolveActorUserIdForTeam by GitHub id", () => {
  test("a renamed login that now belongs to another GitHub id does not resolve to the old person", async () => {
    // old_ana renamed her account; a different person took "ana" on GitHub (id 200) and is not on codecast.
    const users = [{ _id: "old_ana", github_username: "ana", github_id: "100" }];
    expect(await resolve(users, [member("1", "old_ana")], "ana", 200)).toBeNull();
  });

  test("the id match wins over a stale login row", async () => {
    const users = [
      { _id: "stale", github_username: "ana", github_id: "100" },
      { _id: "current", github_username: "ana-renamed", github_id: "200" },
    ];
    const members = [member("1", "stale"), member("2", "current")];
    expect(await resolve(users, members, "ana", 200)).toBe("current");
    expect(await resolve(users, members, "ana", "200")).toBe("current");
  });

  test("a login row with a different stored id is never the person, even as the only login match", async () => {
    const users = [{ _id: "other", github_username: "ana", github_id: "100" }];
    expect(await resolve(users, [member("1", "other")], "ana", 999)).toBeNull();
  });

  test("an old row with no stored id still resolves by login when no row holds the id", async () => {
    const users = [{ _id: "legacy", github_username: "ana" }];
    expect(await resolve(users, [member("1", "legacy")], "ana", 200)).toBe("legacy");
  });

  test("an old row without a stored id loses to a row that holds the id outside the team", async () => {
    const users = [
      { _id: "legacy", github_username: "ana" },
      { _id: "outsider", github_username: "ana-renamed", github_id: "200" },
    ];
    expect(await resolve(users, [member("1", "legacy"), member("2", "outsider", "team_2")], "ana", 200)).toBeNull();
  });

  test("a row holding the id who is not on the team is not resolved", async () => {
    const users = [{ _id: "outsider", github_username: "ana", github_id: "200" }];
    expect(await resolve(users, [member("1", "outsider", "team_2")], "ana", 200)).toBeNull();
  });
});

describe("resolveActorUserIdForTeam by login alone", () => {
  test("a row with no stored id resolves by login when no id is given", async () => {
    const users = [{ _id: "legacy", github_username: "ana" }];
    expect(await resolve(users, [member("1", "legacy")], "ana")).toBe("legacy");
    expect(await resolve(users, [member("1", "legacy")], "ana", null)).toBe("legacy");
  });

  test("a login row outside the team is skipped for the member who has it", async () => {
    const users = [
      { _id: "outsider", github_username: "ana", github_id: "100" },
      { _id: "insider", github_username: "ana", github_id: "200" },
    ];
    expect(await resolve(users, [member("1", "outsider", "team_2"), member("2", "insider")], "ana")).toBe("insider");
  });

  test("two team members sharing a login resolve to null, not the first", async () => {
    const users = [
      { _id: "a", github_username: "ana", github_id: "100" },
      { _id: "b", github_username: "ana", github_id: "200" },
    ];
    expect(await resolve(users, [member("1", "a"), member("2", "b")], "ana")).toBeNull();
  });

  test("with an id the same two members resolve to the one who holds it", async () => {
    const users = [
      { _id: "a", github_username: "ana", github_id: "100" },
      { _id: "b", github_username: "ana", github_id: "200" },
    ];
    expect(await resolve(users, [member("1", "a"), member("2", "b")], "ana", 200)).toBe("b");
  });
});

describe("one person with two rows", () => {
  // GitHub org sync makes a placeholder row for a person (no email, owns no sessions). When they sign in later
  // the account row holds the same login and the same github_id.
  const placeholder = { _id: "placeholder", github_username: "ana", github_id: "100" };
  const account = { _id: "account", github_username: "ana", github_id: "100", email: "ana@example.com" };
  const both = [member("1", "placeholder"), member("2", "account")];

  test("by login alone, rows that share a github_id are one person and the row with an email wins", async () => {
    expect(await resolve([placeholder, account], both, "ana")).toBe("account");
    expect(await resolve([account, placeholder], [member("2", "account"), member("1", "placeholder")], "ana")).toBe("account");
  });

  test("by login alone, rows that all lack a github_id are one person and the row with an email wins", async () => {
    const bare = [{ _id: "placeholder", github_username: "ana" }, { _id: "account", github_username: "ana", email: "ana@example.com" }];
    expect(await resolve(bare, both, "ana")).toBe("account");
  });

  test("by login alone, one row with a github_id and one without are not provably one person", async () => {
    const mixed = [{ _id: "placeholder", github_username: "ana" }, account];
    expect(await resolve(mixed, both, "ana")).toBeNull();
  });

  test("by id, the row with an email wins over the placeholder listed first", async () => {
    expect(await resolve([placeholder, account], both, "ana", 100)).toBe("account");
    expect(await resolve([placeholder, account], both, "someone-else", "100")).toBe("account");
  });

  test("by id, a placeholder alone still resolves", async () => {
    expect(await resolve([placeholder], [member("1", "placeholder")], "ana", 100)).toBe("placeholder");
  });

  test("two rows with the same login and different github_ids stay null even when one has an email", async () => {
    const users = [{ _id: "a", github_username: "ana", github_id: "100", email: "a@example.com" }, { _id: "b", github_username: "ana", github_id: "200" }];
    expect(await resolve(users, [member("1", "a"), member("2", "b")], "ana")).toBeNull();
  });
});

describe("the payload id reaches the resolver", () => {
  test("a merge records the activity for the id's person, not the old login's", async () => {
    const users = [
      { _id: "stale", github_username: "ana", github_id: "100" },
      { _id: "current", github_username: "ana-renamed", github_id: "200" },
    ];
    const scheduled: any[] = [];
    const ctx = {
      db: makeFakeDb({ users, team_memberships: [member("1", "stale"), member("2", "current")] }),
      scheduler: { runAfter: async (_d: number, _fn: any, args: any) => { scheduled.push(args); } },
    } as any;
    const pr = { _id: "pr_1", team_id: TEAM, number: 3, title: "t", repository: "a/b", author_github_username: "ana" };
    expect(await recordPRMergedActivity(ctx, pr, "open", "merged", 200)).toBe(true);
    expect(scheduled.map((s) => s.actor_user_id)).toEqual(["current"]);
  });

  test("a pull request opened by a new owner of an old login is not matched to the old person's sessions", async () => {
    const REPO = "codecast-sh/codecast";
    const remote = `git@github.com:${REPO}.git`;
    const db = makeFakeDb({
      users: [{ _id: "old_ana", name: "Ana", github_username: "ana", github_id: "100" }],
      team_memberships: [member("1", "old_ana")],
      github_app_installations: [{ _id: "install_1", team_id: TEAM, installation_id: 7, account_login: "codecast-sh", repository_selection: "all" }],
      conversations: [{ _id: "conv_ana", user_id: "old_ana", team_id: TEAM, title: "Ana private", is_private: true, git_branch: "fix-thing", git_remote_url: remote, updated_at: 1 }],
      github_webhook_events: [{ _id: "event_open", processed: false }],
      pull_requests: [], agent_tasks: [], tasks: [], plans: [], projects: [],
    });
    const ctx = { db, scheduler: { runAfter: async () => {} } } as any;
    const base = {
      event_id: "event_open", repository: REPO, pr_number: 12, github_pr_id: 555, head_ref: "fix-thing", base_ref: "main",
      title: "A change", body: "", author_username: "ana", created_at: 1, updated_at: 2,
    };
    // The login alone resolves to the old person, so her private session on the branch links.
    const byLogin = await (matchPRToConversation as any)._handler(ctx, base);
    expect(byLogin.matched_conversation_id).toBe("conv_ana");
    ctx.db._tables.pull_requests.length = 0;
    // The payload id says the author is someone else: the private session no longer links.
    const byId = await (matchPRToConversation as any)._handler(ctx, { ...base, author_github_id: "200" });
    expect(byId.matched_conversation_id).toBeNull();
  });
});
