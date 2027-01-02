// Adding a Claude or Codex account from the web: which machine takes the
// sign-in, and where it stands (accountSwitch.requestLoginFlow `add`).
import { LOGIN_FLOW_STALE_MS } from "@codecast/convex/convex/ccAccountsShared";
import type { AccountProfiles } from "./accountProfiles";

export type AccountProvider = "claude" | "codex";
type Device = NonNullable<AccountProfiles>["devices"][number];
type AddFlow = Pick<NonNullable<Device["add_flow"]>, "status" | "add" | "started_at">;

export const PROVIDER_NAME: Record<AccountProvider, string> = { claude: "Claude", codex: "Codex" };

/** The person's own machines that are on, this one first. A cloud host runs copies of the logins these hold. */
export function signInMachines<D extends Pick<Device, "device_id" | "online" | "is_remote">>(devices: readonly D[], localDeviceId: string | null): D[] {
  return devices
    .filter((d) => d.online && !d.is_remote)
    .sort((a, b) => Number(b.device_id === localDeviceId) - Number(a.device_id === localDeviceId));
}

/** Where a machine's add of this provider stands, or null when it runs none. A
 *  sign-in past LOGIN_FLOW_STALE_MS lost its daemon. */
export function addFlowPhase(flow: AddFlow | null | undefined, provider: AccountProvider, now: number): "pending" | "confirmed" | "rejected" | "stalled" | null {
  if (!flow || flow.add !== provider) return null;
  if (flow.status === "pending") return now - flow.started_at < LOGIN_FLOW_STALE_MS ? "pending" : "stalled";
  return flow.status;
}
