// When to offer the "Usage limits" guidance: once this machine has any usage
// reading to plan around. The section is the person's to turn on, so this only
// decides whether to mention `cast install limits`, never installs it, and a
// person who decided either way (limits_enabled set) is never asked again.
//
// A reading exists when one of the readers `cast usage --all` runs has
// something configured here: a saved Claude account, a saved Codex account, a
// registered usage source, or a Claude provider profile whose endpoint a
// built-in reader knows. The answer comes from files already on disk, ordered
// cheapest first. It makes no network call and never reads a key (a usage
// source's key is stripped by listUsageSources, and the key file is not opened).

export type LimitsOfferConfig = { limits_enabled?: boolean } | null | undefined;

export interface UsageReadingProbes {
  claudeAccounts: () => number | Promise<number>;
  codexAccounts: () => number | Promise<number>;
  usageSources: () => number | Promise<number>;
  providerProfilesWithReader: () => number | Promise<number>;
}

// Each reader's own files, loaded when its probe runs: this module is not on the boot graph.
export const defaultProbes: UsageReadingProbes = {
  claudeAccounts: async () => Object.keys((await import("./ccAccounts.js")).readProfileIndex().profiles).length,
  codexAccounts: async () => Object.keys((await import("./codexAccounts.js")).readProfileIndex().profiles).length,
  usageSources: async () => (await import("./usageSources.js")).listUsageSources().sources.filter((s) => !s.problem).length,
  providerProfilesWithReader: async () => {
    const { collectClaudeProviderProfileDirs } = await import("./claudeProfileInventory.js");
    const { classifyGateway, readProfileBaseUrl } = await import("./gatewayProfile.js");
    // remember: false, so a read-only check leaves claude-profile-dirs.json to the daemon.
    const dirs = await collectClaudeProviderProfileDirs(undefined, { remember: false });
    return dirs.filter((p) => classifyGateway(readProfileBaseUrl(p.dir)) !== null).length;
  },
};

/** Whether any usage reader has something configured on this machine. A probe that throws counts as nothing. */
export async function machineHasUsageReading(probes: UsageReadingProbes = defaultProbes): Promise<boolean> {
  const safe = async (probe: () => number | Promise<number>): Promise<boolean> => {
    try {
      return (await probe()) > 0;
    } catch {
      return false;
    }
  };
  for (const probe of [probes.claudeAccounts, probes.codexAccounts, probes.usageSources, probes.providerProfilesWithReader]) {
    if (await safe(probe)) return true;
  }
  return false;
}

/** The line to print, or null: never once the person has decided (on or off), and only when a reading exists. */
export async function limitsGuidanceOffer(config: LimitsOfferConfig, probes?: UsageReadingProbes): Promise<string | null> {
  if (config?.limits_enabled !== undefined) return null;
  if (!(await machineHasUsageReading(probes))) return null;
  return "tip: cast install limits tells your agents to keep working through usage limits and to plan a batch around the room left";
}
