// `cast text <me|@handle>`: posts the recipient, text and caller's session to
// /cli/text/send, and prints the backend's refusal as it came.
import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { TEXT_SEND_PATH, registerTextCommand, textPerson } from "./textCommand";

function poster(answer: any) {
  const posted: Array<{ path: string; body: any }> = [];
  const post = async (path: string, body: Record<string, unknown>) => {
    posted.push({ path, body: structuredClone(body) });
    return answer;
  };
  return { post, posted };
}

describe("cast text", () => {
  test("texts the caller's own person, and says the reply comes back here", async () => {
    const { post, posted } = poster({ ok: true, message_id: "m1", to: "me" });
    expect(await textPerson(post, "me", "  Deploy is green.  ", "sess-1")).toEqual({ ok: true, line: "texted your person; their reply comes back to this session" });
    expect(posted).toEqual([{ path: TEXT_SEND_PATH, body: { to: "me", body: "Deploy is green.", session_id: "sess-1" } }]);
  });

  test("texts a teammate by handle and names them", async () => {
    const { post, posted } = poster({ ok: true, message_id: "m2", to: "@jason" });
    expect((await textPerson(post, "@jason", "Checks are red", null)).line).toBe("texted @jason");
    expect(posted[0].body).toEqual({ to: "@jason", body: "Checks are red" });
  });

  test("prints the server's refusal as it came", async () => {
    const { post } = poster({ ok: false, error: "@jason has not paired a phone with codecast, so they can't get texts" });
    const r = await textPerson(post, "@jason", "hi", null);
    expect(r).toEqual({ ok: false, line: "Not sent: @jason has not paired a phone with codecast, so they can't get texts" });
  });

  test("an empty text is refused before anything is posted", async () => {
    const { post, posted } = poster({ ok: true });
    expect((await textPerson(post, "me", "   ", null)).ok).toBe(false);
    expect(posted).toHaveLength(0);
  });

  test("registers as `text <who> [text...]`, so `cast text me ...` still parses", () => {
    const program = new Command();
    registerTextCommand(program, { getCliEndpoint: () => ({ siteUrl: "http://x", apiToken: "t" }), detectCurrentSessionId: () => null } as any);
    const text = program.commands.find((c) => c.name() === "text");
    expect(text?.registeredArguments.map((a) => a.name())).toEqual(["who", "text"]);
  });
});
