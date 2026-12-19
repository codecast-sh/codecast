// The server one `cast` process talks to.
//
// The CLI reads one config and sends one token. When a folder rule or
// `--server` names another server for this process, the config readers hand
// back the config with that server's address, token and identity laid over it
// (applySelectedServer), the same way the managed policy overlay works
// (config/managedPolicy.ts), and every writer strips the overlay again
// (stripSelectedServer), so a command run against another server never writes
// that server's token or address into config.json, and never needs to know
// there is more than one server.
//
// Nothing is selected by default, and the daemon never selects: this state is
// set only by the CLI entry (serverSelectBoot.ts), which loads this file only
// when a servers.json or `--server` is there. The readers reach it through
// `serverOverlay` (config/managedPolicy.ts), where this file puts itself, so
// no process that does not select carries it.

import { serverOverlay } from "../config/managedPolicy.js";
import type { Config } from "../config/types.js";
import { activeServer } from "./active.js";

export type SelectedServer = {
  name: string;
  url: string;
  /** The bearer for this server's origin, never stored in config.json. */
  token: string;
  userId?: string;
  teamId?: string;
  webUrl?: string;
  /** How it was chosen, for messages: "--server", "CODECAST_SERVER", or the folder rule's prefix. */
  via: string;
};

let selected: SelectedServer | null = null;
let persist: ((fields: { team_id?: string; user_id?: string }) => void) | null = null;

export function selectServer(server: SelectedServer | null, onIdentityChange?: (fields: { team_id?: string; user_id?: string }) => void): void {
  selected = server;
  activeServer.current = server ? { name: server.name, url: server.url, token: server.token } : null;
  persist = onIdentityChange ?? null;
}

export function selectedServer(): SelectedServer | null {
  return selected;
}

/** What a reader with no config.json hands back: nothing, unless a server is selected, whose sign-in alone is then the config. */
export function selectedOnlyConfig(): Config | null {
  return selected ? applySelectedServer({} as Config) : null;
}

const OVERLAY = Symbol("selectedServerOverlay");
const KEYS = ["convex_url", "auth_token", "user_id", "team_id", "web_url"] as const;
type Overlay = { original: Record<string, unknown>; applied: Record<string, unknown> };

/** The config as the selected server sees it: its address, token and identity in place of the default's. A no-op when none is selected. */
export function applySelectedServer<T extends Config>(config: T): T {
  if (!selected) return config;
  const bag = config as Record<string, unknown>;
  const applied: Record<string, unknown> = { convex_url: selected.url, auth_token: selected.token, user_id: selected.userId, team_id: selected.teamId, web_url: selected.webUrl };
  const original: Record<string, unknown> = {};
  for (const k of KEYS) {
    original[k] = bag[k];
    if (applied[k] === undefined) delete bag[k];
    else bag[k] = applied[k];
  }
  Object.defineProperty(config, OVERLAY, { value: { original, applied } satisfies Overlay, enumerable: false, configurable: true });
  return config;
}

/**
 * A copy fit to write: the default's own address, token and identity go back
 * whatever the caller did, because they are not the caller's to change from
 * a selected server's view. A team or user the caller did change is the
 * selected server's own and is kept with that server instead.
 */
export function stripSelectedServer<T extends Config>(config: T): T {
  const overlay = (config as unknown as Record<symbol, Overlay | undefined>)[OVERLAY];
  if (!overlay) return config;
  const out = { ...config } as Record<string, unknown>;
  const changed: { team_id?: string; user_id?: string } = {};
  for (const k of KEYS) {
    if ((k === "team_id" || k === "user_id") && typeof out[k] === "string" && out[k] !== overlay.applied[k]) changed[k] = out[k] as string;
    if (overlay.original[k] === undefined) delete out[k];
    else out[k] = overlay.original[k];
  }
  if (Object.keys(changed).length > 0) persist?.(changed);
  return out as T;
}

// What a command names about its server in --help and in an error. Set only
// when the machine has more than one server, so a single-server machine's help
// and errors are exactly what they were.
let label: { name: string; url: string; via: string } | null = null;

export function setServerLabel(next: { name: string; url: string; via: string } | null): void {
  label = next;
}

/** "work (https://convex.example.com)", or null on a machine with one server. */
export function serverLabel(): string | null {
  return label ? `${label.name} (${label.url})` : null;
}

/** The footer for every command's --help, or "" on a machine with one server. */
export function serverHelpText(): string {
  if (!label) return "";
  return `\nServer: ${label.name} (${label.url}), chosen by ${label.via}.\nChoose another with --server <name-or-url>. See them with: cast server ls\n`;
}

/** A line to add to an error a command ends with, or "" on a machine with one server. */
export function serverErrorNote(): string {
  return label ? `\n[cast] server: ${label.name} (${label.url}), chosen by ${label.via}` : "";
}

serverOverlay.apply = applySelectedServer;
serverOverlay.strip = stripSelectedServer;
serverOverlay.only = selectedOnlyConfig;
serverOverlay.help = serverHelpText;
