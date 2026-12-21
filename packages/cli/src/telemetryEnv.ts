// CODECAST_TELEMETRY_DISABLED, read in one place: the log upload switch asks it, and `cast start` carries it into the
// environment of a launchd or systemd supervised daemon, which a shell's export never reaches.
import { TELEMETRY_DISABLED_VAR } from "@codecast/shared/analytics";

/** CODECAST_TELEMETRY_DISABLED is 1 or true. */
export function envDisablesTelemetry(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[TELEMETRY_DISABLED_VAR]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** What a supervised daemon is given beside its own environment: the variable when it is set here, nothing when it is not. */
export function carriedDaemonEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return envDisablesTelemetry(env) ? { [TELEMETRY_DISABLED_VAR]: "1" } : {};
}
