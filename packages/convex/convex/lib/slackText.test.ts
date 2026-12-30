import { describe, expect, test } from "bun:test";
import {
  decodeSlackEntities,
  emojiToShortcode,
  markdownToSlack,
  replaceShortcodes,
  shortcodeToEmoji,
  slackAttachmentsToMarkdown,
  slackDisplayName,
  slackEntityUrl,
  slackToMarkdown,
  slackUserIdsIn,
  inboundTextParts,
  redrawableJobs,
} from "./slackText";

const users: Record<string, { handle?: string | null; name?: string | null }> = {
  U1: { handle: "ashot", name: "Ashot Petrosian" },
  U2: { name: "Sander Kolbek" },
  U3: { name: "Aivery", href: "/chat?with=kd7" },
};
const resolve = {
  user: (id: string) => users[id] ?? null,
  channel: (id: string) => (id === "C9" ? "general" : null),
  usergroup: (id: string) => (id === "S1" ? "eng" : null),
};

describe("slackToMarkdown", () => {
  test("mapped mention becomes a codecast handle, unmapped becomes guarded bold", () => {
    expect(slackToMarkdown("hi <@U1> and <@U2>", resolve)).toBe("hi @ashot and **@​Sander Kolbek**");
    // A Slack person codecast can open is a link, still outside the mention grammar.
    expect(slackToMarkdown("<@U3> look", resolve)).toBe("[@​Aivery](/chat?with=kd7) look");
  });
  test("an unknown user id with a label uses the label", () => {
    expect(slackToMarkdown("<@U7|dana>", resolve)).toBe("**@​dana**");
  });
  test("the guarded bold never satisfies the mention grammar", () => {
    const out = slackToMarkdown("<@U2>", resolve);
    expect(/(?:^|[^\w/])@([A-Za-z0-9][A-Za-z0-9_-]{0,38})/.test(out)).toBe(false);
  });
  test("channels, here, groups, dates", () => {
    expect(slackToMarkdown("see <#C9|general> and <#C9> <!here> <!channel> <!subteam^S1|@eng>", resolve))
      .toBe("see #general and #general @here @here **@​eng**");
    expect(slackToMarkdown("<!date^1700000000^{date_short}|Nov 14>", resolve)).toBe("Nov 14");
  });
  test("links", () => {
    expect(slackToMarkdown("<https://a.b/x|docs> <https://a.b/y> <mailto:a@b.c|a@b.c>", resolve))
      .toBe("[docs](https://a.b/x) https://a.b/y a@b.c");
  });
  test("formatting", () => {
    expect(slackToMarkdown("*bold* _it_ ~gone~ and snake_case_word stays", resolve))
      .toBe("**bold** *it* ~~gone~~ and snake_case_word stays");
    expect(slackToMarkdown("2 * 3 * 4 = 24", resolve)).toBe("2 * 3 * 4 = 24");
  });
  test("entities decode outside and inside code, code is untouched", () => {
    expect(slackToMarkdown("a &amp; b &lt;c&gt; `x &lt; *y*` ```*z* &amp;```", resolve))
      .toBe("a & b <c> `x < *y*` ```*z* &```");
  });
  test("quotes, bullets, and a leading hash", () => {
    expect(slackToMarkdown("&gt; quoted\n• one\n• two\n# not a header", resolve))
      .toBe("> quoted\n- one\n- two\n\\# not a header");
  });
  test("emoji shortcodes with and without skin tones", () => {
    expect(slackToMarkdown(":rotating_light: ship it :rocket: :+1::skin-tone-3: :unknown_thing:", resolve))
      .toBe("🚨 ship it 🚀 👍 :unknown_thing:");
  });
  test("a time like 10:30: is not an emoji", () => {
    expect(replaceShortcodes("at 10:30:45 sharp")).toBe("at 10:30:45 sharp");
  });
});

describe("emoji", () => {
  test("round trips the common reactions", () => {
    for (const name of ["+1", "heart", "eyes", "white_check_mark", "tada", "rocket", "fire", "joy", "pray"]) {
      const glyph = shortcodeToEmoji(name)!;
      expect(glyph).toBeTruthy();
      expect(emojiToShortcode(glyph)).toBe(name);
    }
  });
  test("thumbsup aliases to +1 and tones are stripped", () => {
    expect(shortcodeToEmoji(":thumbsup:")).toBe("👍");
    expect(emojiToShortcode("👍🏽")).toBe("+1");
    expect(emojiToShortcode("❤")).toBe("heart");
    expect(emojiToShortcode("xyz")).toBeNull();
  });
});

