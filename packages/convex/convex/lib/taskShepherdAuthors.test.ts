// What each tracker's adapter says about the author of a comment or the actor of a change, which is all the task
// shepherd has to tell a person from a bot or from codecast's own voice (docs/architecture/task-shepherd.md).
import { describe, expect, test } from "bun:test";
import { githubActorStanding, linearCommentIsBot, normalizeGithubComment, normalizeGithubIssue, normalizeLinearComment, normalizeLinearIssue } from "./issueMapping";
import { normalizeKaneoComment } from "./issueProviders/kaneoMapping";
import { ownerOf, trackerCommentVerdict, isOwnVoice, keptLabel, type TrackerWho } from "./taskWakeAuthor";

const owner = ownerOf({ _id: "u1" as any, name: "Ada", email: "ada@example.test", github_username: "ada-gh", github_id: "42" } as any)!;
const unlinked = ownerOf({ _id: "u1" as any, name: "Ada", email: "ada@example.test" } as any)!;
const github = (c: any): TrackerWho => { const n = normalizeGithubComment(c, "I_1"); return { provider: "github", id: n.author_id, login: n.author_login, bot: n.author_bot, role: n.author_role }; };

describe("GitHub says the role of the author", () => {
  test("the comment carries the account id, whether it is a bot and its association", () => {
    expect(normalizeGithubComment({ node_id: "IC_1", body: "x", user: { login: "octo", id: 7, type: "User" }, author_association: "COLLABORATOR" }, "I_1")).toMatchObject({ author_id: "7", author_bot: false, author_role: "COLLABORATOR" });
    expect(normalizeGithubComment({ node_id: "IC_2", body: "x", user: { login: "dependabot[bot]", id: 8, type: "Bot" }, author_association: "NONE" }, "I_1")).toMatchObject({ author_bot: true });
  });

  test("a member, an owner or a collaborator wakes, anyone else is kept", () => {
    for (const role of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(trackerCommentVerdict(github({ node_id: "a", user: { login: "octo", id: 7, type: "User" }, author_association: role }), owner, false)).toEqual({ wake: true });
    for (const role of ["CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "NONE"]) expect(trackerCommentVerdict(github({ node_id: "a", user: { login: "octo", id: 7, type: "User" }, author_association: role }), owner, false)).toEqual({ wake: false, why: "role" });
  });

  test("a private organization member shows as a contributor, so a linked teammate wakes anyway", () => {
    const who = github({ node_id: "a", user: { login: "bo-gh", id: 9, type: "User" }, author_association: "CONTRIBUTOR" });
    expect(trackerCommentVerdict(who, owner, true)).toEqual({ wake: true });
  });

  test("a bot never wakes, whatever its association", () => {
    expect(trackerCommentVerdict(github({ node_id: "a", user: { login: "ci[bot]", id: 10, type: "Bot" }, author_association: "MEMBER" }), owner, true)).toEqual({ wake: false, why: "bot" });
  });

  test("the owner's own account does not, by login or by id", () => {
    expect(trackerCommentVerdict(github({ node_id: "a", user: { login: "ADA-GH", id: 1, type: "User" }, author_association: "OWNER" }), owner, false)).toEqual({ wake: false, why: "own" });
    expect(trackerCommentVerdict(github({ node_id: "a", user: { login: "renamed", id: 42, type: "User" }, author_association: "OWNER" }), owner, false)).toEqual({ wake: false, why: "own" });
  });

  test("an owner with no linked GitHub account is told apart from nobody: only a linked teammate wakes", () => {
    const who = github({ node_id: "a", user: { login: "octo", id: 7, type: "User" }, author_association: "OWNER" });
    expect(trackerCommentVerdict(who, unlinked, false)).toEqual({ wake: false, why: "unnamed" });
    expect(trackerCommentVerdict(who, unlinked, true)).toEqual({ wake: true });
  });

  test("no account is codecast's own voice but the owner's: a pushing account is judged as anyone's", () => {
    // Codecast cannot tell whose connection pushed a comment, so an account that sent one is never learned as the owner's.
    expect(isOwnVoice({ provider: "github", id: "own-1", login: "pusher" }, owner)).toBe(false);
    expect(trackerCommentVerdict({ provider: "github", id: "own-1", login: "pusher", role: "COLLABORATOR", bot: false }, owner, false)).toEqual({ wake: true });
    // And one that cannot be told from the owner is kept, not dropped.
    expect(trackerCommentVerdict({ provider: "kaneo", id: "own-1", bot: false }, owner, false)).toEqual({ wake: false, why: "unnamed" });
  });

  test("the actor of an issue event: the author's own association, collaborator for anyone else, a bot named", () => {
    const issue = { number: 1, user: { login: "rando" }, author_association: "NONE" };
    expect(githubActorStanding({ sender: { login: "rando", type: "User" }, issue: { ...issue, author_association: "NONE" } })).toEqual({ actor_bot: false, actor_role: "NONE" });
    expect(githubActorStanding({ sender: { login: "maint", type: "User" }, issue })).toEqual({ actor_bot: false, actor_role: "COLLABORATOR" });
    expect(githubActorStanding({ sender: { login: "x[bot]", type: "Bot" }, issue })).toMatchObject({ actor_bot: true });
    expect(githubActorStanding({})).toEqual({});
    expect(normalizeGithubIssue({ node_id: "I_1", number: 1, title: "t", state: "open", html_url: "u", user: { login: "rando" } } as any, "acme/widgets", { actor: "rando", actor_bot: false, actor_role: "NONE" } as any)).toMatchObject({ actor_role: "NONE" });
  });

  test("a change is judged as a comment is: a stranger's is kept, a maintainer's wakes, the owner's and a bot's are dropped", () => {
    const actor = (extra: Record<string, unknown>): TrackerWho => ({ provider: "github", bot: false, ...extra });
    expect(trackerCommentVerdict(actor({ login: "rando", role: "NONE" }), owner, false)).toEqual({ wake: false, why: "role" });
    expect(trackerCommentVerdict(actor({ login: "maint", role: "COLLABORATOR" }), owner, false)).toEqual({ wake: true });
    expect(trackerCommentVerdict(actor({ login: "ada-gh", role: "COLLABORATOR" }), owner, false)).toEqual({ wake: false, why: "own" });
    expect(trackerCommentVerdict(actor({ login: "x[bot]", bot: undefined }), owner, false)).toEqual({ wake: false, why: "bot" });
    // An owner with no linked GitHub account cannot be told from a maintainer: kept, never a wake.
    expect(trackerCommentVerdict(actor({ login: "maint", role: "COLLABORATOR" }), unlinked, false)).toEqual({ wake: false, why: "unnamed" });
  });

  test("a Linear actor's display name proves nothing: only the address tells the owner from anyone", () => {
    const actor: TrackerWho = { provider: "linear", name: "Ada Lovelace", bot: false };
    expect(trackerCommentVerdict(actor, owner, false)).toEqual({ wake: false, why: "unnamed" });
    expect(trackerCommentVerdict({ ...actor, email: "ada@example.test" }, owner, false)).toEqual({ wake: false, why: "own" });
    expect(trackerCommentVerdict({ provider: "linear" }, owner, false)).toEqual({ wake: false, why: "unnamed" });
  });

  test("a kept item is labelled by who and where", () => {
    expect(keptLabel({ who: "mia", where: "linear" })).toBe("mia, Linear");
    expect(keptLabel({ where: "github" })).toBe("GitHub");
  });
});

describe("Linear says a person, not a role", () => {
  const user = { id: "lu_1", name: "Bo", email: "bo@example.test" };

  test("a comment with a user and no bot actor is a person, with its id", () => {
    expect(normalizeLinearComment({ id: "c1", body: "x", user, issue: { id: "i" } })).toMatchObject({ author_id: "lu_1", author_bot: false, author_email: "bo@example.test" });
  });

  test("a bot actor, an external user, an integration actor or no user at all is not a person", () => {
    expect(linearCommentIsBot({ user, botActor: { name: "Zap" } })).toBe(true);
    expect(linearCommentIsBot({ user, externalUser: { name: "Customer" } })).toBe(true);
    expect(linearCommentIsBot({ user }, "integration")).toBe(true);
    expect(linearCommentIsBot({ body: "from the app" })).toBe(true);
    expect(linearCommentIsBot({ user }, "user")).toBe(false);
    expect(normalizeLinearComment({ id: "c1", body: "x", user, issue: { id: "i" } }, { actor_type: "application" }).author_bot).toBe(true);
  });

  test("a webhook comment has no email, so it wakes only a known teammate, and a pulled one wakes by its email", () => {
    const hook = normalizeLinearComment({ id: "c1", body: "x", user: { id: "lu_1", name: "Bo" }, issue: { id: "i" } });
    const who: TrackerWho = { provider: "linear", id: hook.author_id, email: hook.author_email, bot: hook.author_bot };
    expect(trackerCommentVerdict(who, owner, false)).toEqual({ wake: false, why: "unnamed" });
    expect(trackerCommentVerdict(who, owner, true)).toEqual({ wake: true });
    expect(trackerCommentVerdict({ ...who, email: "bo@example.test" }, owner, false)).toEqual({ wake: true });
    expect(trackerCommentVerdict({ ...who, email: "ADA@example.test" }, owner, false)).toEqual({ wake: false, why: "own" });
  });

  test("an issue event names its actor's type", () => {
    const data = { id: "i", identifier: "LIN-1", title: "t", state: { name: "Todo", type: "unstarted" }, team: { id: "t", key: "LIN" }, url: "u" };
    expect(normalizeLinearIssue(data, { actor: "Zap", actor_bot: true } as any)).toMatchObject({ actor_bot: true });
  });
});

describe("Kaneo says whether a workspace member wrote it", () => {
  test("a user id is a person, an outside name only is not, neither says nothing", () => {
    expect(normalizeKaneoComment({ id: "k1", content: "x", userId: "ku_1", user: { name: "Bo" } }, "i")).toMatchObject({ author_id: "ku_1", author_bot: false });
    expect(normalizeKaneoComment({ id: "k2", content: "x", externalUserName: "Zapier" }, "i")).toMatchObject({ author_bot: true });
    expect(normalizeKaneoComment({ id: "k3", content: "x" }, "i").author_bot).toBeUndefined();
  });

  test("with no email, a Kaneo person wakes only a known teammate; one that says nothing never does", () => {
    const person: TrackerWho = { provider: "kaneo", id: "ku_1", bot: false };
    expect(trackerCommentVerdict(person, owner, false)).toEqual({ wake: false, why: "unnamed" });
    expect(trackerCommentVerdict(person, owner, true)).toEqual({ wake: true });
    expect(trackerCommentVerdict({ provider: "kaneo", id: "ku_2" }, owner, true)).toEqual({ wake: false, why: "unnamed" });
  });
});
