// Every field of a conversation that names the account a trigger's run is held to is hidden from a reader who is not the
// trigger's owner, whether the pin is held (`cc_pin_fixed` true) or a person moved the run off it (false). A session nobody
// pinned shows its accounts as it always did.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { conversationForAccess, stampInboxViewerFields } from "./conversations";
import { ACCOUNT_ERROR_TEXT, ownerPinOverlay } from "./lib/poolLogins";
import { makeChangeTrackedDb } from "./changeLog";
import { makeSyncAckCollector, projectAction } from "./syncLog";
import { T0, pinWorld } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);
const modelPin = { account: "work-account", model: "opus", at: 1, until: 2 };
const pinnedRow = (fixed: boolean | undefined) => ({ user_id: "owner", title: "t", cc_account: "work-account", cc_account_model_pin: modelPin, claude_profile: "claude-go", ...(fixed === undefined ? {} : { cc_pin_fixed: fixed }) });
const startError = 'Not started: no saved account named "work-account" on this machine';
const leaks = (value: unknown) => ["work-account", "claude-go"].filter((n) => JSON.stringify(value ?? null).includes(n));

describe("the fields that name a pinned run's account", () => {
  // The read every conversation query makes: the row for this access, and the accounts laid back on for a reader the owner hides nothing from.
  const read = async (row: any, access: "owner" | "team", viewer: string): Promise<any> => ({ ...conversationForAccess(row, access, viewer), ...(await ownerPinOverlay({ db: null }, row, viewer, access, {})) });

  test.each([true, false])("a team read of a run whose pin is %p names neither, where an unpinned session keeps its account", async (fixed) => {
    expect(leaks(await read(pinnedRow(fixed), "team", "mate"))).toEqual([]);
    expect(await read(pinnedRow(undefined), "team", "mate")).toMatchObject({ cc_account: "work-account", cc_account_model_pin: modelPin });
  });

  test.each([true, false])("a co-owner's read of a run whose pin is %p names neither, and the trigger's owner reads both", async (fixed) => {
    const row: any = pinnedRow(fixed);
    expect(leaks(await read(row, "owner", "someone-else"))).toEqual([]);
    expect(await read(row, "owner", "owner")).toMatchObject({ cc_account: "work-account", cc_account_model_pin: modelPin });
  });

  test.each([true, false])("the sync log's cargo of a run whose pin is %p carries neither to a teammate", (fixed) => {
    const row = { position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert", access_owner: "owner", access_grants: ["team:t1"], patch: { title: "x", cc_account: "work-account", cc_account_model_pin: modelPin, cc_pin_fixed: fixed } } as any;
    const mate = { userId: "mate", heldKeys: new Set(["user:mate", "team:t1"]) };
    expect(projectAction(row, mate, true, {}).patch).toEqual({ title: "x", cc_pin_fixed: fixed });
    expect(projectAction({ ...row, patch: { title: "x", cc_account: "fleet", cc_account_model_pin: modelPin } }, mate, true, {}).patch).toMatchObject({ cc_account: "fleet" });
  });

  // The log's row for a conversation is pruned after 30 days, so the next write starts a new one from its own fields alone.
  const writeAfterPrune = async (fixed: boolean | undefined, fields: Record<string, unknown>) => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work-account", codex_account: "work-account", ...(fixed === undefined ? {} : { cc_pin_fixed: fixed }) }]);
    return w.t.run(async (ctx: any) => {
      const id = w.ids.convs[0];
      const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
      await ctx.db.insert("session_owners", { conversation_id: id, user_id: w.ids.mate, added_by: w.ids.user, added_at: 1 });
      await ctx.db.patch(id, { team_id: team, is_private: false, team_visibility: "full" });
      for (const old of await ctx.db.query("sync_actions").collect()) await ctx.db.delete(old._id);
      await makeChangeTrackedDb(ctx.db, makeSyncAckCollector()).patch(id, fields);
      const rows = (await ctx.db.query("sync_actions").collect()).filter((r: any) => r.entity_id === String(id));
      expect(rows.map((r: any) => r.full)).toEqual(rows.map(() => undefined));
      const seen = (user: string) => projectAction(rows.find((r: any) => r.scope_key === `user:${user}`), { userId: String(user), heldKeys: new Set([`user:${user}`]) }, true, {});
      return { mate: seen(w.ids.mate), owner: seen(w.ids.user) };
    });
  };

  test.each([true, false])("a write of the account alone, on a run whose pin is %p, still carries it to the owner only", async (fixed) => {
    for (const fields of [{ cc_account: "work-second" }, { codex_account: "someone@example.dev" }, { cc_account_model_pin: modelPin }]) {
      const { mate, owner } = await writeAfterPrune(fixed, fields);
      expect(mate.patch).toEqual({ cc_pin_fixed: fixed });
      expect(owner.patch).toEqual({ ...fields, cc_pin_fixed: fixed });
    }
    const gone = await writeAfterPrune(fixed, { cc_account: undefined });
    expect([gone.mate.patch, gone.mate.unset, gone.owner.unset]).toEqual([{ cc_pin_fixed: fixed }, undefined, ["cc_account"]]);
  });

  test.each([true, false])("a write of the start error alone, on a run whose pin is %p, reads as a fixed text to a teammate", async (fixed) => {
    const { mate, owner } = await writeAfterPrune(fixed, { session_error: startError });
    expect(mate.patch).toEqual({ session_error: ACCOUNT_ERROR_TEXT, cc_pin_fixed: fixed });
    expect(owner.patch).toEqual({ session_error: startError, cc_pin_fixed: fixed });
    expect((await writeAfterPrune(undefined, { session_error: startError })).mate.patch).toEqual({ session_error: startError });
    expect((await writeAfterPrune(fixed, { session_error: "Connection refused" })).mate.patch).toMatchObject({ session_error: "Connection refused" });
  });

  test("an unpinned session's account rides as before, and a write of anything else names no pin", async () => {
    expect((await writeAfterPrune(undefined, { cc_account: "work-second" })).mate.patch).toEqual({ cc_account: "work-second" });
    expect((await writeAfterPrune(true, { title: "new" })).mate.patch).toEqual({ title: "new" });
  });
});

