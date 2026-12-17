/**
 * Whether this Mac shares the person's Messages with their codecast sessions
 * (docs/proposals/personal-integrations.md, section 3). Off until the person
 * turns it on with `cast imsg enable`: once on, the computer helper serves the
 * whole archive on codecast's Messages socket (socket.ts), so it is a per-machine choice, kept
 * in ~/.codecast/imsg.json and never synced.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "../codecastDir.js";

export interface ImsgSettings {
  enabled: boolean;
  /** When the person turned it on. */
  enabledAt?: number;
}

export const imsgSettingsPath = (): string => codecastPath("imsg.json");

export function readImsgSettings(file = imsgSettingsPath()): ImsgSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<ImsgSettings>;
    return { enabled: raw.enabled === true, ...(typeof raw.enabledAt === "number" ? { enabledAt: raw.enabledAt } : {}) };
  } catch {
    return { enabled: false };
  }
}

export function writeImsgSettings(settings: ImsgSettings, file = imsgSettingsPath()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Messages is on for this Mac. Never true off macOS. */
export function messagesEnabled(file = imsgSettingsPath()): boolean {
  return process.platform === "darwin" && readImsgSettings(file).enabled;
}
