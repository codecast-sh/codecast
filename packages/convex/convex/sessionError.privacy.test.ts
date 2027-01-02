// A failed start puts words on the session row (`session_error`), and some of them name the saved account the person
// started it under: a Claude, Codex or OpenCode profile is often named for the login's address, and one text lists the
// machine's other saved accounts. The row keeps the account from a teammate who may not read it (readsSessionAccount), so
// the error may not hand it back. This reads every text a start refusal writes as the person whose machine it is, and as
// a teammate and a co-owner, through the real writers and the real readers.
//
// With made-up people: Mia hides her address and her session is on her saved account `mia.cole`; Tess is a teammate,
// Ada a co-owner of the session, Noor hides nothing.

import { afterAll, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { ACCOUNT_ERROR_TEXT, sessionErrorFor } from "./lib/poolLogins";
import { claudeProfileStart } from "./sessionLaunch";
import { codexProfileStart } from "./codexProfileLaunch";
import { opencodeProfileStart } from "./opencodeProfileLaunch";
import { projectAction } from "./syncLog";
import { collectLiveActivitySessions } from "./lib/liveActivitySessions";
import { PANE_REFUSED_ERROR } from "./lib/paneRefusal";
import { waitingForPreparerError } from "./cloudPlacement";
import { checkoutInUseMessage, SAFETY_BANNER_PREFIX } from "@codecast/shared/contracts";
import { startAccountProblem } from "../../cli/src/ccAccounts";
import { ClaudeProfileUnavailableError } from "../../cli/src/claudeProfileLaunch";
import { CodexProfilePaneError, CodexProfileUnavailableError } from "../../cli/src/codexProfileLaunch";
import { profileServerMessage } from "../../cli/src/codexProfileServers";
import { OpencodeProfileUnavailableError } from "../../cli/src/opencodeProfileLaunch";
import { missingFolderError, noLocalCheckoutError } from "../../cli/src/resumePlacement";
import { isolateCodecastDir } from "../../cli/src/test-helpers/codecastDir";

// The CLI texts list the accounts saved on the machine that runs the test, so the whole file reads an empty folder.
// Here and not in a hook: some of the texts are built while the file loads.
const state = isolateCodecastDir();
afterAll(() => state.restore());

const NAME = "mia.cole";
const OTHER = "mia.sideclient";
const POOLED = "pool-ada.admin";
const MADE_UP = [NAME, OTHER, POOLED, "ada.admin", "saved:"];
const TOKENS = { mia: "tok-mia-session-error", tess: "tok-tess-session-error" };

// What the CLI says on a failed start, from the CLI's own constructors where a machine is not needed to make them.
// The texts name `name`: the row's own account, or one an older start named that the row no longer holds.
const accountTexts = (name: string): Record<string, string> => {
  const noSaved = startAccountProblem({ cc_account_required: true, cc_account: name })!;
  const notAName = startAccountProblem({ cc_account_required: true, cc_account: `${name} x` })!;
  // pinnedAccountProblem for a saved profile with no token, the list of the machine's other accounts, and the daemon's inline wording.
  const noCredential = `account "${name}" has no launch credential on this machine. Sign into it again from Settings, or run: cast accounts token ${name}`;
  const listsOthers = `no saved account named "${name}" on this machine (saved: ${OTHER}, mia.third). Sign into it, then run: cast accounts save ${name}`;
  return {
    "a start for an account this machine does not have": `Not started: ${noSaved}`,
    "a start for an account whose name is no profile name": `Not started: ${notAName}`,
    "a start for an account without a launch credential": `Not started: ${noCredential}`,
    "a start that lists the machine's other saved accounts": `Not started: ${listsOthers}`,
    "a Claude profile that is gone": new ClaudeProfileUnavailableError(name).message,
    "a Codex profile that is gone": new CodexProfileUnavailableError(name).message,
    "a Codex profile that runs only in the app-server": new CodexProfilePaneError(name).message,
    "a Codex profile whose server did not come up": profileServerMessage(name),
    "an OpenCode profile that is gone": new OpencodeProfileUnavailableError(name).message,
    "an OpenCode profile that was removed": `This session lived in OpenCode profile "${name}", which was removed from this machine. Restore the profile, or start a new session: it is not resumed, forked or rebuilt on this machine's own login.`,
    "an OpenCode profile with no copy of the session": `Can't resume this session under OpenCode profile "${name}": the profile has no copy of it, and rebuilding one is not supported for profiles yet.`,
    "a warning about the account the session asked for": `cc_account "${name}" requested but its saved login has no launch credential (sign into it again from Settings) — launching on the keychain login`,
  };
};
/** Every text that names the account the row holds. */
const ACCOUNT_TEXTS = accountTexts(NAME);

/** Errors that name no account: they reach everyone as written. */
const ORDINARY_TEXTS: Record<string, string> = {
  "no checkout of the repo": noLocalCheckoutError("https://example.com/org/app.git", "/Users/mia/app"),
  "a folder this machine lacks": missingFolderError("/Users/mia/app"),
  "a refused pane": PANE_REFUSED_ERROR,
  "a busy host checkout": checkoutInUseMessage("/srv/app", { conversation_id: "k1", short_id: "ab12", title: "Fix the build", status: "active" } as never),
  "a host that is not up": waitingForPreparerError({ label: "Mia's laptop", platform: "darwin" }),
  "an API error": 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
  "a safety stop": `${SAFETY_BANNER_PREFIX} misalignment_policy_violation · This request was blocked by our safety systems. Reason: Potentially unintended activity.`,
  "an update notice": "Update codecast on this machine to start sessions under a Claude provider profile",
  "a stopped start": "Not started: stopped before it opened",
};

async function world(opts: { miaHides?: boolean } = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const now = Date.now();
    const mia = await ctx.db.insert("users", { name: "Mia", email: "mia.cole@example.com", ...(opts.miaHides === false ? {} : { hide_email: true }) } as any);
    const tess = await ctx.db.insert("users", { name: "Tess", email: "tess@example.com" } as any);
    const ada = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    for (const user_id of [mia, tess, ada]) {
      await ctx.db.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: now, visibility: "full" } as any);
      await ctx.db.patch(user_id, { team_id: team, active_team_id: team } as any);
    }
    for (const [user_id, token] of [[mia, TOKENS.mia], [tess, TOKENS.tess]] as const) {
      await ctx.db.insert("api_tokens", { user_id, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now });
    }
    await ctx.db.insert("devices", {
      user_id: mia, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: now, local_project_roots: ["/Users/mia/app"],
      claude_profiles: { hash: "h", collected_at: 1, can_launch: true, profiles: [] },
      codex_profiles: { hash: "h", collected_at: 1, can_launch: true, profiles: [] },
      opencode_profiles: { hash: "h", collected_at: 1, can_launch: true, profiles: [] },
    } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: mia, team_id: team, is_private: false, team_visibility: "full", workspace: `team:${team}`, agent_type: "claude_code", session_id: "s1",
      project_path: "/Users/mia/app", git_root: "/Users/mia/app", started_at: now, updated_at: now, message_count: 3, status: "active", owner_device_id: "laptop",
      cc_account: NAME, claude_profile: NAME, codex_profile: NAME, opencode_profile: NAME,
    } as any);
    await ctx.db.insert("session_owners", { conversation_id: conv, user_id: ada, added_by: mia, added_at: now, created_at: now } as any);
    return { mia, tess, ada, team, conv };
  });
  const as = (who: "mia" | "tess" | "ada") => t.withIdentity({ subject: `${ids[who]}|session` });
  const store = (error: string | undefined) => t.run((ctx) => ctx.db.patch(ids.conv, { session_error: error }));
  const stored = () => t.run(async (ctx) => (await ctx.db.get(ids.conv))?.session_error as string | undefined);

  /** What each public read says of the session's error, for one reader. */
  const reads = async (who: "mia" | "tess" | "ada") => {
    const c = as(who);
    const row = (r: any) => (r?.sessions ?? []).find((s: any) => String(s._id) === String(ids.conv))?.session_error ?? null;
    // `cast sessions <id>`: the rows the caller names, a teammate's among them, as the CLI's tally lists them.
    const cli: any = who === "ada" ? null : await t.query(api.conversations.inboxForCLI, { api_token: TOKENS[who], show_all: true, session_ids: [String(ids.conv)] } as any);
    return {
      getConversation: ((await c.query(api.conversations.getConversation, { conversation_id: ids.conv } as any)) as any)?.session_error ?? null,
      getConversationWithMeta: ((await c.query(api.conversations.getConversationWithMeta, { conversation_id: ids.conv } as any)) as any)?.session_error ?? null,
      inbox: who === "mia" ? row(await c.query(api.conversations.listInboxSessions, {} as any)) : row(await c.query(api.conversations.listTeamInboxSessions, {} as any)),
      cli: who === "ada" ? undefined : (cli?.sessions ?? []).find((r: any) => String(r.id ?? r._id) === String(ids.conv))?.session_error ?? null,
    };
  };
  return { t, ids, as, store, stored, reads };
}

