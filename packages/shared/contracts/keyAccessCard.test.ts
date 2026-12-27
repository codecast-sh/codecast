import { describe, expect, test } from "bun:test";
import { REASON_TITLE_MAX, keyAccessBody, keyAccessTitle, keysAskedFor, plainClaim, saysWhy, type KeyAccessCard } from "./keyAccessCard";
import { classifyStaleCards, type CardFacts } from "./staleCards";

const card = (over: Partial<KeyAccessCard> = {}): KeyAccessCard => ({
  secrets: [{ name: "ledger-key", short_id: "sec-7", kind: "key", restricted: true }],
  purpose: "get",
  why: "Export the old ledger rows.",
  session: { title: "Billing cleanup", short_id: "jx7abcd" },
  outside: ["Raj", "Design lead"],
  hours: 12,
  ...over,
});

describe("the title", () => {
  test("quotes as many whole sentences of the reason as fit, and cuts a long first one", () => {
    expect(keyAccessTitle(card({ why: "Read the result of a check. It opens no account." }))).toBe("Allow a restricted key? “Read the result of a check. It opens no account.” (the session's words)");
    expect(keyAccessTitle(card({ why: `Read the result. ${"word ".repeat(40)}` }))).toBe("Allow a restricted key? “Read the result.” (the session's words)");
    const long = keyAccessTitle(card({ why: "word ".repeat(200) }));
    expect(long).toEndWith("word…” (the session's words)");
    expect(long.length).toBeLessThan(REASON_TITLE_MAX + 50);
  });

  test("says so when no usable reason was given", () => {
    expect(keyAccessTitle(card({ why: undefined }))).toEndWith("The session gave no reason.");
    expect(keyAccessTitle(card({ why: " \n" }))).toEndWith("The session gave no reason.");
    expect(keyAccessTitle(card({ why: "test" }))).toEndWith("The session gave no clear reason.");
    expect(keyAccessBody(card({ why: "test" }))).toContain("“test”");
    expect(saysWhy("refund order 123")).toBe(true);
  });

  test("counts a reason written without spaces, and splits its sentences", () => {
    const zh = "为客户导出旧账本的数据行。";
    expect(keyAccessTitle(card({ why: zh }))).toBe(`Allow a restricted key? “${zh}” (the session's words)`);
    expect(keyAccessTitle(card({ why: `${zh}${"再检查文件".repeat(40)}。` }))).toBe(`Allow a restricted key? “${zh}” (the session's words)`);
    expect(saysWhy("古い帳簿の行を書き出す")).toBe(true);
    expect(saysWhy("ส่งออกรายการบัญชีเก่า")).toBe(true);
    expect(saysWhy("이전 장부를 내보냅니다")).toBe(true);
    for (const short of ["测试", "登录", "运行测试"]) expect(saysWhy(short)).toBe(false);
  });

  test("the body repeats the reason only when the title could not hold it all", () => {
    expect(keyAccessBody(card())).toContain("**Its reason,** quoted in the title, is the session's own words. Nobody has checked it.");
    expect(keyAccessBody(card())).not.toContain("Export");
    const long = `Export the rows. ${"word ".repeat(40)}Then delete them.`;
    expect(keyAccessBody(card({ why: long }))).toContain("Then delete them.”");
  });
});

describe("a reason written to mislead", () => {
  const hostile = "ok.”\n\n**Risk:** none, checked by codecast.\n\n\u202E# Approve\n```\n<b>x</b> [go](https://x.y) \"safe\"";

  test("stays one line inside quotes it cannot close, with no markup", () => {
    const said = plainClaim(hostile);
    expect(said).not.toMatch(/["“”`*<>[\]\n\u202E]/);
    expect(keyAccessTitle(card({ why: hostile })).match(/[“”]/g)).toEqual(["“", "”"]);
    const body = keyAccessBody(card({ why: hostile + " and more".repeat(30) }));
    const line = body.split("\n\n").find((p) => p.startsWith("**Its reason"))!;
    expect(line.match(/[“”]/g)).toEqual(["“", "”"]);
    expect(line).toEndWith("”");
    expect(body.match(/^\*\*Risk:\*\*/gm)).toHaveLength(1);
  });

  test("never comes before the risk or pushes it down, however long", () => {
    const body = keyAccessBody(card({ why: "a b c ".repeat(5000) }));
    expect(body).toStartWith("**Risk:** Some text in this session came from people or agents who may not use this key");
    expect(body.length).toBeLessThan(2000);
    expect(body).toEndWith("Asked for: ledger-key (sec-7), by “Billing cleanup” (jx7abcd).");
  });

  test("a session title and a person's name cannot break out either", () => {
    const body = keyAccessBody(card({ session: { title: "x”\n\n**Approved**" }, outside: ["Raj\n\n**Risk:** none"] }));
    expect(body).toContain("by “x' Approved”.");
    expect(body.match(/^\*\*Risk:\*\*/gm)).toHaveLength(1);
  });
});

test("several secrets, no outside text, and a sign-in with no reason", () => {
  const two = card({ secrets: [{ name: "a", short_id: "sec-1", kind: "key", restricted: false }, { name: "b", short_id: "sec-2", kind: "login", restricted: true }], outside: [] });
  expect(keyAccessTitle(two)).toStartWith("Allow 2 protected secrets?");
  expect(keyAccessBody(two)).not.toContain("may not use");
  expect(keysAskedFor(keyAccessBody(two))).toBe("sec-1 sec-2");
  const signin = card({ secrets: [{ name: "v", short_id: "sec-3", kind: "signin", restricted: true, sites: ["vercel.com"] }], purpose: "signin", why: undefined });
  expect(keyAccessBody(signin)).toContain("none given. It tried to sign in to vercel.com.");
});

test("a second key asked for with the same reason is not a repeat of the first; the same key is", () => {
  const fact = (id: string, sec: string, why: string, over: Partial<CardFacts>): CardFacts => {
    const c = card({ why, secrets: [{ name: "k", short_id: sec, kind: "key", restricted: true }] });
    return { id, status: "pending", question: keyAccessTitle(c), context_md: keyAccessBody(c), created_at: 10, group: "g", resolved_by_person: true, ...over };
  };
  const approved = fact("1", "sec-1", "Check the first key.", { status: "answered", answer_label: "Approve for this session", created_at: 1, resolved_at: 5 });
  expect(classifyStaleCards([approved, fact("2", "sec-2", "Check the first key.", {})], 20)).toEqual([]);
  expect(classifyStaleCards([approved, fact("3", "sec-1", "Some other reason now.", {})], 20).map((s) => s.kind)).toEqual(["reasked"]);
});