describe("the inbox row a co-owner reads", () => {
  const stamped = async (conv: any, viewer: string) => {
    const row: any = conv.session_error ? { session_error: conv.session_error } : {};
    await stampInboxViewerFields(row, { ...conv, codex_account: "codex-acct", user_id: "owner" }, viewer as any, null, async () => ({ name: "A", email: "a@x.com" }));
    return row;
  };

  test("names no account when the run carries a pin, held or moved", async () => {
    for (const fixed of [true, false]) {
      const row = await stamped({ cc_account: "work-account", cc_pin_fixed: fixed }, "mate");
      expect(row.cc_account).toBeNull();
      expect(row.codex_account).toBeNull();
    }
  });

  test("nor does its start error, which the owner and the readers of an unpinned session read as written", async () => {
    const said = async (fixed: boolean | undefined, viewer: string) => (await stamped({ cc_account: "work-account", cc_pin_fixed: fixed, session_error: startError }, viewer)).session_error;
    expect([await said(true, "mate"), await said(false, "mate")]).toEqual([ACCOUNT_ERROR_TEXT, ACCOUNT_ERROR_TEXT]);
    expect([await said(true, "owner"), await said(undefined, "mate")]).toEqual([startError, startError]);
  });

  test("keeps the accounts of a session nobody pinned, as before, and of the owner's own row", async () => {
    const plain = await stamped({ cc_account: "work-account" }, "mate");
    expect(plain).toMatchObject({ cc_account: "work-account", codex_account: "codex-acct" });
    expect((await stamped({ cc_account: "work-account", cc_pin_fixed: true }, "owner")).cc_account).toBe("work-account");
  });
});

describe("the pin a co-owner's resume is told", () => {
  async function world(fixed: boolean) {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: fixed, cc_account_auto: false }]);
    await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
      for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
      await ctx.db.insert("api_tokens", { user_id: w.ids.mate, token_hash: await hashToken(MATE_TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
      await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
    });
    return w;
  }

  test.each([true, false])("names no account when the run's pin is %p, and the owner still gets it", async (fixed) => {
    const w = await world(fixed);
    const mate: any = await w.t.mutation(api.accountSwitch.pinForResume, { api_token: MATE_TOKEN, conversation_id: w.ids.convs[0], device_id: "dev" });
    expect(mate).not.toBeNull();
    expect(mate.cc_account).toBeNull();
    expect(((await w.as.mutation(api.accountSwitch.pinForResume, { conversation_id: w.ids.convs[0], device_id: "dev" })) as any).cc_account).toBe(fixed ? "work" : "fleet"); // a moved run is no longer held, so its own resume rewrites a parked pin as ever
  });
});
