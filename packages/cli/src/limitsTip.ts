// The one-line offer of the "Usage limits" guidance (`cast install limits`),
// printed at each moment a command gives this machine a usage reading: a saved
// Claude account, a usage key, a usage source. The section is the person's to
// turn on, so this never installs it, and a person who decided either way
// (limits_enabled set, on or off) is never offered it again. No imports beyond
// the raw config reader, so the usage commands that load lazily can use it.

import { defaultConfigDir, readConfigFile, sharedConfigFile } from "./config/sharedConfig.js";

export const LIMITS_TIP = "tip: cast install limits tells your agents to keep working through usage limits and to put workers where there is room";

type LimitsConfig = { limits_enabled?: boolean } | null;

/** The tip, or null once the person decided. `config` is what the caller already read; without one, the raw config file is read. */
export function limitsGuidanceTip(config: LimitsConfig = readConfigFile(sharedConfigFile(defaultConfigDir()))): string | null {
  return config?.limits_enabled === undefined ? LIMITS_TIP : null;
}
