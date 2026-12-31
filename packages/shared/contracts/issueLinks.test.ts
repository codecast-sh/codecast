import { describe, expect, test } from "bun:test";
import { parseIssueLink, namesAnotherIssue } from "./issueLinks";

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
    plain("https:///user@github.com/a/b/issues/1");
    plain("https:///user:pass@github.com/a/b/issues/1");
    plain("https:///github.com:8443/a/b/issues/1");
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

describe("namesAnotherIssue", () => {
  const asks = (words: string, url: string) => namesAnotherIssue(words, parseIssueLink(url)!);
  const HUB = "https://github.com/acme/app/issues/12#issuecomment-5";
  const JIRA = "https://acme.atlassian.net/browse/SD-12";
  const LINEAR = "https://linear.app/acme/issue/ENG-42/fix-it";
  const CARD = "https://3.basecamp.com/1/buckets/2/card_tables/cards/4";

  test("the issue's own name or address, in any of its forms, stays", () => {
    for (const words of ["acme/app#12", "Acme/App#12", "app#12", "#12", "(#12)", "https://github.com/acme/app/issues/12", "github.com/acme/app/issues/12", "http://github.com/acme/app/issues/12", "www.github.com/acme/app/issues/12", "github.com/acme/app/iss\u2026", "https://github.com/acme/app/iss..."]) {
      expect(asks(words, HUB), words).toBe(false);
    }
    for (const words of ["SD-12", "sd-12", "acme.atlassian.net/browse/SD-12"]) expect(asks(words, JIRA), words).toBe(false);
    for (const words of ["ENG-42", "https://linear.app/acme/issue/ENG-42"]) expect(asks(words, LINEAR), words).toBe(false);
    expect(asks("3.basecamp.com/1/buckets/2/card_tables/cards/4", CARD)).toBe(false);
  });

  test("the name or address of any other issue does not", () => {
    for (const words of [
      "acme/app#1", "acme/app#13", "evil/app#12", "#1", "app#13", "ENG-42", "[acme/app#13]", " acme/app#13 ", "acme/app#13.",
      "acme\u200b/app#13", "acme/app\uff0313", "\u0430cme/app#12", // zero width, fullwidth #, a Cyrillic letter
      "https://github.com/acme/app/issues/1", "github.com/acme/app/issues/1", "https://github.com/acme/other/issues/12",
      "https://github.com/acme/app/pull/12", "https://example.com/a", "www.example.com", "github.com/acme/oth\u2026", "HTTPS://GITHUB.COM/acme/app/issues/13",
    ]) expect(asks(words, HUB), words).toBe(true);
    for (const words of ["SD-1", "SD\u201113", "PROJ-12", "#12", "https://other.atlassian.net/browse/SD-12"]) expect(asks(words, JIRA), words).toBe(true);
    for (const words of ["ENG-4", "https://linear.app/other/issue/ENG-42"]) expect(asks(words, LINEAR), words).toBe(true);
    for (const words of ["ENG-42", "https://3.basecamp.com/1/buckets/2/card_tables/cards/5"]) expect(asks(words, CARD), words).toBe(true);
  });

  test("other words are the author's, a name inside them too", () => {
    for (const words of ["", "the bug report", "Follow-up to acme/app#3", "UTF-8 is broken", "and/or", "v1.2", "README.md", "C#", "step 3", "12", "\u041e\u0448\u0438\u0431\u043a\u0430", "\u767b\u5f55\u95ee\u9898"]) {
      expect(asks(words, HUB), words).toBe(false);
    }
  });

  test("long hostile words are answered at once", () => {
    const started = performance.now();
    for (const c of ["a", "#", "-", "a.", "/", "(", ".", "a-", "\u200b"]) asks(c.repeat(50_000), HUB);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
