import { describe, expect, test } from "bun:test";
import {
  kaneoCategoryFor,
  kaneoColumnFor,
  kaneoPriorityFor,
  kaneoPriorityWord,
  kaneoStatusFor,
  normalizeKaneoComment,
  normalizeKaneoTask,
  seenHash,
} from "./kaneoMapping";
import { COLUMNS, task } from "./kaneo.testkit";

describe("columns are statuses", () => {
  test("the default board maps to our categories, and the final column is done whatever it is called", () => {
    expect(COLUMNS.map((c) => kaneoCategoryFor(c))).toEqual(["open", "in_progress", "in_review", "done"]);
    expect(kaneoCategoryFor({ slug: "shipped-live", name: "Live", isFinal: true })).toBe("done");
  });

  test("custom names are read for what they say, a closed-without-finishing one is dropped", () => {
    const category = (name: string, isFinal = false) => kaneoCategoryFor({ slug: name.toLowerCase().replace(/\s+/g, "-"), name, isFinal });
    expect(category("Backlog")).toBe("backlog");
    expect(category("QA")).toBe("in_review");
    expect(category("Doing")).toBe("in_progress");
    expect(category("Cancelled", true)).toBe("dropped");
    expect(category("Won't do", true)).toBe("dropped");
    expect(category("Ready")).toBe("open");
  });

  test("a negated or future state is not the state: Not started is not progress and To be released is not released", () => {
    const category = (name: string, isFinal = false) => kaneoCategoryFor({ slug: name.toLowerCase().replace(/\s+/g, "-"), name, isFinal });
    expect(category("Not started")).toBe("open");
    expect(category("To be released")).toBe("open");
    expect(category("Ready for release")).toBe("open");
    expect(category("Not done")).toBe("open");
    expect(category("Unreleased")).toBe("open");
    // The words themselves still mean what they say.
    expect(category("Started")).toBe("in_progress");
    expect(category("Released")).toBe("done");
    expect(category("Shipped")).toBe("done");
    expect(category("Done")).toBe("done");
  });

  test("planned work is backlog and archived work is closed without being done", () => {
    expect(kaneoStatusFor("planned", COLUMNS)).toBe("backlog");
    expect(kaneoStatusFor("archived", COLUMNS)).toBe("dropped");
    expect(kaneoStatusFor("in-review", COLUMNS)).toBe("in_review");
    expect(kaneoStatusFor("unheard-of", COLUMNS)).toBe("open");
  });

  test("the reverse map runs the forward one over the project's own columns, so the two cannot disagree", () => {
    for (const category of ["open", "in_progress", "in_review", "done"]) {
      const column = kaneoColumnFor(category, COLUMNS)!;
      expect(kaneoCategoryFor(column), category).toBe(category);
    }
  });

  test("a category with no column of its own takes the nearest, and dropped has none to take", () => {
    const small = COLUMNS.filter((c) => c.slug !== "in-review");
    expect(kaneoColumnFor("in_review", small)?.slug).toBe("in-progress");
    expect(kaneoColumnFor("backlog", COLUMNS)?.slug).toBe("to-do");
    expect(kaneoColumnFor("dropped", COLUMNS)).toBeUndefined();
  });

  test("a team's own name for the status wins when it still means the same category", () => {
    const two = [{ slug: "wip", name: "Started", isFinal: false }, { slug: "active", name: "In Progress", isFinal: false }];
    expect(kaneoColumnFor("in_progress", two, "in progress")?.slug).toBe("active");
    expect(kaneoColumnFor("in_progress", two, "Nonsense")?.slug).toBe("wip");
  });
});

describe("priority", () => {
  test("both directions, and an unknown word is no priority", () => {
    expect(kaneoPriorityWord("no-priority")).toBe("none");
    expect(kaneoPriorityWord("urgent")).toBe("urgent");
    expect(kaneoPriorityWord("weird")).toBeUndefined();
    expect(kaneoPriorityFor("none")).toBe("no-priority");
    expect(kaneoPriorityFor("high")).toBe("high");
    expect(kaneoPriorityFor(undefined)).toBe("no-priority");
  });
});

describe("normalizeKaneoTask", () => {
  const ctx = { projectId: "proj_k1", projectSlug: "KAN", workspaceId: "ws_1", columns: COLUMNS, now: 1_800_000_000_000, memberEmails: new Map([["u_ada", "ada@acme.dev"]]) };

  test("a task in our vocabulary, with no URL and no labels", () => {
    const issue = normalizeKaneoTask(task({ userId: "u_ada", assigneeName: "Ada" }), ctx);
    expect(issue).toMatchObject({
      provider: "kaneo",
      id: "task_1",
      identifier: "KAN-7",
      // The base URL is a secret: a link would put it in front of every client that reads the task.
      url: "",
      number: 7,
      team_key: "KAN",
      team_id: "ws_1",
      project_id: "proj_k1",
      title: "Fix the sync",
      description: "It drops events.",
      status: "open",
      state_name: "To Do",
      priority: "high",
      assignee_id: "u_ada",
      assignee_email: "ada@acme.dev",
      assignee_label: "Ada",
      labels: [],
      remote_updated_at: 1_800_000_000_000,
    });
    expect(issue.remote_created_at).toBe(Date.parse("2026-09-01T10:00:00.000Z"));
  });

  test("an assigned task whose members cannot be read keeps its assignee as the id, so it never reads as unassigned", () => {
    const issue = normalizeKaneoTask(task({ userId: "u_x" }), { ...ctx, memberEmails: undefined });
    expect(issue).toMatchObject({ assignee_id: "u_x", assignee_label: "u_x" });
    expect(issue.assignee_email).toBeUndefined();
    expect(normalizeKaneoTask(task({ userId: null }), ctx).assignee_label).toBeUndefined();
  });

  test("what Kaneo held is kept per field as digests, and a deferred description is not claimed", () => {
    const seen = normalizeKaneoTask(task({ title: "Hello", description: "Body", status: "done", priority: "low", userId: "u_x" }), ctx).seen!;
    expect(seen).toEqual({ title: seenHash("Hello"), description: seenHash("Body"), status: "done", priority: "low", assignee: "u_x" });
    expect(Object.values(seen).join(" ")).not.toContain("Hello");
    expect(normalizeKaneoTask(task({ description: null, descriptionDeferred: true }), ctx).seen).not.toHaveProperty("description");
    expect(seenHash("a")).toBe(seenHash("a"));
    expect(seenHash("a")).not.toBe(seenHash("b"));
  });

  test("an unassigned task has no assignee, and a deferred description is left alone rather than cleared", () => {
    const issue = normalizeKaneoTask(task({ description: null, descriptionDeferred: true }), ctx);
    expect(issue.assignee_id).toBeUndefined();
    expect(issue.description).toBeUndefined();
    expect(normalizeKaneoTask(task({ description: null }), ctx).description).toBe("");
  });

  test("without a slug the identifier is the id, and a deletion is carried", () => {
    const issue = normalizeKaneoTask(task(), { projectId: "proj_k1", deleted: true, now: 1 });
    expect(issue.identifier).toBe("task_1");
    expect(issue.deleted).toBe(true);
  });
});

test("a comment carries its author's name, never an email", () => {
  const comment = normalizeKaneoComment({ id: "c1", taskId: "task_1", content: "On it", createdAt: "2026-09-01T10:02:00.000Z", user: { name: "Ada" } }, "task_1");
  expect(comment).toMatchObject({ provider: "kaneo", id: "c1", issue_id: "task_1", body: "On it", author: "Ada" });
  expect(comment.author_email).toBeUndefined();
});
