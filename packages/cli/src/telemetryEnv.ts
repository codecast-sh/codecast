// CODECAST_TELEMETRY_DISABLED, read in one place: the log upload switch asks it, and `cast start` saves its answer into
// the state file for a supervised daemon, which a shell's export never reaches.
import { TELEMETRY_DISABLED_VAR } from "@codecast/shared/analytics";

/** CODECAST_TELEMETRY_DISABLED is 1 or true. */
export function envDisablesTelemetry(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[TELEMETRY_DISABLED_VAR]?.trim().toLowerCase();
  return value === "1" || value === "true";
}
