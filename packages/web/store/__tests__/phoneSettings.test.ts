import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import type { MyPhone } from "../phoneSettingsSlice";
import { agentLeavesTeam, liveAgentBlock, makeAgentPrivate, pairingText, phoneScreen, smsLink } from "../../lib/phoneSettings";

// Settings › Phone in the store (myPhone, localFirst): a pairing press shows
// the number as pairing in the same tick and hands the server's code back to
// the window that pressed; the feed flips it to paired; the text-kind
// switches and unpair paint first and hold through a stale push; the agent
// fix rides the session header's own setPrivacy and the screen reads the
// conversation row it changed.
const LINE = "+14155550000";
const AGENT = "k17anchorconversation";
const base = (over: Partial<MyPhone> = {}): MyPhone => ({
  line: LINE, handle: null, verified: false, opted_out: false, pairing_until: null,
  text_decisions: true, text_blocked: true, text_deploy_failed: false,
  agent_id: AGENT as any, agent_block: null, ...over,
});
const st = () => useInboxStore.getState();
const push = (p: MyPhone) => st().syncTable("myPhone", p as any);

describe("Settings › Phone", () => {
  const owner = {};
  let calls: Array<{ action: string; args: any[] }>;
  let answer: (action: string) => unknown;

  beforeEach(() => {
    calls = [];
    answer = () => null;
    useInboxStore.setState({ myPhone: base(), pending: {}, conversations: {}, sessions: {} } as any);
    st()._setDispatch(async (action: string, args: any[]) => {
      calls.push({ action, args });
      return answer(action);
    }, { owner });
  });
  afterEach(() => st()._clearDispatch(owner));

  it("returns a token to the caller without storing it or sending a number", async () => {
    const pairing = { pairing_id: "fixture-id", token: "CC7-ABCD-EFGH-JKMN", expires_at: Date.now() + 900_000, line: LINE };
    answer = () => pairing;
    expect(await st().startPhoneTokenPairing()).toEqual(pairing);
    expect(calls).toEqual([{ action: "startPhoneTokenPairing", args: [] }]);
    expect(st().myPhone).toEqual(base());
  });

  it("pairing shows the typed number as pairing at once, resolves with the code, and the feed flips it to paired", async () => {
    answer = (a) => (a === "startPhonePairing" ? { code: "123456", expires_at: Date.now() + 900_000, line: LINE } : null);
    const started = st().startPhonePairing("(415) 555-1234");
    expect(st().myPhone).toMatchObject({ handle: "+14155551234", verified: false });
    expect(phoneScreen(st().myPhone)).toBe("pairing");
    expect((await started).code).toBe("123456");
    expect(calls).toEqual([{ action: "startPhonePairing", args: ["(415) 555-1234"] }]);
    push(base({ handle: "+14155551234", verified: true }));
    expect(phoneScreen(st().myPhone)).toBe("paired");
  });

  it("a refused pairing rolls the draft back to the form and rejects with the server's words", async () => {
    answer = (a) => {
      if (a === "startPhonePairing") throw new Error("[CONVEX M(dispatch:dispatch)] Uncaught Error: Too many pairing codes. Try again in 12 minutes.");
      return null;
    };
    const started = st().startPhonePairing("+14155551234");
    expect(phoneScreen(st().myPhone)).toBe("pairing");
    await expect(started).rejects.toThrow(/Too many pairing codes/);
    expect(phoneScreen(st().myPhone)).toBe("unpaired");
  });

  it("a text-kind switch holds through a push computed before it landed, and unpair clears the number", async () => {
    push(base({ handle: "+14155551234", verified: true }));
    const write = st().setPhoneTextKinds({ text_deploy_failed: true });
    expect(st().myPhone!.text_deploy_failed).toBe(true);
    push(base({ handle: "+14155551234", verified: true }));
    expect(st().myPhone!.text_deploy_failed).toBe(true);
    await write;
    await st().unpairPhone();
    expect(phoneScreen(st().myPhone)).toBe("unpaired");
    expect(calls.map((c) => c.action)).toEqual(["setPhoneTextKinds", "unpairPhone"]);
  });

  it("opted out is its own state", () => {
    expect(phoneScreen(base({ handle: "+14155551234", verified: true, opted_out: true }))).toBe("opted_out");
    expect(phoneScreen(null)).toBe("loading");
  });

  it("the agent fix goes through setPrivacy and setShareLink, and the screen clears the block from the row", () => {
    const phone = base({ handle: "+14155551234", verified: true, agent_block: "team_visible" });
    push(phone);
    useInboxStore.setState({ conversations: { [AGENT]: { _id: AGENT, is_private: false, team_visibility: "full", share_token: "tok" } } } as any);
    const row = () => (st().conversations as any)[AGENT];
    expect(liveAgentBlock(st().myPhone, row())).toBe("team_visible");
    makeAgentPrivate(st() as any, AGENT, "team_visible");
    expect(row()).toMatchObject({ is_private: true, team_visibility: "private", share_token: null });
    expect(liveAgentBlock(st().myPhone, row())).toBeNull();
    expect(calls.map((c) => [c.action, c.args])).toEqual([["setPrivacy", [AGENT, true]], ["setShareLink", [AGENT, null]]]);
  });

  it("the fix takes the agent from a team only where one can open it: a share link alone does not", () => {
    const held = (row: object) => ({ conversations: { [AGENT]: row }, sessions: {} }) as any;
    const shared = { _id: AGENT, team_id: "t1", is_private: false, team_visibility: "full" };
    const mine = { _id: AGENT, team_id: "t1", is_private: true, team_visibility: "private", share_token: "tok" };
    expect([agentLeavesTeam(held(shared), AGENT, "share_link"), agentLeavesTeam(held(mine), AGENT, "share_link")]).toEqual([true, false]);
    // The server's word, where this window does not hold the row.
    expect(agentLeavesTeam({ conversations: {}, sessions: {} }, AGENT, "team_visible")).toBe(true);
  });

  it("blocks one press cannot clear stay named", () => {
    expect(liveAgentBlock(base({ agent_block: "co_owned" }), { is_private: true, team_visibility: "private" })).toBe("co_owned");
    expect(liveAgentBlock(base({ agent_block: "no_anchor", agent_id: null }), null)).toBe("no_anchor");
  });
});

it("prefills the same message on iPhone, Android and a desktop QR", () => {
  const body = pairingText("CC7-ABCD-EFGH-JKMN");
  const encoded = "Pair%20my%20phone%20with%20codecast%3A%20CC7-ABCD-EFGH-JKMN";
  expect(smsLink(LINE, body, "ios")).toBe(`sms:${LINE}&body=${encoded}`);
  expect(smsLink(LINE, body, "android")).toBe(`sms:${LINE}?body=${encoded}`);
  expect(smsLink(LINE, body, "qr")).toBe(`sms:${LINE}?&body=${encoded}`);
  expect(smsLink(LINE, "A+B & C?", "android")).toEndWith("A%2BB%20%26%20C%3F");
});
