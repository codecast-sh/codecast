"use client";
// Whether the viewer has a machine connected: a CLI that reported in
// (cli_version, daemon_last_seen) or a local machine in the roster. The one
// rule for it; the setup checklist's "Connect your computer" step and the
// empty pages' setup note (components/NoMachineNote) both read it here.
import { useDevices } from "../components/DeviceBadge";
import { useCurrentUser } from "./useCurrentUser";

export function isMachineConnected(user: any, devices: { is_remote?: boolean }[]): boolean {
  return !!(user?.cli_version || user?.daemon_last_seen || devices.some((d) => !d.is_remote));
}

/** undefined until the viewer is known, so nothing flashes a setup prompt
 *  at a connected person while the store boots. */
export function useMachineConnected(): boolean | undefined {
  const { user } = useCurrentUser();
  const { devices } = useDevices();
  if (!user) return undefined;
  return isMachineConnected(user, devices);
}
