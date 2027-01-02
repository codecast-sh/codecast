import { SNIPPET_CATALOG, normalizeSubagentCaps, reportedMachineValues } from "@codecast/shared/contracts";
import type { DeviceSnippetSettings, MachineSettingValues } from "@codecast/shared/contracts";
import type { Config } from "./config/types.js";
import { machineCap } from "./machineCaps.js";

// Snapshot this machine's installed agent-feature snippets + stable mode from
// local config, keyed by canonical slug (the web never sees the slug→config-key
// mapping). Reported on every heartbeat so the Settings page mirrors what each
// device actually has, and reflects a `cast install`/`--disable` within ~30s.
export function buildDeviceSettingsPayload(config: Config | null): (DeviceSnippetSettings & MachineSettingValues & { subagents_per_machine: number; change_checks_per_machine: number; no_memory_launch: true; adds_accounts: true }) | undefined {
  if (!config) return undefined;
  const snippets: Record<string, boolean> = {};
  for (const s of SNIPPET_CATALOG) {
    const v = (config as any)[s.enabledKey];
    if (typeof v === "boolean") {
      snippets[s.slug] = v;
      // Mirror under the pre-rename key so stale clients still see the flag.
      if (s.wireSlug) snippets[s.wireSlug] = v;
    }
  }
  return {
    snippets,
    stable_mode: (config as any).stable_mode ?? "off",
    stable_global: (config as any).stable_global === true,
    // The server's auto-switch loop reads this to decide whether a Codex reset
    // credit is even on the table (ct-49529). It only ever proposes: the redeem
    // handler re-reads the config before spending anything.
    codex_reset_credit_auto: config.codex_reset_credit_auto === true,
    ...reportedMachineValues(config as unknown as Record<string, unknown>),
    adds_accounts: true, // start_login takes `add` (daemon.ts startLoginFlow)
    change_checks_per_machine: machineCap("change_checks"),
    subagents_per_machine: normalizeSubagentCaps(config.subagents).per_machine, // judges every worker counted on this machine, whoever spawned it
  };
}