const clean = (text: unknown) => { for (const n of MADE_UP) expect(String(text).toLowerCase()).not.toContain(n.toLowerCase()); };

describe("a start error that names the account", () => {
  for (const [what, text] of Object.entries(ACCOUNT_TEXTS)) {
    test(`${what}: its person reads it as written, a teammate and a co-owner read a fixed text`, async () => {
      const w = await world();
      await w.store(text);
      expect(text).toContain(NAME); // not vacuous: the text does name it
      const mia = await w.reads("mia");
      expect(mia.getConversation).toBe(text);
      expect(mia.getConversationWithMeta).toBe(text);
      expect(mia.inbox).toBe(text);
      for (const who of ["tess", "ada"] as const) {
        const r = await w.reads(who);
        for (const [reader, seen] of Object.entries(r)) {
          if (seen === undefined) continue;
          expect([who, reader, seen]).toEqual([who, reader, ACCOUNT_ERROR_TEXT]);
          clean(seen);
        }
      }
      expect(await w.stored()).toBe(text); // the row itself keeps the detail
    });
  }

  test("the person reads it through the CLI's inbox as written, a teammate's CLI reads the fixed text", async () => {
    const w = await world();
    await w.store(ACCOUNT_TEXTS["a start that lists the machine's other saved accounts"]);
    expect((await w.reads("mia")).cli).toBe(ACCOUNT_TEXTS["a start that lists the machine's other saved accounts"]);
    expect((await w.reads("tess")).cli).toBe(ACCOUNT_ERROR_TEXT);
  });

  test("a share link leaves the error out altogether", async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.patch(w.ids.conv, { share_token: "share-tok", session_error: ACCOUNT_TEXTS["a Claude profile that is gone"] }));
    const seen: any = await w.t.query(api.conversations.getConversation, { conversation_id: w.ids.conv, share_token: "share-tok" } as any);
    expect(seen?.session_id ?? seen?.title ?? seen?.status).toBeDefined(); // the link reads the session
    expect(seen.session_error).toBeUndefined();
  });

  test("a person who hides nothing shows her account to her team, so the team reads the error as written", async () => {
    const w = await world({ miaHides: false });
    const text = ACCOUNT_TEXTS["a start for an account this machine does not have"];
    await w.store(text);
    for (const who of ["mia", "tess", "ada"] as const) {
      const r = await w.reads(who);
      expect(r.getConversation).toBe(text);
      expect(r.inbox).toBe(text);
    }
  });

  test("the account fields and the error are read by the same rule", async () => {
    for (const miaHides of [true, false]) {
      const w = await world({ miaHides });
      await w.store(ACCOUNT_TEXTS["a Claude profile that is gone"]);
      const seen: any = await w.as("tess").query(api.conversations.getConversation, { conversation_id: w.ids.conv } as any);
      expect(seen.cc_account !== undefined && seen.cc_account !== null).toBe(!miaHides);
      expect(seen.session_error === ACCOUNT_ERROR_TEXT).toBe(miaHides);
    }
  });

  test("old stored strings of each shape read the same, whatever account they name, since the reader decides and not the writer", async () => {
    // The row holds `mia.cole` now; these name the account an earlier start asked for, so only the words around the name give them away.
    const earlier = "earlier.login";
    for (const [what, text] of Object.entries(accountTexts(earlier))) {
      const w = await world();
      await w.t.run((ctx) => ctx.db.patch(w.ids.conv, { session_error: text }));
      expect(text).toContain(earlier);
      const seen = await w.reads("tess");
      expect([what, seen.getConversation, seen.inbox]).toEqual([what, ACCOUNT_ERROR_TEXT, ACCOUNT_ERROR_TEXT]);
      expect([what, (await w.reads("mia")).getConversation]).toEqual([what, text]);
    }
  });

  test("a text of a shape nobody knows still goes when it quotes a name the session itself holds", async () => {
    const w = await world();
    await w.store(`could not sign in as "${NAME}" today`);
    expect((await w.reads("tess")).getConversation).toBe(ACCOUNT_ERROR_TEXT);
    expect((await w.reads("mia")).getConversation).toBe(`could not sign in as "${NAME}" today`);
  });
});

