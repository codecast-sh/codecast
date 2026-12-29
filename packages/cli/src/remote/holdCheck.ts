/**
 * Whether a session's files may be copied between two machines now, asked before anything is woken, prepared or
 * copied. The server refuses the change of owner too, but by then both machines have been written to. The rule is the
 * server's (devices.copyRefusal): a machine kept for its records or switched off on purpose gives and takes nothing.
 */
import type { CloudHost } from "../browser/cloudHost.js";

type Server = { client: any; token: string; api: any };

/** Every device row of a registered host: by the device id the registry learned, and by the instance a daemon reports. An older entry may never have learned an id, or keep one the host has since left. */
export async function hostDeviceIds({ client, token, api }: Server, hostId: string | undefined, hosts: CloudHost[]): Promise<string[]> {
  const entry = hostId ? hosts.find((h) => h.id === hostId) : undefined;
  if (!entry) return [];
  const rows: Array<{ device_id: string; cloud_host?: { instance_id: string } | null }> = await client.query(api.devices.listDevices, { api_token: token });
  return [...new Set([entry.deviceId, ...rows.filter((d) => d.cloud_host?.instance_id === entry.id).map((d) => d.device_id)])].filter((id): id is string => !!id);
}

/** Why nothing may be copied `from` these machines `to` those for this session, or null. The machine the session is on now counts as one it is copied from. */
export async function copyRefusal({ client, token, api }: Server, sessionId: string, from: Array<string | undefined>, to: Array<string | undefined>): Promise<string | null> {
  const known = (ids: Array<string | undefined>) => [...new Set(ids)].filter((id): id is string => !!id);
  return await client.query(api.devices.copyRefusal, { api_token: token, session_id: sessionId, from_device_ids: known(from), to_device_ids: known(to) });
}