describe("attachments", () => {
  test("a bot card becomes a quote block", () => {
    const md = slackAttachmentsToMarkdown(
      [{ author_name: "GitHub", title: "PR #12", title_link: "https://g.h/12", text: "Fixes *the* thing", footer: "repo" }],
      resolve,
    );
    expect(md).toBe("> *GitHub* · **[PR #12](https://g.h/12)**\n>\n> Fixes **the** thing\n>\n> *repo*");
  });
  // A pasted Slack message link, shaped like the live event that prompted this.
  const share = {
    is_share: true,
    is_msg_unfurl: true,
    author_id: "U2",
    author_name: "Tobin Ashmere",
    channel_id: "C7",
    ts: "1790000000.000100",
    from_url: "https://x.slack.com/archives/C7/p1790000000000100",
    text: "<@U1> You got a clear *yes*",
    footer: "Thread in Slack Conversation",
  };
  test("a shared message links to its mirrored copy, names resolved, no Slack footer", () => {
    const md = slackAttachmentsToMarkdown([share], {
      ...resolve,
      message: (c, ts) => (c === "C7" && ts === share.ts ? "/chat/ch1?m=m1" : null),
    });
    expect(md).toBe("> [Tobin Ashmere](/chat/ch1?m=m1)\n>\n> @ashot You got a clear **yes**");
  });
  test("a shared message from an unmirrored channel links to Slack", () => {
    expect(slackAttachmentsToMarkdown([share], resolve).split("\n")[0]).toBe(`> [Tobin Ashmere](${share.from_url})`);
  });
  test("mentions inside a quoted message are found for resolving", () => {
    expect(slackUserIdsIn("hi <@U9>", [share]).sort()).toEqual(["U1", "U2", "U9"]);
  });
  const blurb = "Your team and its coding agents in one workspace.";
  const unfurl = (url: string) => ({ service_name: "codecast", title: "Text message delays", title_link: url, original_url: url, from_url: url, text: blurb });
  test("Slack's preview of one of our pages is dropped: the line draws it as a pill", () => {
    const url = "https://codecast.sh/conversation/jx7abc1";
    expect(inboundTextParts({ text: `yea <${url}>`, attachments: [unfurl(url)] }, resolve)).toEqual([`yea ${url}`]);
  });
  test("a published page's preview is dropped, a blog post's is kept: the line draws it as a plain link", () => {
    const page = "https://codecast.sh/a/abcdefgh12";
    expect(inboundTextParts({ text: `<${page}>`, attachments: [unfurl(page)] }, resolve)).toEqual([page]);
    expect(inboundTextParts({ text: `look at <${page}> first`, attachments: [unfurl(page)] }, resolve)[1]).toContain(blurb);
    expect(inboundTextParts({ text: `here's the writeup\n<${page}>`, attachments: [unfurl(page)] }, resolve)[1]).toContain(blurb);
    expect(inboundTextParts({ text: `here's the writeup\n\n<${page}>`, attachments: [unfurl(page)] }, resolve)).toHaveLength(1);
    const post = "https://codecast.sh/blog/why-sessions";
    expect(inboundTextParts({ text: `<${post}>`, attachments: [unfurl(post)] }, resolve)[1]).toContain(blurb);
  });
  test("a web link's preview stays, alone on its line or inline: the phone draws none of its own", () => {
    const url = "https://example.com/post";
    expect(inboundTextParts({ text: `<${url}>`, attachments: [unfurl(url)] }, resolve)[1]).toContain(blurb);
    expect(inboundTextParts({ text: `read <${url}> later`, attachments: [unfurl(url)] }, resolve)[1]).toContain(blurb);
  });
  test("an app's unfurl stays even for a link codecast draws: it shows what only the app can read", () => {
    const url = "https://github.com/a/b/pull/12";
    const card = { ...unfurl(url), is_app_unfurl: true, app_unfurl_url: url, text: "Open · 3 checks passing" };
    expect(inboundTextParts({ text: `<${url}>`, attachments: [card] }, resolve)[1]).toContain("3 checks passing");
  });
  test("a GitHub pull request's card is dropped even inline: the line draws it as a pill with its state", () => {
    const url = "https://github.com/a/b/pull/12";
    expect(inboundTextParts({ text: `see <${url}> first`, attachments: [{ ...unfurl(url), service_name: "GitHub" }] }, resolve)).toEqual([`see ${url} first`]);
  });
  test("bot cards and quoted messages stay", () => {
    const card = { author_name: "GitHub", title: "PR #12", title_link: "https://codecast.sh/x", text: "Fixes it" };
    expect(inboundTextParts({ text: "", attachments: [card] }, resolve)[0]).toContain("Fixes it");
    expect(inboundTextParts({ text: "", attachments: [share] }, resolve)[0]).toContain("Tobin Ashmere");
  });
  test("a redraw takes each message's newest event only, edits included, and skips lines with files", () => {
    const card = [unfurl("https://codecast.sh/x")];
    const jobs = [
      { _id: "new", link_id: "L", payload: { subtype: "message_changed", message: { ts: "1", text: "v2" } } },
      { _id: "old", link_id: "L", payload: { ts: "1", attachments: card } },
      { _id: "edit", link_id: "L", payload: { subtype: "message_changed", message: { ts: "2", attachments: card } } },
      { _id: "files", link_id: "L", payload: { ts: "3", attachments: card, files: [{}] } },
      { _id: "other", link_id: "M", payload: { ts: "1", attachments: [share] } },
    ];
    expect(redrawableJobs(jobs)).toEqual(["edit", "other"]);
  });
  test("empty input", () => {
    expect(slackAttachmentsToMarkdown(undefined, resolve)).toBe("");
    expect(slackAttachmentsToMarkdown([{}], resolve)).toBe("");
  });
});

