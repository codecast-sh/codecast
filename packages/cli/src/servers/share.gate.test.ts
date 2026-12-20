// A profile a conversation's extra server may not use is refused where the launch resolves it too, not only at
// admission: a resume that names no profile reads the one on the server's own row. The real router runs; the
// ledger says which server holds the conversation.

import { describe, expect, test } from "bun:test";
import { resolveClaudeProfile } from "../claudeProfileLaunch.js";
import { resolveCodexProfile } from "../codexProfileLaunch.js";
import { resolveOpencodeProfile } from "../opencodeProfileLaunch.js";
import { assertProfileShared, ProfileNotSharedError } from "../profileShared.js";
import { LAB, serversHarness, WORK } from "../test-helpers/serversHarness.js";
import { profileGate, routedSync } from "./boot.js";
import { writeServerStore } from "./store.js";

const h = serversHarness("share-gate-");
const entry = (o: typeof WORK, share?: string[]) => ({ url: o.url, auth_token: o.token, token_origin: o.url, site_url: o.url, token_site: o.url, user_id: o.user, ...(share ? { share } : {}) });
const store = (work?: string[]) => h.store({ servers: { work: entry(WORK, work), lab: entry(LAB) } });

function boot(work?: string[]) {
  h.boot(store(work));
  const routed = routedSync()!;
  routed.ledger.pin("sess-w", "conv-w", "work");
  routed.ledger.pin("sess-l", "conv-l", "lab");
  routed.ledger.pin("sess-d", "conv-d", "default");
  return routed;
}

describe("profileGate", () => {
  test("a conversation of the default server, an unknown one and a single-server machine are never gated", async () => {
    boot([]);
    expect(await profileGate("conv-d", "claude", "anything")).toBeNull();
    expect(await profileGate("conv-unpinned", "claude", "anything")).toBeNull();
    await expect(assertProfileShared("conv-d", "claude", "anything")).resolves.toBeUndefined();
    await expect(assertProfileShared(undefined, "claude", "anything")).resolves.toBeUndefined();
  });

  test("a conversation of a server not shared profiles is refused, and one shared them is refused only for a profile outside the inventory", async () => {
    boot(["models"]);
    expect(await profileGate("conv-w", "claude", "claude-go")).toContain("profiles are not shared with server work");
    expect(await profileGate("conv-l", "claude", "claude-go")).toContain("server lab");
    writeServerStore(store(["profiles"]), h.dir);
    // The collectors hold no profile in this test, so none is in the shared inventory.
    expect(await profileGate("conv-w", "codex", "work")).toContain("not among the codex profiles this machine shares with server work");
  });

  test("assertProfileShared throws a terminal refusal, and the launch resolution of each agent asks it before it looks at the disk", async () => {
    boot(["models"]);
    await expect(assertProfileShared("conv-w", "claude", "claude-go")).rejects.toBeInstanceOf(ProfileNotSharedError);
    await expect(resolveClaudeProfile(null, "conv-w", { id: "claude-go" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    await expect(resolveCodexProfile(null, "conv-w", { id: "work" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    await expect(resolveOpencodeProfile(null, "conv-w", { id: "oc-one" })).rejects.toBeInstanceOf(ProfileNotSharedError);
    // A conversation with no profile launches as it did, and the default server's own is not gated.
    await expect(resolveClaudeProfile(null, "conv-w", null)).resolves.toBeNull();
    await expect(resolveClaudeProfile(null, "conv-d", null)).resolves.toBeNull();
  });

  test("the profile a resume reads from the server's own row is gated too", async () => {
    boot(["models"]);
    const row = { claude_profile: "claude-go", claude_profile_model: null };
    await expect(resolveClaudeProfile(null, "conv-w", undefined, row)).rejects.toBeInstanceOf(ProfileNotSharedError);
  });
});