describe("an error that names no account reaches everyone as written", () => {
  for (const [what, text] of Object.entries(ORDINARY_TEXTS)) {
    test(what, async () => {
      const w = await world();
      await w.store(text);
      for (const who of ["mia", "tess", "ada"] as const) {
        const r = await w.reads(who);
        expect([who, r.getConversation]).toEqual([who, text]);
        expect([who, r.inbox]).toEqual([who, text]);
      }
    });
  }
});

describe("the real writers, read as each reader", () => {
  const writer = async (w: Awaited<ReturnType<typeof world>>, run: (ctx: any, conv: any) => Promise<unknown>) => {
    await w.t.run(async (ctx) => { await run(ctx, await ctx.db.get(w.ids.conv)); });
  };
  const expectFixedForOthers = async (w: Awaited<ReturnType<typeof world>>) => {
    const written = await w.stored();
    expect(written).toContain(NAME);
    expect((await w.reads("mia")).getConversation).toBe(written);
    for (const who of ["tess", "ada"] as const) {
      const r = await w.reads(who);
      expect([who, r.getConversation, r.inbox]).toEqual([who, ACCOUNT_ERROR_TEXT, ACCOUNT_ERROR_TEXT]);
    }
  };

  test("setSessionError, from the person's own daemon, with each text the CLI sends", async () => {
    for (const text of Object.values(ACCOUNT_TEXTS)) {
      const w = await world();
      await w.as("mia").mutation(api.conversations.setSessionError, { conversation_id: String(w.ids.conv), error: text } as any);
      expect(await w.stored()).toBe(text);
      await expectFixedForOthers(w);
    }
  });

  test("the Claude profile refusal of a start", async () => {
    const w = await world();
    await writer(w, (ctx, conv) => claudeProfileStart(ctx, w.ids.mia, conv, "claude", "laptop"));
    await expectFixedForOthers(w);
  });

  test("the Codex profile refusal of a start", async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.patch(w.ids.conv, { agent_type: "codex" }));
    await writer(w, (ctx, conv) => codexProfileStart(ctx, w.ids.mia, conv, "codex", "laptop"));
    await expectFixedForOthers(w);
  });

  test("the OpenCode profile refusal of a start", async () => {
    const w = await world();
    await w.t.run((ctx) => ctx.db.patch(w.ids.conv, { agent_type: "opencode" }));
    await writer(w, (ctx, conv) => opencodeProfileStart(ctx, w.ids.mia, conv, "opencode", "laptop"));
    await expectFixedForOthers(w);
  });

  test("the refusal context recovery leaves on a session whose profile the machine lacks", async () => {
    const w = await world();
    const parkedAt = Date.now() - 60_000;
    await w.t.run((ctx) => ctx.db.patch(w.ids.conv, { pending_api_error: true, pending_api_error_kind: "context", pending_api_error_at: parkedAt, context_recovered_at: Date.now() - 60_000, context_recovery_mode: "rebuild" } as any));
    const done: any = await w.t.mutation(internal.handoff.applyContextRecovery, { conversation_id: w.ids.conv, prompt: "recover", mode: "brief", parked_at: parkedAt } as any);
    expect(done).toEqual({ recovered: false });
    await expectFixedForOthers(w);
  });
});

