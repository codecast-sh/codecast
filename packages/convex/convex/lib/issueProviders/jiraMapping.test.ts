import { describe, expect, test } from "bun:test";
import {
  canonicalDescription,
  canonicalLabels,
  canonicalTitle,
  bareId,
  isRestrictedComment,
  jiraIdOf,
  jiraStatusFor,
  jiraTime,
  normalizeJiraComment,
  normalizeJiraIssue,
  pickTransition,
  scopedId,
  siteKey,
  siteOfId,
} from "./jiraMapping";
import { adf, issue, transition } from "./jira.testkit";

describe("status by category", () => {
  test("each Jira category maps to ours, and the name and the resolution tell apart what a category lumps together", () => {
    expect(jiraStatusFor("new", "To Do")).toBe("open");
    expect(jiraStatusFor("new", "Backlog")).toBe("backlog");
    expect(jiraStatusFor("indeterminate", "In Progress")).toBe("in_progress");
    expect(jiraStatusFor("indeterminate", "In Review")).toBe("in_review");
    expect(jiraStatusFor("indeterminate", "Code review")).toBe("in_review");
    expect(jiraStatusFor("done", "Done")).toBe("done");
    expect(jiraStatusFor("done", "Closed", "Fixed")).toBe("done");
    expect(jiraStatusFor("done", "Closed", "Won't Do")).toBe("dropped");
    expect(jiraStatusFor("done", "Duplicate")).toBe("dropped");
    expect(jiraStatusFor("done", "Cancelled")).toBe("dropped");
    // A status with no category says nothing, so the issue is open.
    expect(jiraStatusFor("undefined", "Whatever")).toBe("open");
    expect(jiraStatusFor(undefined, undefined)).toBe("open");
  });
});

describe("pickTransition", () => {
  const current = { name: "To Do", categoryKey: "new" };

  test("takes the transition whose target maps to the wanted category", () => {
    const choice = pickTransition([transition("11", "Start", "In Progress", "indeterminate"), transition("31", "Finish", "Done", "done")], "done", current);
    expect(choice).toMatchObject({ transition: { id: "31" } });
  });

  test("the status the task last held at Jira wins when more than one leads to the category", () => {
    const offered = [transition("11", "Start", "In Progress", "indeterminate"), transition("12", "Block", "Blocked", "indeterminate")];
    expect(pickTransition(offered, "in_progress", current, "Blocked")).toMatchObject({ transition: { id: "12" } });
    expect(pickTransition(offered, "in_progress", current)).toMatchObject({ transition: { id: "11" } });
  });

  test("an issue already in the wanted category needs nothing", () => {
    expect(pickTransition([], "open", current)).toEqual({ same: true });
    expect(pickTransition([], "dropped", { name: "Closed", categoryKey: "done", resolution: "Won't Do" })).toEqual({ same: true });
  });

  test("when no transition leads there it says why, naming where the issue is and what is offered, and invents none", () => {
    const choice = pickTransition([transition("11", "Start", "In Progress", "indeterminate")], "done", current);
    expect(choice).toEqual({ why: expect.stringContaining('No transition from "To Do" leads to a Done status') });
    expect((choice as any).why).toContain('"In Progress"');
  });

  test("done never stands in for won't do, and a review with no review status falls back to in progress as backlog does to to-do", () => {
    const onlyDone = [transition("31", "Finish", "Done", "done")];
    expect(pickTransition(onlyDone, "dropped", current)).toHaveProperty("why");
    expect(pickTransition(onlyDone, "in_review", current)).toHaveProperty("why");
    expect(pickTransition([transition("11", "Start", "In Progress", "indeterminate")], "in_review", current)).toMatchObject({ transition: { id: "11" } });
    expect(pickTransition([transition("5", "Reopen", "To Do", "new")], "backlog", { name: "Done", categoryKey: "done" })).toMatchObject({ transition: { id: "5" } });
  });

  test("a transition whose screen asks for a field with no default is not taken, and the reason names the field", () => {
    const needsField = transition("31", "Finish", "Done", "done", { hasScreen: true, fields: { resolution: { required: true, hasDefaultValue: false, name: "Resolution" } } });
    const choice = pickTransition([needsField], "done", current);
    expect(choice).toEqual({ why: expect.stringContaining("Resolution") });
    // One that asks for nothing is preferred over it, and a required field with a default is no obstacle.
    const withDefault = transition("32", "Finish quietly", "Done", "done", { fields: { resolution: { required: true, hasDefaultValue: true } } });
    expect(pickTransition([needsField, withDefault], "done", current)).toMatchObject({ transition: { id: "32" } });
  });

  test("a transition Jira marks unavailable is not offered", () => {
    const choice = pickTransition([transition("31", "Finish", "Done", "done", { isAvailable: false })], "done", current);
    expect(choice).toHaveProperty("why");
  });
});

