// Whether agents may open pages in a cloud machine's own Chrome, set per
// machine in Settings > Devices (devices.host_browser). Read by the server, the
// settings page and the CLI on the machine.

/** From narrowest to widest: nothing, only pages this machine serves itself, every page. */
export const HOST_BROWSER_POSITIONS = ["off", "own_pages", "every_page"] as const;
export type HostBrowserPosition = (typeof HOST_BROWSER_POSITIONS)[number];

/** A stored or reported value as a position. Missing or unknown is off. */
export function hostBrowserPosition(value: unknown): HostBrowserPosition {
  return HOST_BROWSER_POSITIONS.find((p) => p === value) ?? "off";
}

/** Whether going from one position to the other lets agents open more than before. */
export function widensHostBrowser(from: HostBrowserPosition, to: HostBrowserPosition): boolean {
  return HOST_BROWSER_POSITIONS.indexOf(to) > HOST_BROWSER_POSITIONS.indexOf(from);
}