describe("what a teammate is not sent by the sync log and the Lock Screen strip", () => {
  const text = ACCOUNT_TEXTS["a start that lists the machine's other saved accounts"];
  const logRow = (owner: unknown) => ({ position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert", access_owner: String(owner), patch: { session_error: text, status: "active" } });

  test("the log's cargo reads the error as written to its person and as a fixed text to a teammate", async () => {
    const w = await world();
    const mia = { userId: String(w.ids.mia), heldKeys: new Set<string>() };
    const tess = { userId: String(w.ids.tess), heldKeys: new Set<string>([`team:${w.ids.team}`]) };
    // The session's person hides her address, and a teammate's own row is the one that asks.
    const miaRow: any = { hide_email: true };
    const row = { ...logRow(w.ids.mia), access_key: `team:${w.ids.team}` };
    expect(projectAction(row, mia, true, miaRow).patch?.session_error).toBe(text);
    const seen = projectAction(row, tess, true, miaRow).patch?.session_error;
    expect(seen).toBe(ACCOUNT_ERROR_TEXT);
    // No viewer: the cargo goes to nobody who may read the account.
    expect(projectAction(row, undefined, true, miaRow).patch?.session_error).toBe(ACCOUNT_ERROR_TEXT);
    // A person who hides nothing shows her team the text.
    expect(projectAction(row, tess, true, { hide_email: false }).patch?.session_error).toBe(text);
    // Other cargo of the row is untouched.
    expect(projectAction(row, tess, true, miaRow).patch?.status).toBe("active");
  });

  test("the strip of the person whose machine it is says it as written, and the strip of anyone else's does not", async () => {
    const w = await world();
    const now = Date.now();
    await w.store(text);
    await w.t.run(async (ctx) => {
      for (const user_id of [w.ids.mia, w.ids.ada]) {
        await ctx.db.insert("managed_sessions", { session_id: `ms-${String(user_id).slice(-4)}`, user_id, conversation_id: w.ids.conv, pid: 1, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now, started_at: now } as any);
      }
    });
    const strip = (who: "mia" | "ada") => w.t.run((ctx) => collectLiveActivitySessions(ctx, w.ids[who], now));
    const mine = await strip("mia");
    expect(mine).toHaveLength(1);
    expect(text.startsWith(mine[0].detail!.replace(/…$/, ""))).toBe(true); // clipped to the strip's length
    expect(mine[0].detail).toContain(NAME);
    const theirs = await strip("ada");
    expect(theirs.map((s) => s.detail)).toEqual([ACCOUNT_ERROR_TEXT]);
  });
});

describe("a run that carries a trigger's pin, of a person who hides nothing", () => {
  const text = ACCOUNT_TEXTS["a start for an account this machine does not have"];
  for (const fixed of [true, false]) {
    test(`with the pin ${fixed ? "held" : "moved off by a person"}, no reader but its person gets the account from the error`, async () => {
      const w = await world({ miaHides: false });
      const now = Date.now();
      await w.t.run(async (ctx) => {
        await ctx.db.patch(w.ids.conv, { cc_pin_fixed: fixed, session_error: text } as any);
        for (const user_id of [w.ids.mia, w.ids.ada]) {
          await ctx.db.insert("managed_sessions", { session_id: `ms-${String(user_id).slice(-4)}`, user_id, conversation_id: w.ids.conv, pid: 1, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now, started_at: now } as any);
        }
      });
      for (const who of ["tess", "ada"] as const) {
        for (const [reader, seen] of Object.entries(await w.reads(who))) if (seen !== undefined) expect([who, reader, seen]).toEqual([who, reader, ACCOUNT_ERROR_TEXT]);
      }
      expect((await w.reads("mia")).inbox).toBe(text);
      const strip = (who: "mia" | "ada") => w.t.run((ctx) => collectLiveActivitySessions(ctx, w.ids[who], now));
      expect((await strip("ada")).map((s) => s.detail)).toEqual([ACCOUNT_ERROR_TEXT]);
      expect((await strip("mia"))[0].detail).toContain(NAME);
    });
  }
});

describe("sessionErrorFor", () => {
  test("keeps an ordinary error, an empty one and one its reader may read", () => {
    expect(sessionErrorFor("Connection refused", false)).toBe("Connection refused");
    expect(sessionErrorFor(undefined, false)).toBeUndefined();
    expect(sessionErrorFor(null, false)).toBeNull();
    expect(sessionErrorFor(ACCOUNT_TEXTS["a Codex profile that is gone"], true)).toBe(ACCOUNT_TEXTS["a Codex profile that is gone"]);
  });
  // The fewest words of each shape, so that one shape going would show: no other matches these.
  for (const [shape, words] of Object.entries({
    "a profile of a provider": 'Codex profile "anything-at-all" is gone',
    "no saved account": 'no saved account named "anything-at-all"',
    "no profile name": '"anything at all" is not a profile name',
    "no launch credential": 'account "anything-at-all" has no launch credential',
    "the pin's account": 'cc_account "anything-at-all" requested',
    "the account command": "then run: cast accounts save anything-at-all",
  })) {
    test(`matches the fixed words and not the name: ${shape}`, () => {
      expect(sessionErrorFor(words, false)).toBe(ACCOUNT_ERROR_TEXT);
      expect(sessionErrorFor(words, true)).toBe(words);
    });
  }
  test("a login the session holds goes wherever it stands, a short quoted word of an ordinary error does not", () => {
    expect(sessionErrorFor("signed in as mia.cole@example.com failed", false, ["mia.cole@example.com"])).toBe(ACCOUNT_ERROR_TEXT);
    expect(sessionErrorFor("the work tree is dirty", false, ["work"])).toBe("the work tree is dirty");
  });
});

test("a start refused for a pooled copy this machine is not running on names neither account to anyone else", () => {
  const text = `Not started: account "${POOLED}" is a pooled copy, and this machine runs on "${NAME}" now. Start without --account, or move the machine first: cast accounts use ${POOLED}`;
  expect(sessionErrorFor(text, false)).toBe(ACCOUNT_ERROR_TEXT);
  expect(sessionErrorFor(text, true)).toBe(text);
});
