// The profile inventories as a person's command reads them: the collectors' plain read functions and nothing else.
//
// The daemon's collectors (collectorSources in boot.ts) refresh in the background and, while doing so, write what a
// daemon owns: the Claude profile dir ledger (claude-profile-dirs.json), the OpenCode store watchers, a model refresh
// that can start `opencode`. `cast server ls` and `cast server share` run in a short lived process and must do none
// of that, so they read through here: each agent's profiles as the disk holds them, in the shape the allowlists in
// shareOut.ts take (the same one the daemon's inventories have), with no side effect and no wait.
//
// Loaded by dynamic import only.

type Report = { collected_at: number; profiles: unknown[]; can_launch: true; live_profile: true; autoNamed?: string[] };

/** An agent whose profiles cannot be read is absent from the answer (not "no profiles"), as an uncollected inventory is for the daemon. */
export async function readProfileInventories(): Promise<{ claude?: Report; codex?: Report; opencode?: Report }> {
  const report = (profiles: unknown[]): Report => ({ collected_at: Date.now(), profiles, can_launch: true, live_profile: true });
  const [claude, codex, opencode] = await Promise.all([
    import("../claudeProfileInventory.js").then((m) => m.collectClaudeProviderProfiles(undefined, { remember: false })).then(report, () => undefined),
    import("../codexProfileInventory.js").then((m) => m.collectCodexProfileHomes().then((homes) => ({ ...report(homes.map((h) => h.profile)), autoNamed: m.codexAutoNamedIds() }))).catch(() => undefined),
    import("../opencodeProfileInventory.js").then((m) => m.collectOpencodeProfiles()).then(report, () => undefined),
  ]);
  return { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}), ...(opencode ? { opencode } : {}) };
}