const out = {
  handleToSlackUser: (h: string) => (h === "ashot" ? "U1" : null),
  entityUrl: (id: string) => (id === "ct-12" ? "https://codecast.sh/tasks/ct-12" : null),
};

describe("markdownToSlack", () => {
  test("emphasis, headers, strike, bullets", () => {
    expect(markdownToSlack("# Title\n**bold** *it* ~~gone~~\n- a\n- b", out))
      .toBe("*Title*\n*bold* _it_ ~gone~\n• a\n• b");
  });
  test("links, images, entities", () => {
    expect(markdownToSlack("[docs](https://a.b/x?q=1&r=2) ![shot](https://a.b/i.png) a < b & c", out))
      .toBe("<https://a.b/x?q=1&amp;r=2|docs> <https://a.b/i.png|shot> a &lt; b &amp; c");
  });
  test("mentions: mapped handle pages, unmapped stays text, here broadcasts", () => {
    expect(markdownToSlack("@ashot @nobody @here", out)).toBe("<@U1> @nobody <!here>");
  });
  test("entity ids become links", () => {
    expect(markdownToSlack("see ct-12 and ct-99", out)).toBe("see <https://codecast.sh/tasks/ct-12|ct-12> and ct-99");
  });
  test("a change links as a task, a plan and a trigger do, and no other prefix does", () => {
    const linked = (text: string) => markdownToSlack(text, { ...out, entityUrl: (id) => slackEntityUrl(id, "https://codecast.sh") });
    expect(linked("chg-7 for ct-3, live on dp-9")).toBe("<https://codecast.sh/changes/chg-7|chg-7> for <https://codecast.sh/tasks/ct-3|ct-3>, live on dp-9");
    expect(linked("build in-3 days, sec-808, sd-12")).toBe("build in-3 days, sec-808, sd-12");
    expect(linked("a 2-in-1 laptop, chg-over, tr-42-draft")).toBe("a 2-in-1 laptop, chg-over, tr-42-draft");
  });
  test("an id inside a bare address stays part of the address, in ours and in anybody's", () => {
    const linked = (text: string) => markdownToSlack(text, { ...out, entityUrl: (id) => slackEntityUrl(id, "https://codecast.sh") });
    for (const url of [
      "https://codecast.sh/changes/chg-7", "https://codecast.sh/tasks/ct-12", "https://codecast.sh/deploys?deploy=dp-9",
      "https://x.com/rp-4/a", "https://x.com/?to=@ashot", "codecast.sh/changes/chg-7",
    ]) expect(linked(url)).toBe(url);
    expect(linked("(see https://codecast.sh/changes/chg-7), for ct-3")).toBe("(see https://codecast.sh/changes/chg-7), for <https://codecast.sh/tasks/ct-3|ct-3>");
    expect(linked("**https://codecast.sh/decisions/sd-12** <https://a.b/dp-9?x=1&y=2> chg-7")).toBe("*https://codecast.sh/decisions/sd-12* &lt;https://a.b/dp-9?x=1&amp;y=2&gt; <https://codecast.sh/changes/chg-7|chg-7>");
    expect(linked("ct-3/chg-7")).toBe("<https://codecast.sh/tasks/ct-3|ct-3>/<https://codecast.sh/changes/chg-7|chg-7>");
  });
  test("code is protected and escaped", () => {
    expect(markdownToSlack("run `a && b` then\n```\n**not bold** <x>\n```", out))
      .toBe("run `a &amp;&amp; b` then\n```\n**not bold** &lt;x&gt;\n```");
  });
  test("a sentence survives the round trip", () => {
    const slack = "*Deploy* is _done_ — see <https://a.b|the run> :tada: <@U1>";
    const md = slackToMarkdown(slack, resolve);
    expect(md).toBe("**Deploy** is *done* — see [the run](https://a.b) 🎉 @ashot");
    expect(markdownToSlack(md, out)).toBe("*Deploy* is _done_ — see <https://a.b|the run> 🎉 <@U1>");
  });
});

describe("slackDisplayName", () => {
  test("marks agents", () => {
    expect(slackDisplayName({ name: "Ashot" })).toBe("Ashot");
    expect(slackDisplayName({ name: "Anchor", isAgent: true })).toBe("Anchor (agent)");
    expect(slackDisplayName({ name: "Fix auth", isAgent: true, via: "Ashot" })).toBe("Fix auth (agent · via Ashot)");
  });
});

test("decodeSlackEntities", () => {
  expect(decodeSlackEntities("&lt;a&gt; &amp; b")).toBe("<a> & b");
});

test("an entity id inside a link label is not linked twice", () => {
  expect(markdownToSlack("[ct-12](https://x.y/z) and ct-12", out)).toBe("<https://x.y/z|ct-12> and <https://codecast.sh/tasks/ct-12|ct-12>");
});
