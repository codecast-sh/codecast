import { describe, expect, test } from "bun:test";
import { AGENT_NOTICE_BODY_MAX, AGENT_NOTICE_TITLE_MAX, checkAgentNotice, checkAgentNoticeLink } from "./agentNotice";

describe("checkAgentNoticeLink", () => {
  test("an https page and a codecast path are accepted", () => {
    expect(checkAgentNoticeLink("https://github.com/acme/app/pull/12")).toEqual({ ok: true, link: "https://github.com/acme/app/pull/12" });
    expect(checkAgentNoticeLink(" /tasks/ct-12 ")).toEqual({ ok: true, link: "/tasks/ct-12" });
    expect(checkAgentNoticeLink("/decisions/sd-3?x=1")).toEqual({ ok: true, link: "/decisions/sd-3?x=1" });
  });

  test("anything else is refused", () => {
    for (const bad of [
      "http://example.com",
      "javascript:alert(1)",
      "data:text/html,hi",
      "//evil.example/path",
      "https://user:pw@example.com",
      "ftp://example.com",
      "example.com",
      "/tasks/ct 12",
      "/\\evil.example",
      "https://" + "a".repeat(2_100) + ".com",
      "",
    ]) {
      expect(checkAgentNoticeLink(bad).ok).toBe(false);
    }
  });
});

describe("checkAgentNotice", () => {
  test("folds the title onto one line and trims both parts", () => {
    expect(checkAgentNotice({ title: "  Deploy\nblocked  ", body: "  waiting on X  " }))
      .toEqual({ ok: true, title: "Deploy blocked", body: "waiting on X" });
  });

  test("refuses an empty or overlong title and an overlong body, never clipping", () => {
    expect(checkAgentNotice({ title: "   " }).ok).toBe(false);
    expect(checkAgentNotice({ title: "x".repeat(AGENT_NOTICE_TITLE_MAX + 1) }).ok).toBe(false);
    expect(checkAgentNotice({ title: "t", body: "x".repeat(AGENT_NOTICE_BODY_MAX + 1) }).ok).toBe(false);
    expect(checkAgentNotice({ title: "x".repeat(AGENT_NOTICE_TITLE_MAX) }).ok).toBe(true);
  });

  test("carries a valid link and refuses a bad one", () => {
    expect(checkAgentNotice({ title: "t", link: "/plans/pl-1" })).toEqual({ ok: true, title: "t", body: "", link: "/plans/pl-1" });
    expect(checkAgentNotice({ title: "t", link: "http://x.dev" }).ok).toBe(false);
  });
});
