// Every field of a conversation that names the account a trigger's run is held to is hidden from a reader who is not the
// trigger's owner, whether the pin is held (`cc_pin_fixed` true) or a person moved the run off it (false). A session nobody
// pinned shows its accounts as it always did.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { conversationForAccess, stampInboxViewerFields } from "./conversations";
import { ownerPinOverlay } from "./lib/poolLogins";
import { projectAction } from "./syncLog";
import { T0, pinWorld } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);
const modelPin = { account: "work-account", model: "opus", at: 1, until: 2 };
const pinnedRow = (fixed: boolean | undefined) => ({ user_id: "owner", title: "t", cc_account: "work-account", cc_account_model_pin: modelPin, claude_profile: "claude-go", ...(fixed === undefined ? {} : { cc_pin_fixed: fixed }) });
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
});

describe("the inbox row a co-owner reads", () => {
  const stamped = async (conv: any, viewer: string) => {
    const row: any = {};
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
