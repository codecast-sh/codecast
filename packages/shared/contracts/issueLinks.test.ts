import { describe, expect, test } from "bun:test";
import { parseIssueLink } from "./issueLinks";

const read = (url: string) => parseIssueLink(url);

describe("an address that names an issue", () => {
  test("GitHub reads as owner/repo#n", () => {
    expect(read("https://github.com/codecast-sh/codecast/issues/668")).toEqual({
      provider: "github",
      label: "codecast-sh/codecast#668",
      url: "https://github.com/codecast-sh/codecast/issues/668",
    });
    expect(read("https://www.github.com/a/b/issues/1/")?.label).toBe("a/b#1");
  });

  test("a comment anchor and a query still open the exact place", () => {
    const url = "https://github.com/codecast-sh/codecast/issues/668#issuecomment-1234567";
    expect(read(url)?.url).toBe(url);
    expect(read("https://linear.app/acme/issue/ENG-42/fix-it?x=1#c")?.url).toBe("https://linear.app/acme/issue/ENG-42/fix-it?x=1#c");
  });

  test("Linear reads as its key, with or without the slug", () => {
    expect(read("https://linear.app/acme/issue/ENG-42")).toMatchObject({ provider: "linear", label: "ENG-42" });
    expect(read("https://linear.app/acme/issue/eng-42/the-slug-here")?.label).toBe("ENG-42");
  });

  test("Jira reads as its key, from the browse page and from the board and backlog", () => {
    expect(read("https://acme.atlassian.net/browse/PROJ-7")).toMatchObject({ provider: "jira", label: "PROJ-7" });
    expect(read("https://acme.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-7")?.label).toBe("PROJ-7");
    expect(read("https://acme.atlassian.net/jira/software/c/projects/PROJ/boards/1/backlog?selectedIssue=PROJ-12")?.label).toBe("PROJ-12");
  });

  test("Jira reads the issue's own page under its project, in every product's path", () => {
    expect(read("https://acme.atlassian.net/jira/software/c/projects/PROJ/issues/PROJ-7")).toMatchObject({ provider: "jira", label: "PROJ-7" });
    expect(read("https://acme.atlassian.net/jira/software/projects/PROJ/issues/PROJ-7")?.label).toBe("PROJ-7");
    expect(read("https://acme.atlassian.net/jira/core/projects/WEB/issues/WEB-31")?.label).toBe("WEB-31");
    expect(read("https://acme.atlassian.net/jira/servicedesk/projects/SD/queues/custom/1/SD-12")?.label).toBe("SD-12");
    expect(read("https://acme.atlassian.net/jira/servicedesk/projects/SD/queues/todo/SD-12")?.label).toBe("SD-12");
    expect(read("https://acme.atlassian.net/jira/software/projects/proj/issues/proj-7")?.label).toBe("PROJ-7");
  });

  test("Basecamp says what the thing is, never its id", () => {
    expect(read("https://3.basecamp.com/1234567/buckets/89/todos/456")).toMatchObject({ provider: "basecamp", label: "To-do" });
    expect(read("https://3.basecamp.com/1234567/buckets/89/card_tables/cards/456")).toMatchObject({ provider: "basecamp", label: "Card" });
  });
});

describe("an address that stays a plain link", () => {
  const plain = (url: string) => expect(read(url), url).toBeNull();

  test("a Jira path is an issue only when its last segment is a key of the project in the path", () => {
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/issues/OTHER-7");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/issues/PROJECT-7");
    plain("https://acme.atlassian.net/jira/servicedesk/projects/SD/queues/custom/1/OTHER-12");
    plain("https://acme.atlassian.net/jira/mystery/projects/PROJ/issues/PROJ-7");
    plain("https://acme.atlassian.net/jira/software/x/projects/PROJ/issues/PROJ-7");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/boards/PROJ-7");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/issues/PROJ-7/extra");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/issues/x/PROJ-7");
    plain("https://acme.atlassian.net/jira/servicedesk/projects/SD/queues/a/b/c/d/SD-12");
    plain("https://acme.atlassian.net/jira/software/projects/issues/PROJ-7");
    plain("https://acme.atlassian.net/jira/software/boards/PROJ/issues/PROJ-7");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/issues");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/issues/PROJ");
  });

  test("http is not read", () => {
    plain("http://github.com/a/b/issues/1");
    plain("http://linear.app/acme/issue/ENG-42");
  });

  test("a lookalike host is not read", () => {
    plain("https://github.com.evil.example/a/b/issues/1");
    plain("https://evilgithub.com/a/b/issues/1");
    plain("https://notlinear.app/acme/issue/ENG-42");
    plain("https://linear.app.evil.example/acme/issue/ENG-42");
    plain("https://acme.atlassian.net.evil.example/browse/PROJ-7");
    plain("https://evil.example/atlassian.net/browse/PROJ-7");
    plain("https://a.b.atlassian.net/browse/PROJ-7");
    plain("https://3.basecamp.com.evil.example/1/buckets/2/todos/3");
  });

  test("userinfo is not read", () => {
    plain("https://user@github.com/a/b/issues/1");
    plain("https://user:pass@github.com/a/b/issues/1");
    plain("https://github.com@evil.example/a/b/issues/1");
    plain("https://github.com\\@evil.example/a/b/issues/1");
  });

  test("a port is not read", () => {
    plain("https://github.com:8443/a/b/issues/1");
    plain("https://github.com:443/a/b/issues/1");
  });

  test("a self-hosted or unknown host is not read", () => {
    plain("https://jira.example.com/browse/PROJ-7");
    plain("https://kaneo.example.com/dashboard/workspace/w/project/p/task/t");
    plain("https://tracker.example.com/issues/1");
  });

  test("a place that is not an issue is not read", () => {
    plain("https://github.com/a/b/pull/1");
    plain("https://github.com/a/b/commit/abcdef1");
    plain("https://github.com/a/b/issues");
    plain("https://github.com/a/b/issues/new");
    plain("https://github.com/a/b/issues/1/extra");
    plain("https://github.com/a/b/issues/0");
    plain("https://linear.app/acme/team/ENG/active");
    plain("https://linear.app/acme/issue/ENG");
    plain("https://acme.atlassian.net/browse/PROJ");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/boards/1");
    plain("https://3.basecamp.com/1/buckets/2/messages/3");
    plain("https://3.basecamp.com/1/buckets/2/todos/x");
    plain("https://3.basecamp.com/1/projects/2/todos/3");
    plain("https://3.basecamp.com/1/buckets/2/todos/3/extra");
    plain("https://3.basecamp.com/1/buckets/2/card_tables/cards/3/extra");
    plain("https://linear.app/acme/issue/ENG-42/slug/extra");
    plain("https://linear.app/acme/issue/ENG-42/a b");
    plain("https://acme.atlassian.net/issues/PROJ-7");
    plain("https://acme.atlassian.net/jira/software/projects/P Q/boards/1?selectedIssue=PROJ-7");
    plain("https://acme.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=nope");
  });

  test("nothing decoded ever reaches a label", () => {
    plain("https://github.com/a%2Fb/c/issues/1");
    plain("https://github.com/a/b%20c/issues/1");
    plain("https://linear.app/acme/issue/ENG%2D42");
    plain("https://linear.app/a%20b/issue/ENG-42");
    plain("https://acme.atlassian.net/browse/PROJ%2D7");
  });

  test("not an address", () => {
    plain("");
    plain("github.com/a/b/issues/1");
    plain("javascript:alert(1)");
    plain("https://github.com/a/b/issues/1 and more");
  });
});
