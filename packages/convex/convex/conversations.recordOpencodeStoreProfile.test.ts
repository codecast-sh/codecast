// A daemon that finds a session in an OpenCode profile's own store records the profile on the row: owner's
// token and conversation only, a valid id, never a different profile than the row has, never a clear. The
// server's own rules (a fork refusal) then see it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ANA_TOKEN, EVE_TOKEN, api, finishBackends, seed } from "./originator.testkit";

setDefaultTimeout(60_000);
afterEach(finishBackends);

const MODEL = "opencode-go/kimi-k2.6";

async function row(t: any, id: unknown) {
  const c = await t.run((ctx: any) => ctx.db.get(id));
  return { profile: c.opencode_profile, model: c.opencode_profile_model };
}

describe("conversations:recordOpencodeStoreProfile", () => {
  test("the owner's token sets the profile and the model on a row with none, and a repeat changes nothing", async () => {
    const { t, conv } = await seed();
    const c = await conv({ agent_type: "opencode" });
    const record = (args: Record<string, unknown>) => t.mutation(api.conversations.recordOpencodeStoreProfile, { api_token: ANA_TOKEN, conversation_id: c, ...args });
    expect(await record({ opencode_profile: "work", opencode_profile_model: MODEL })).toEqual({ recorded: true, opencode_profile: "work" });
    expect(await row(t, c)).toEqual({ profile: "work", model: MODEL });
    expect(await record({ opencode_profile: "work", opencode_profile_model: MODEL })).toEqual({ recorded: false, opencode_profile: "work" });
    expect(await row(t, c)).toEqual({ profile: "work", model: MODEL });
  });

  test("a different profile never overwrites the row's, and a model is filled only when the row has none", async () => {
    const { t, conv } = await seed();
    const set = await conv({ agent_type: "opencode", opencode_profile: "go", opencode_profile_model: MODEL });
    const record = (c: unknown, args: Record<string, unknown>) => t.mutation(api.conversations.recordOpencodeStoreProfile, { api_token: ANA_TOKEN, conversation_id: c, ...args });
    expect(await record(set, { opencode_profile: "work", opencode_profile_model: "other/model" })).toEqual({ recorded: false, opencode_profile: "go" });
    expect(await row(t, set)).toEqual({ profile: "go", model: MODEL });
    expect(await record(set, { opencode_profile: "go", opencode_profile_model: "other/model" })).toEqual({ recorded: false, opencode_profile: "go" });
    expect(await row(t, set)).toEqual({ profile: "go", model: MODEL });
    const bare = await conv({ agent_type: "opencode", opencode_profile: "go" });
    expect(await record(bare, { opencode_profile: "go", opencode_profile_model: MODEL })).toEqual({ recorded: true, opencode_profile: "go" });
    expect(await row(t, bare)).toEqual({ profile: "go", model: MODEL });
  });

  test("another account's token is refused and the row stays as it was", async () => {
    const { t, eve, conv } = await seed();
    const mine = await conv({ agent_type: "opencode" });
    const evesOwn = await conv({ agent_type: "opencode", user_id: eve });
    const as = (c: unknown, token: string) => t.mutation(api.conversations.recordOpencodeStoreProfile, { api_token: token, conversation_id: c, opencode_profile: "work" });
    await expect(as(mine, EVE_TOKEN)).rejects.toThrow("Only the session's own account");
    await expect(as(evesOwn, ANA_TOKEN)).rejects.toThrow("Only the session's own account");
    await expect(as(mine, "x".repeat(64))).rejects.toThrow("Unauthorized");
    expect(await row(t, mine)).toEqual({ profile: undefined, model: undefined });
    expect(await row(t, evesOwn)).toEqual({ profile: undefined, model: undefined });
  });

  test("an id or model outside the contract, and a session of another agent, are refused", async () => {
    const { t, conv } = await seed();
    const c = await conv({ agent_type: "opencode" });
    const claude = await conv({ agent_type: "claude_code" });
    const record = (id: unknown, args: Record<string, unknown>) => t.mutation(api.conversations.recordOpencodeStoreProfile, { api_token: ANA_TOKEN, conversation_id: id, ...args });
    await expect(record(c, { opencode_profile: "../etc" })).rejects.toThrow("Unknown OpenCode profile");
    await expect(record(c, { opencode_profile: "work", opencode_profile_model: "a b; rm -rf" })).rejects.toThrow("Unknown OpenCode model");
    await expect(record(claude, { opencode_profile: "work" })).rejects.toThrow("only applies to OpenCode");
    expect(await row(t, c)).toEqual({ profile: undefined, model: undefined });
    expect(await row(t, claude)).toEqual({ profile: undefined, model: undefined });
  });

  test("the server's fork refusal sees the recorded profile", async () => {
    const { t, conv } = await seed();
    const c = await conv({ agent_type: "opencode" });
    const fork = () => t.mutation(api.conversations.forkFromMessage, { conversation_id: c, api_token: ANA_TOKEN });
    await t.mutation(api.conversations.recordOpencodeStoreProfile, { api_token: ANA_TOKEN, conversation_id: c, opencode_profile: "work" });
    await expect(fork()).rejects.toThrow(/an OpenCode profile, which a fork can't carry yet/);
  });
});
