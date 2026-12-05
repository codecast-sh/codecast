// `cast text me`: posts the text to /cli/text/me with the caller's session,
// and prints the backend's refusal as it came when the person has no paired
// phone or texted STOP.
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { TEXT_ME_PATH, registerTextCommand, textMe } from "./textCommand";

function poster(answer: any) {
  const posted: Array<{ path: string; body: any }> = [];
  const post = async (path: string, body: Record<string, unknown>) => {
    posted.push({ path, body: structuredClone(body) });
    return answer;
  };
  return { post, posted };
}

describe("cast text me", () => {
  test("posts the text and the caller's session to the route", async () => {
    const { post, posted } = poster({ ok: true, message_id: "m1" });
    expect(await textMe(post, "  Deploy is green.  ", "sess-1")).toEqual({ ok: true, line: "texted your person" });
    expect(posted).toEqual([{ path: TEXT_ME_PATH, body: { body: "Deploy is green.", session_id: "sess-1" } }]);
  });

  test("refuses clearly when the person has not paired a phone", async () => {
    const { post } = poster({ ok: false, error: "Your person has not paired a phone. They pair one in codecast under Settings > Phone" });
    const r = await textMe(post, "hi", null);
    expect(r.ok).toBe(false);
    expect(r.line).toBe("Not sent: Your person has not paired a phone. They pair one in codecast under Settings > Phone");
  });

  test("refuses clearly when the person texted STOP", async () => {
    const { post } = poster({ ok: false, error: "Your person texted STOP; codecast does not text them until they text START" });
    expect((await textMe(post, "hi", null)).line).toContain("texted STOP");
  });

  test("an empty text is refused before anything is posted", async () => {
    const { post, posted } = poster({ ok: true });
    expect((await textMe(post, "   ", null)).ok).toBe(false);
    expect(posted).toHaveLength(0);
  });

  test("registers as `text me` taking the text", () => {
    const program = new Command();
    registerTextCommand(program, { getCliEndpoint: () => ({ siteUrl: "http://x", apiToken: "t" }), detectCurrentSessionId: () => null });
    const me = program.commands.find((c) => c.name() === "text")?.commands.find((c) => c.name() === "me");
    expect(me?.registeredArguments.map((a) => a.name())).toEqual(["text"]);
  });
});
