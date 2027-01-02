// A repository name is case insensitive on GitHub and byte-equal in our
// indexes, so everything that parses one hands back the canonical spelling.
import { describe, expect, test } from "bun:test";
import { checkLabel, extractRepoFromRemoteUrl, foldShepherdState, normalizeRepository, parsePrRef, repositoryOwner, shepherdNeed } from "./prRefs";

describe("normalizeRepository", () => {
  test("lower cases owner and name and trims", () => {
    expect(normalizeRepository(" Codecast-SH/Codecast ")).toBe("codecast-sh/codecast");
  });

  test("passes null and undefined through", () => {
    expect(normalizeRepository(undefined)).toBeUndefined();
    expect(normalizeRepository(null)).toBeNull();
  });

  test("repositoryOwner is the canonical owner", () => {
    expect(repositoryOwner("Codecast-SH/Codecast")).toBe("codecast-sh");
    expect(repositoryOwner("Codecast-SH")).toBe("codecast-sh");
  });
});

describe("parsePrRef canonical spelling", () => {
  test.each([
    ["Codecast-SH/Codecast#12", 12],
    ["Codecast-SH/Codecast/12", 12],
    ["https://github.com/Codecast-SH/Codecast/pull/12/files", 12],
    ["https://codecast.sh/pr/Codecast-SH/Codecast/12", 12],
  ])("%s names codecast-sh/codecast", (raw, number) => {
    expect(parsePrRef(raw)).toEqual({ repository: "codecast-sh/codecast", number });
  });

  test("a repository alone is canonical too", () => {
    expect(parsePrRef("Codecast-SH/Codecast")).toEqual({ repository: "codecast-sh/codecast" });
  });

  test("a bare number carries no repository", () => {
    expect(parsePrRef("#12")).toEqual({ number: 12 });
  });
});

describe("extractRepoFromRemoteUrl canonical spelling", () => {
  test.each([
    "git@github.com:Codecast-SH/Codecast.git",
    "https://github.com/Codecast-SH/Codecast",
    "ssh://git@github.com/Codecast-SH/Codecast.git",
  ])("%s", (remote) => {
    expect(extractRepoFromRemoteUrl(remote)).toBe("codecast-sh/codecast");
  });

  test("a remote off GitHub is not a repository", () => {
    expect(extractRepoFromRemoteUrl("git@gitlab.com:Codecast-SH/Codecast.git")).toBeNull();
  });
});

test("the pr-evals jobs read as the PR eval check (pl-1075 Words); other checks keep GitHub's names", () => {
  expect(checkLabel({ name: "pr-evals" })).toBe("PR eval check");
  expect(checkLabel({ name: "pr-evals-enqueue", event: "push" })).toBe("PR eval check (enqueue) (push)");
  expect(checkLabel({ name: "test", event: "pull_request" })).toBe("test (pull_request)");
});

describe("shepherdNeed", () => {
  test("what breaks, then what waits, then open, then draft, then what is over", () => {
    const order = ["ci_red", "changes_requested", "conflicts", "behind", "review_pending", "ci_pending", "approved", "ready", "draft", "merged", "closed"];
    expect(order.map(shepherdNeed)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 3, 4, 4]);
  });
  test("a word nobody knows, or none, is plain open", () => {
    expect(shepherdNeed("weird")).toBe(2);
    expect(shepherdNeed(undefined)).toBe(2);
    expect(shepherdNeed("open")).toBe(2);
  });
  test("every state the fold can name has a place", () => {
    const folded = [{ mergeable: false }, { behind_by: 2 }, { checks_state: "failure" }, { review_decision: "changes_requested" }, { checks_state: "pending" }, {}, { review_decision: "approved" }, { review_decision: "other" }].map(foldShepherdState);
    for (const word of folded) expect(shepherdNeed(word)).toBeLessThan(3);
  });
});
