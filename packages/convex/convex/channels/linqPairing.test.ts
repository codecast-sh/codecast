// Pairing a phone by token: the code the screen shows, texted from the phone,
// pairs that number with the signed-in person who asked. Also STOP, UNPAIR and
// replacing a phone around it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "../_generated/api";
import { PAIR_CODE_BAD_REPLY, pairedReply, pairTokenIn } from "../lib/linqProtocol";
import { PAIR_CODES_PER_USER_PER_HOUR, WRONG_CODES_PER_HOUR } from "./linqInbound";
import { stageTextAlert } from "../lib/textRail";
import { purgeAccountPass } from "../accountDelete";
import { LINE, PHONE, CHAT, world, drain, inbound, rows, outbound, sends, sentText, pair, clearCalls, fakeLinq } from "./linq.testkit";

setDefaultTimeout(120_000);
fakeLinq();

describe("pairing by token", () => {
  const phone = api.channels.linqInbound;
  const another = "+14155550101";

  test("spaces anywhere in the prefix and body, mixed case and edited wording still identify one token", () => {
    expect(pairTokenIn("Pair this one, please! (c C 7 - a bCd E F G H - j k m n)")).toBe("CC7ABCDEFGHJKMN");
    expect(pairTokenIn("cc Jane and Steve")).toBeNull();
  });

  test("the confirmation identifies a partial profile without revealing the address through the name", () => {
    expect(pairedReply({ email: "ash@example.dev" })).toContain("paired with a***@example.dev on codecast");
    expect(pairedReply({ name: "ash@example.dev", email: "ash@example.dev" })).not.toContain("ash@example.dev");
    expect(pairedReply({ name: "Ash" })).toContain("paired with Ash on codecast");
    expect(pairedReply({ github_username: "Ash" })).toContain("paired with @ash on codecast");
    expect(pairedReply({ _id: "users_abcdef" })).toContain("paired with @person-abcdef on codecast");
  });

  test("only the signed-in caller gets the token, and only the latest hash lives for 15 minutes", async () => {
    const { t, ash } = await world();
    await expect(t.mutation(phone.startTokenPairing, {})).rejects.toThrow("Not authenticated");
    const as = t.withIdentity({ subject: ash });
    const first = await as.mutation(phone.startTokenPairing, {});
    const before = Date.now();
    const { result: next, ...acks } = await as.mutation(api.dispatch.dispatch, { action: "startPhoneTokenPairing", args: [], ack_positions: true });
    expect(JSON.stringify(acks)).not.toContain(next.token);
    expect(next.line).toBe(LINE);
    expect(next.pairing_id).toBeString();
    expect(next.pairing_id).not.toBe(first.pairing_id);
    expect(next.token).toMatch(/^CC7(-[23456789ABCDEFGHJKMNPQRTUVWXYZ]{4}){3}$/);
    expect(next.expires_at).toBeGreaterThanOrEqual(before + 900_000);
    expect(next.expires_at).toBeLessThanOrEqual(Date.now() + 900_000);
    const stored = await t.run((ctx) => ctx.db.query("phone_pair_tokens").collect());
    expect(stored).toHaveLength(1);
    const { token_hash } = stored[0];
    expect(token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored[0]).toMatchObject({ user_id: ash, expires_at: next.expires_at });
    const state = await as.query(phone.myPhone, {});
    expect(state).toMatchObject({ verified: false, handle: null, pairing_id: next.pairing_id, pairing_until: next.expires_at });
    expect(JSON.stringify([stored, state])).not.toContain(next.token);
    expect(JSON.stringify(state)).not.toContain(token_hash);
    expect((await inbound(t, first.token)).body.outcome).toBe("pair_code_bad");
    const edited = next.token.toLowerCase().replaceAll("-", "  ");
    expect((await inbound(t, `Hello! Pair this phone please (${edited}). Thanks!`)).body.outcome).toBe("paired");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: true, handle: PHONE, pairing_until: null });
    const confirmation = sentText(sends()[1]);
    for (const part of ["Ash", "a***@example.dev", "agent that asked", "personal agent", "UNPAIR", "STOP"]) expect(confirmation).toContain(part);
    expect(confirmation).not.toContain("ash@example.dev");
    expect((await inbound(t, next.token, { from: another })).body.outcome).toBe("pair_code_bad");
    expect((await inbound(t, next.token)).body.outcome).toBe("pair_code_bad");
    expect(await t.run((ctx) => ctx.db.query("phone_pair_tokens").collect())).toHaveLength(0);
    expect((await rows(t)).filter((r: any) => r.direction === "inbound").every((r: any) => r.body === "[pairing code]")).toBe(true);
    expect(await t.run((ctx) => ctx.db.query("pending_messages").collect())).toHaveLength(0);
  });

  test("only the issuing account can cancel the current token and the original phone stays intact", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const as = t.withIdentity({ subject: ash });
    await as.mutation(phone.updateTextSettings, { text_from_team: false, text_deploy_failed: true });
    const original = await as.query(phone.myPhone, {});
    const stale = await as.mutation(phone.startTokenPairing, {});
    const current = await as.mutation(phone.startTokenPairing, {});
    const jo = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
    const args = { pairing_id: current.pairing_id };
    await expect(t.mutation(phone.cancelTokenPairing, args)).rejects.toThrow("Not authenticated");
    expect(await t.withIdentity({ subject: jo }).mutation(phone.cancelTokenPairing, args)).toBe(false);
    expect(await as.mutation(phone.cancelTokenPairing, { pairing_id: stale.pairing_id })).toBe(false);
    expect(await as.query(phone.myPhone, {})).toMatchObject(args);
    expect(await as.mutation(api.dispatch.dispatch, { action: "cancelPhoneTokenPairing", args: [current.pairing_id] })).toBe(true);
    expect(await as.mutation(phone.cancelTokenPairing, args)).toBe(false);
    expect((await inbound(t, current.token, { from: another })).body.outcome).toBe("pair_code_bad");
    expect(await as.query(phone.myPhone, {})).toEqual(original);
  });

  test("a held bad-code reply cannot go out after an unpaired sender texts STOP", async () => {
    const { t } = await world();
    await t.run(async (ctx) => {
      const line = await ctx.db.query("linq_lines").unique();
      await ctx.db.patch(line!._id, { reputation_state: "DELIVERY_LIMITED" });
    });
    expect((await inbound(t, "CC7-ABCD-EFGH-JKMN")).body.outcome).toBe("pair_code_bad");
    const [held] = await outbound(t);
    expect(held.status).toBe("held");
    expect(held.phone_link_id).toBeUndefined();
    await inbound(t, "STOP");
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: held._id })).toEqual({ go: false, reason: "opted out" });
    const stop = (await outbound(t)).find((row: any) => row.kind === "compliance");
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: stop._id })).toMatchObject({ go: true });
  });

  test("an inactive line cannot issue or accept a token", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const { token } = await as.mutation(phone.startTokenPairing, {});
    await t.run(async (ctx) => {
      const line = await ctx.db.query("linq_lines").unique();
      await ctx.db.patch(line!._id, { active: false });
    });
    await expect(as.mutation(phone.startTokenPairing, {})).rejects.toThrow("unavailable");
    expect((await inbound(t, token)).body.outcome).toBe("not_our_line");
    expect(await rows(t)).toHaveLength(0);
  });

  test("a legacy code stays bound to its number and unpair cancels outstanding tokens", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const { code } = await as.mutation(phone.startPairing, { handle: PHONE });
    expect((await inbound(t, code, { from: another })).body.outcome).toBe("pair_code_bad");
    expect((await inbound(t, code)).body.outcome).toBe("paired");
    const { token } = await as.mutation(phone.startTokenPairing, {});
    await as.mutation(phone.unpair, {});
    expect((await inbound(t, token)).body.outcome).toBe("pair_code_bad");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: false, handle: null, pairing_until: null });
  });

  test("the legacy and token methods share the same hourly allowance", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    await as.mutation(phone.startPairing, { handle: PHONE });
    for (let i = 1; i < PAIR_CODES_PER_USER_PER_HOUR; i++) await as.mutation(phone.startTokenPairing, {});
    await expect(as.mutation(phone.startTokenPairing, {})).rejects.toThrow("Too many pairing codes");
    await expect(as.mutation(phone.startPairing, { handle: another })).rejects.toThrow("Too many pairing codes");
  });

  test("wrong and expired tokens share a per-sender budget, then even a valid token gets no reply", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const expired = await as.mutation(phone.startTokenPairing, {});
    await t.run(async (ctx) => {
      const row = await ctx.db.query("phone_pair_tokens").unique();
      await ctx.db.patch(row!._id, { expires_at: Date.now() });
    });
    expect((await inbound(t, expired.token)).body.outcome).toBe("pair_code_bad");
    for (let i = 1; i < WRONG_CODES_PER_HOUR; i++) {
      expect((await inbound(t, "CC7-ABCD-EFGH-JKMN")).body.outcome).toBe("pair_code_bad");
    }
    const { token } = await as.mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token)).body.outcome).toBe("pair_limited");
    expect(sends()).toHaveLength(WRONG_CODES_PER_HOUR);
    expect(sends().every((call) => sentText(call) === PAIR_CODE_BAD_REPLY)).toBe(true);
    expect((await inbound(t, token, { from: another })).body.outcome).toBe("paired");
  });

  test("signature, line, group, sender and consent checks precede pairing", async () => {
    const { t, ash } = await world();
    const as = t.withIdentity({ subject: ash });
    const { token } = await as.mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token, { sign: "bad" })).status).toBe(401);
    expect((await inbound(t, token, { line: another })).body.outcome).toBe("not_our_line");
    expect((await inbound(t, token, { group: true })).body.outcome).toBe("group");
    expect((await inbound(t, token, { from: "user@example.org" })).body.outcome).toBe("pair_code_bad");
    expect((await inbound(t, "STOP")).body.outcome).toBe("stop");
    expect((await inbound(t, "HELP")).body.outcome).toBe("help");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ pairing_opted_out: false });
    const texts = sends().length;
    expect((await inbound(t, token)).body.outcome).toBe("opted_out");
    expect(sends()).toHaveLength(texts);
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: false, pairing_opted_out: true });
    expect(JSON.stringify(await rows(t))).not.toContain(token);
    expect((await inbound(t, "START")).body.outcome).toBe("start");
    expect((await inbound(t, `Pair my phone with codecast: ${token}`)).body.outcome).toBe("paired");
    await inbound(t, "STOP");
    const retry = await as.mutation(phone.startTokenPairing, {});
    expect(await as.query(phone.myPhone, {})).toMatchObject({ pairing_opted_out: false });
    expect((await inbound(t, retry.token)).body.outcome).toBe("opted_out");
    await inbound(t, "START");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: true, pairing_id: retry.pairing_id });
    expect((await inbound(t, retry.token)).body.outcome).toBe("paired");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ verified: true, pairing_id: null, pairing_until: null });
  });

  for (const action of ["UNPAIR", "replace", "account deletion"]) {
    test(`a legacy STOP survives ${action} until the old number texts START`, async () => {
      const { t, ash } = await world();
      const as = t.withIdentity({ subject: ash });
      await t.run(async (ctx) => {
        await ctx.db.insert("phone_links", {
          user_id: ash, handle: PHONE, linq_chat_id: CHAT, verified_at: 1, opted_out_at: 2, created_at: 1, updated_at: 2,
        });
        await ctx.db.insert("channel_messages", {
          direction: "inbound", kind: "compliance", status: "ignored", handle: PHONE, body: "STOP", created_at: 2, updated_at: 2,
        });
      });
      let nextOwner = ash;
      if (action === "account deletion") {
        await t.run(async (ctx) => {
          while (await purgeAccountPass(ctx, ash));
        });
        nextOwner = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
        expect(await t.run((ctx) => ctx.db.query("phone_links").collect())).toHaveLength(0);
      } else if (action === "UNPAIR") {
        expect((await inbound(t, "UNPAIR")).body.outcome).toBe("unpaired");
      } else {
        const replacement = await as.mutation(phone.startTokenPairing, {});
        expect((await inbound(t, replacement.token, { from: another, chat: "other" })).body.outcome).toBe("paired");
      }
      const { token } = await t.withIdentity({ subject: nextOwner }).mutation(phone.startTokenPairing, {});
      expect((await inbound(t, token)).body.outcome).toBe("opted_out");
      expect((await inbound(t, "START")).body.outcome).toBe("start");
      expect((await inbound(t, token)).body.outcome).toBe("paired");
    });
  }

  test("a verified phone stays put until its owner texts UNPAIR alone", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const jo = await t.run((ctx) => ctx.db.insert("users", { name: "Jo" }));
    const asJo = t.withIdentity({ subject: jo });
    const { token } = await asJo.mutation(phone.startTokenPairing, {});
    const links = () => t.run((ctx) => ctx.db.query("phone_links").collect());
    const before = await links();
    expect((await inbound(t, token)).body.outcome).toBe("pair_conflict");
    expect(sentText(sends()[0])).toContain("another codecast account");
    expect(sentText(sends()[0])).toContain("UNPAIR");
    expect(await links()).toEqual(before);
    expect((await inbound(t, "how do I unpair?")).body.outcome).toBe("delivered");
    expect((await inbound(t, "  uNpAiR ")).body.outcome).toBe("unpaired");
    expect(sentText(sends().at(-1)!)).toContain("no longer paired");
    expect(await links()).toHaveLength(0);
    expect((await inbound(t, token)).body.outcome).toBe("paired");
    expect(await asJo.query(phone.myPhone, {})).toMatchObject({ verified: true, handle: PHONE });
  });

  test("STOP on the old number cannot suppress a queued alert to the replacement phone", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const id = await t.run(({ db }) => stageTextAlert({ db }, ash, { kind: "blocked", body: "Waiting for you" }));
    const { token } = await t.withIdentity({ subject: ash }).mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token, { from: another, chat: "new-chat" })).body.outcome).toBe("paired");
    await inbound(t, "STOP");
    await t.run((ctx) => ctx.db.patch(id!, { due_at: 1 }));
    await t.mutation(internal.channels.textRail.flush, { message_id: id! });
    await drain(t);
    expect(await t.run((ctx) => ctx.db.get(id!))).toMatchObject({ handle: another, linq_chat_id: "new-chat", status: "sent" });
    expect(sends().at(-1)?.path).toBe("/v3/chats/new-chat/messages");
    // A row already flushed by an older server can still have the old handle.
    await t.run((ctx) => ctx.db.patch(id!, { handle: PHONE, status: "held" }));
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: id! })).toMatchObject({ go: true, chatId: "new-chat" });
  });

  test("UNPAIR confirms after STOP without resuming ordinary replies", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    await inbound(t, "STOP");
    clearCalls();
    expect((await inbound(t, "UNPAIR")).body.outcome).toBe("unpaired");
    expect(sends()).toHaveLength(1);
    expect(sentText(sends()[0])).toContain("no longer paired");
    expect((await inbound(t, "hello")).body.outcome).toBe("opted_out");
    expect(sends()).toHaveLength(1);
  });

  test("replacing a phone keeps all four settings and stops pending sends to the previous chat", async () => {
    const { t, ash } = await world();
    await pair(t, ash);
    const as = t.withIdentity({ subject: ash });
    const settings = { text_decisions: false, text_blocked: false, text_deploy_failed: true, text_from_team: false };
    await as.mutation(phone.updateTextSettings, settings);
    const queued = await t.run(async (ctx) => {
      const old = await ctx.db.query("phone_links").unique();
      return ctx.db.insert("channel_messages", { direction: "outbound", kind: "text", status: "sending", phone_link_id: old!._id, linq_chat_id: CHAT, body: "private", created_at: 1, updated_at: 1 });
    });
    const { token } = await as.mutation(phone.startTokenPairing, {});
    expect((await inbound(t, token, { from: another, chat: "new-chat" })).body.outcome).toBe("paired");
    expect(await as.query(phone.myPhone, {})).toMatchObject({ ...settings, verified: true, handle: another });
    expect(await t.run((ctx) => ctx.db.query("phone_links").collect())).toHaveLength(1);
    expect(await t.query(internal.channels.linq.planDelivery, { message_id: queued })).toMatchObject({ go: false });
    expect((await inbound(t, "hello")).body.outcome).toBe("stranger");
  });
});