describe("a move that does not fit the workflow is not forced", () => {
  const start = transition("11", "Start", "In Progress", "indeterminate");
  const todo = transition("5", "Reopen", "To Do", "new");

  test("an issue already in the category the wanted one falls back to stays where it is", () => {
    // Review wants "in review", the workflow has none, and the issue is in progress already: moving it to "In Progress" again is no move.
    expect(pickTransition([start], "in_review", { name: "In Progress", categoryKey: "indeterminate" })).toEqual({ same: true });
    expect(pickTransition([todo], "backlog", { name: "To Do", categoryKey: "new" })).toEqual({ same: true });
  });

  test("a status named as the task last held it is taken, then one named for the category, and a stuck one only when nothing else leads there", () => {
    const blocked = transition("12", "Block", "Blocked", "indeterminate");
    const review = transition("13", "Review", "In Review", "indeterminate");
    const current = { name: "To Do", categoryKey: "new" };
    expect(pickTransition([blocked, start], "in_progress", current)).toMatchObject({ transition: { id: "11" } });
    expect(pickTransition([blocked, review, start], "in_review", current)).toMatchObject({ transition: { id: "13" } });
    expect(pickTransition([blocked], "in_progress", current)).toMatchObject({ transition: { id: "12" } });
    expect(pickTransition([blocked, start], "in_progress", current, "Blocked")).toMatchObject({ transition: { id: "12" } });
  });
});

describe("a Jira id belongs to a site", () => {
  test("it is told by the host in lower case, port and all, and an id has the site it came from in front", () => {
    expect(siteKey("https://Acme.Atlassian.net/")).toBe("acme.atlassian.net");
    expect(siteKey("https://jira.corp.example:8443/x")).toBe("jira.corp.example:8443");
    expect(siteKey("nonsense")).toBe("");
    expect(scopedId("acme.atlassian.net", 10001)).toBe("acme.atlassian.net:10001");
    expect(scopedId("acme.atlassian.net", "")).toBe("");
    expect(siteOfId("jira.corp.example:8443:10001")).toBe("jira.corp.example:8443");
    expect(jiraIdOf("jira.corp.example:8443:10001")).toBe("10001");
  });

  test("an id of another site is refused, and so is anything that is not a number, since the id is put in a path", () => {
    expect(bareId("acme.atlassian.net", "acme.atlassian.net:10001")).toBe("10001");
    expect(() => bareId("acme.atlassian.net", "beta.atlassian.net:10001")).toThrow("another site");
    expect(() => bareId("acme.atlassian.net", "acme.atlassian.net:10001/../x")).toThrow();
    expect(() => bareId("acme.atlassian.net", "10001")).toThrow();
  });

  test("an issue with no site to say whose it is is never stored under a bare id", () => {
    expect(() => normalizeJiraIssue({ id: "1", key: "A-1", fields: {} }, { now: 1 })).toThrow("which site");
    expect(normalizeJiraIssue({ id: "1", key: "A-1", fields: {} }, { now: 1, site: "https://acme.atlassian.net" }).id).toBe("acme.atlassian.net:1");
  });
});

