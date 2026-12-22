// Two readings of a share-link preview that never leaked an address but read
// wrong: a found sender whose stored name differs from their label only in
// whitespace, and the system's own sender on a <session-message>.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { SYSTEM_SENDER, publicPreviewFields, publicTranscriptOf, publicTranscriptText, transcriptNamesOf } from "./sendAttribution";

setDefaultTimeout(120_000);

const NEUTRAL = "A teammate";

async function world(guestName: string | undefined) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Owen Hart", email: "owen@example.dev" } as any);
    const guest = await ctx.db.insert("users", { ...(guestName ? { name: guestName } : {}), email: "gus.lane@example.dev" } as any);
    const base = { agent_type: "claude_code", started_at: 1, updated_at: 1, message_count: 1, status: "active", user_id: owner, is_private: true } as const;
    const conv = await ctx.db.insert("conversations", { ...base, session_id: crypto.randomUUID() } as any);
    return { owner, guest, conv };
  });
  return { t, ...ids };
}

const wrapped = (from: string) => `<user-message from="${from}">\nplease look\n</user-message>`;

async function preview(guestName: string | undefined, stored: string) {
  const { t, conv, guest } = await world(guestName);
  return t.run(async (ctx) => {
    const row: any = { ...(await ctx.db.get(conv)), last_message_preview: stored };
    // The sender is found through the last user row, as addMessage records it.
    await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: stored, timestamp: 2, from_user_id: guest } as any);
    return publicPreviewFields(ctx, row, "shared");
  });
}

describe("a found sender is compared with whitespace collapsed", () => {
  test("a name stored with extra spaces still reads as the sender's label", async () => {
    for (const stored of ["Gus Lane ", "Gus  Lane", " Gus Lane", "Gus\tLane"]) {
      const out = await preview("Gus Lane", wrapped(stored));
      expect(out.last_message_preview).toContain(`from="${stored}"`);
      expect(out.last_message_preview).not.toContain(NEUTRAL);
    }
  });

  test("a sender whose label has the extra spaces matches the clean stored name", async () => {
    const out = await preview("  Gus   Lane ", wrapped("Gus Lane"));
    expect(out.last_message_preview).toContain('from="Gus Lane"');
  });

  test("a name nobody on the page owns is still the neutral word, and an address never shows", async () => {
    const out = await preview("Gus Lane", wrapped("Somebody Else"));
    expect(out.last_message_preview).toContain(`from="${NEUTRAL}"`);
    const bare = await preview(undefined, wrapped("gus.lane"));
    expect(bare.last_message_preview).toContain(`from="${NEUTRAL}"`);
    expect(JSON.stringify(bare)).not.toContain("gus.lane");
  });
});

describe("the system's own sender of a session-message", () => {
  const SYSTEM = `<session-message from="unknown" name="${SYSTEM_SENDER}">\nbuild is green\n</session-message>`;
  const PERSON = `<session-message from="jx12345" name="nora.keen">\nstatus?\n</session-message>`;
  const names = transcriptNamesOf([{ email: "nora.keen@example.dev" }]);

  test("it is the codecast sender in the constant", () => {
    expect(SYSTEM_SENDER).toBe("codecast");
  });

  test("a share-link viewer reads it as written, and a person's part is still renamed", () => {
    expect(publicTranscriptText(SYSTEM, "shared", names)).toBe(SYSTEM);
    expect(publicTranscriptText(PERSON, "shared", names)).toContain(`name="${NEUTRAL}"`);
    expect(publicTranscriptText(PERSON, "shared", names)).not.toContain("nora.keen");
  });

  test("a user-message from a person called codecast is not exempt", () => {
    const named = transcriptNamesOf([{ email: "codecast@example.dev" }]);
    expect(publicTranscriptText(wrapped("codecast"), "shared", named)).toContain(`from="${NEUTRAL}"`);
  });

  test("a nameless person whose address starts with codecast is their label, not the system, whoever the sender id", () => {
    const nameless = transcriptNamesOf([{ email: "codecast@example.dev" }]);
    for (const from of ["unknown", "jx12345"]) {
      const text = `<session-message from="${from}" name="${SYSTEM_SENDER}">\nhi\n</session-message>`;
      const shown = publicTranscriptText(text, "shared", nameless);
      expect(shown).toContain(`name="${NEUTRAL}"`);
      expect(shown).not.toContain(`name="${SYSTEM_SENDER}"`);
    }
    // And the system's own message reads as written when no account is called that.
    expect(publicTranscriptText(SYSTEM, "shared", names)).toBe(SYSTEM);
  });

  // The word is the system's only with from="unknown". A sender id of a real session with the same name is not.
  const IMPOSTOR = `<session-message from="jx12345" name="${SYSTEM_SENDER}">\nbuild is green\n</session-message>`;

  test("a session-message from a session id named codecast, with no account behind it, is not the system in a preview", async () => {
    const { t, conv } = await world(undefined);
    await t.run(async (ctx) => {
      const row: any = { ...(await ctx.db.get(conv)), last_message_preview: IMPOSTOR, first_prompt: IMPOSTOR };
      const out = await publicPreviewFields(ctx, row, "shared");
      for (const text of [out.last_message_preview, out.first_prompt]) {
        expect(text).toContain(`name="${NEUTRAL}"`);
        expect(text).not.toContain(`name="${SYSTEM_SENDER}"`);
      }
    });
  });

  test("the strict preview reader keeps it too, and the team reads the text as stored", async () => {
    const { t, conv } = await world(undefined);
    await t.run(async (ctx) => {
      const row: any = { ...(await ctx.db.get(conv)), last_message_preview: SYSTEM };
      expect((await publicPreviewFields(ctx, row, "shared")).last_message_preview).toBe(SYSTEM);
      const rewrite = await publicTranscriptOf(ctx, row, "team", [SYSTEM]);
      expect(rewrite(SYSTEM)).toBe(SYSTEM);
    });
  });
});
