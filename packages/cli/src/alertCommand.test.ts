// `cast alert`: posts the alert with the caller's session and nothing that
// names a recipient, checks the link and lengths before posting, and prints
// the backend's refusal as it came.
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { ALERT_PATH, registerAlertCommand, sendAlert } from "./alertCommand";

function poster(answer: any) {
  const posted: Array<{ path: string; body: any }> = [];
  const post = async (path: string, body: Record<string, unknown>) => {
    posted.push({ path, body: structuredClone(body) });
    return answer;
  };
  return { post, posted };
}

describe("cast alert", () => {
  test("posts the title, body and session to the route, and no recipient", async () => {
    const { post, posted } = poster({ ok: true, delivered: true });
    expect(await sendAlert(post, { title: " Deploy blocked ", body: " Waiting on DNS " }, "sess-1"))
      .toEqual({ ok: true, line: "alerted your person" });
    expect(posted).toEqual([{ path: ALERT_PATH, body: { session_id: "sess-1", title: "Deploy blocked", body: "Waiting on DNS" } }]);
  });

  test("--urgent and --link ride along", async () => {
    const { post, posted } = poster({ ok: true, delivered: true });
    const r = await sendAlert(post, { title: "Prod down", urgent: true, link: "/tasks/ct-12" }, "sess-1");
    expect(r.line).toBe("alerted your person (urgent)");
    expect(posted[0].body).toEqual({ session_id: "sess-1", title: "Prod down", urgent: true, link: "/tasks/ct-12" });
  });

  test("a link that is not https or a codecast path is refused before anything is posted", async () => {
    const { post, posted } = poster({ ok: true, delivered: true });
    for (const link of ["http://example.com", "javascript:alert(1)", "//evil.example"]) {
      const r = await sendAlert(post, { title: "t", link }, "sess-1");
      expect(r.ok).toBe(false);
      expect(r.line).toContain("--link must be");
    }
    expect(posted).toHaveLength(0);
  });

  test("outside a session nothing is posted", async () => {
    const { post, posted } = poster({ ok: true, delivered: true });
    const r = await sendAlert(post, { title: "t" }, null);
    expect(r.ok).toBe(false);
    expect(posted).toHaveLength(0);
  });

  test("an empty title is refused before anything is posted", async () => {
    const { post, posted } = poster({ ok: true, delivered: true });
    expect((await sendAlert(post, { title: "   " }, "sess-1")).ok).toBe(false);
    expect(posted).toHaveLength(0);
  });

  test("a refusal prints as it came; a muted alert is not an error", async () => {
    const limited = poster({ ok: false, error: "This session has sent 5 alerts in 10 minutes; try again in 4 minutes" });
    expect(await sendAlert(limited.post, { title: "t" }, "sess-1"))
      .toEqual({ ok: false, line: "Not sent: This session has sent 5 alerts in 10 minutes; try again in 4 minutes" });
    const muted = poster({ ok: true, delivered: false });
    const r = await sendAlert(muted.post, { title: "t" }, "sess-1");
    expect(r.ok).toBe(true);
    expect(r.line).toContain("Not delivered");
  });

  test("a backend without the route says so instead of throwing", async () => {
    const post = async () => { throw new Error("this codecast server has no /cli/alert route, it needs a newer deployment."); };
    const r = await sendAlert(post, { title: "t" }, "sess-1");
    expect(r.ok).toBe(false);
    expect(r.line).toContain("needs a newer deployment");
  });

  test("registers as `alert <title> [body]` with --urgent and --link", () => {
    const program = new Command();
    registerAlertCommand(program, { getCliEndpoint: () => ({ siteUrl: "http://x", apiToken: "t" }), detectCurrentSessionId: () => null });
    const alert = program.commands.find((c) => c.name() === "alert");
    expect(alert?.registeredArguments.map((a) => [a.name(), a.required])).toEqual([["title", true], ["body", false]]);
    expect(alert?.options.map((o) => o.long)).toEqual(["--urgent", "--link"]);
  });

  test("parses argv into the alert it posts", async () => {
    const program = new Command().exitOverride();
    let seen: any = null;
    registerAlertCommand(program, { getCliEndpoint: () => ({ siteUrl: "http://x", apiToken: "t" }), detectCurrentSessionId: () => "sess-9" });
    const alert = program.commands.find((c) => c.name() === "alert")!;
    alert.action((title: string, body: string | undefined, opts: any) => { seen = { title, body, ...opts }; });
    await program.parseAsync(["node", "cast", "alert", "Deploy blocked", "Waiting on DNS", "--urgent", "--link", "https://x.dev/a"]);
    expect(seen).toEqual({ title: "Deploy blocked", body: "Waiting on DNS", urgent: true, link: "https://x.dev/a" });
  });
});