describe("a comment only some people can see", () => {
  test("a visibility restriction or a service desk comment that is not public is flagged, and an ordinary one is not", () => {
    expect(isRestrictedComment({ id: "1" })).toBe(false);
    expect(isRestrictedComment({ id: "1", jsdPublic: true })).toBe(false);
    expect(isRestrictedComment({ id: "1", visibility: { type: "role", value: "Administrators" } })).toBe(true);
    expect(isRestrictedComment({ id: "1", jsdPublic: false })).toBe(true);
    expect(normalizeJiraComment({ id: "1", body: adf("x"), jsdPublic: false }, "acme.atlassian.net:10001").restricted).toBe(true);
    expect(normalizeJiraComment({ id: "1", body: adf("x") }, "acme.atlassian.net:10001").restricted).toBeFalsy();
  });
});

describe("echo: our value in Jira's spelling", () => {
  test("a title is one line within the limit, and a label has no spaces", () => {
    expect(canonicalTitle("  Fix\nthe   sync ")).toBe("Fix the   sync");
    expect(canonicalTitle("x".repeat(300))).toHaveLength(255);
    expect(canonicalLabels(["needs review", "bug", "bug", " "])).toEqual(["needs-review", "bug"]);
  });

  test("a description is Markdown after one trip through Jira", () => {
    expect(canonicalDescription("* one\n* two")).toBe("- one\n- two");
    expect(canonicalDescription("A line\nbroken")).toBe("A line\nbroken");
  });
});

describe("normalize", () => {
  test("an issue becomes ours: key, project, status, assignee, labels, times and Markdown", () => {
    const raw = issue({}, {
      status: { name: "In Review", statusCategory: { key: "indeterminate" } },
      assignee: { accountId: "acc1", displayName: "Ada Lovelace", emailAddress: "ada@acme.dev" },
      labels: ["bug", "p1"],
      description: { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "bold", marks: [{ type: "strong" }] }] }] },
    });
    const n = normalizeJiraIssue(raw, { now: 1 });
    expect(n).toMatchObject({
      provider: "jira", id: "acme.atlassian.net:10001", identifier: "ENG-7", number: 7, url: "https://acme.atlassian.net/browse/ENG-7",
      team_key: "ENG", project_id: "acme.atlassian.net:10000", title: "Fix the sync", description: "**bold**", status: "in_review", state_name: "In Review",
      assignee_id: "acc1", assignee_email: "ada@acme.dev", assignee_label: "Ada Lovelace", labels: ["bug", "p1"],
      remote_updated_at: Date.parse("2026-12-01T10:00:00Z"), remote_created_at: Date.parse("2026-11-01T10:00:00Z"),
    });
    expect(n.priority).toBeUndefined();
  });

  test("an assignee whose email Jira hides keeps a label, so a later unassign is seen", () => {
    const n = normalizeJiraIssue(issue({}, { assignee: { accountId: "acc1", displayName: "Ada" } }));
    expect(n.assignee_email).toBeUndefined();
    expect(n.assignee_label).toBe("Ada");
    expect(normalizeJiraIssue(issue()).assignee_label).toBeUndefined();
  });

  test("a null description is an empty one, so a cleared body syncs", () => {
    expect(normalizeJiraIssue(issue({}, { description: null })).description).toBe("");
  });

  test("a comment reads its ADF body as Markdown", () => {
    const c = normalizeJiraComment({ id: "9", author: { displayName: "Ada", emailAddress: "ada@acme.dev" }, body: adf("hi *there*"), created: "2026-12-01T10:00:00.000+0100", updated: "2026-12-01T10:05:00.000+0100" }, "acme.atlassian.net:10001");
    expect(c).toMatchObject({ provider: "jira", id: "acme.atlassian.net:9", issue_id: "acme.atlassian.net:10001", body: "hi \\*there\\*", author: "Ada", author_email: "ada@acme.dev", created_at: Date.parse("2026-12-01T09:00:00Z") });
  });

  test("Jira's offset with no colon is read, and nonsense falls back", () => {
    expect(jiraTime("2026-12-22T09:19:35.000+0000", 0)).toBe(Date.parse("2026-12-22T09:19:35Z"));
    expect(jiraTime("2026-12-22T09:19:35.000-0530", 0)).toBe(Date.parse("2026-12-22T14:49:35Z"));
    expect(jiraTime("soon", 7)).toBe(7);
    expect(jiraTime(undefined, 7)).toBe(7);
  });
});
