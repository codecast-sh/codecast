/**
 * The system unit that supervises THIS user's daemon on Linux, when one does.
 * A provisioned host runs `codecast-daemon.service` (User=ubuntu); a shared box
 * may add a template (`codecast-daemon-user@.service`, User=%i) so each person
 * gets `codecast-daemon-user@<name>`. Starting, stopping and autostart go
 * through that unit: a daemon started beside it makes the unit's own copy exit
 * "already running" and the unit crash-loops, and another user's unit is never
 * ours to stop.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { osUserName } from "./agentEnv.js";

export function daemonUnitFor(units: { name: string; content: string }[], user: string): string | null {
  let template: string | null = null;
  for (const { name, content } of units) {
    if (!name.endsWith(".service")) continue;
    const lines = content.split("\n").map((l) => l.trim());
    if (!lines.some((l) => l.startsWith("ExecStart=") && /\s_daemon(\s|$)/.test(l))) continue;
    const owner = lines.find((l) => l.startsWith("User="))?.slice("User=".length).trim();
    if (owner === user) return name;
    if ((owner === "%i" || owner === "%I") && name.endsWith("@.service") && user !== "root") template ??= `${name.slice(0, -"@.service".length)}@${user}.service`;
  }
  return template;
}

export function findSystemDaemonUnit(user?: string, dir = "/etc/systemd/system"): string | null {
  if (process.platform !== "linux") return null;
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return null; }
  const units = names.filter((n) => n.endsWith(".service")).flatMap((name) => {
    try { return [{ name, content: fs.readFileSync(path.join(dir, name), "utf-8") }]; } catch { return []; }
  });
  return daemonUnitFor(units, user ?? osUserName());
}

/**
 * The text of findSystemDaemonUnit's unit as systemd reads it for this user: a shared box's template says
 * `/home/%i/.local/bin/cast` (browser/sharedHost.ts), which names nobody's cast until the instance is filled in.
 */
export function readSystemDaemonUnit(user?: string, dir = "/etc/systemd/system"): string | null {
  const unit = findSystemDaemonUnit(user, dir);
  const content = unit && readUnitFile(unit, dir);
  // %h is the home of whoever runs the service manager, so root's here, whatever User= says.
  return content ? fillSpecifiers(content, { instance: /@([^@/]+)\.service$/.exec(unit)?.[1], home: "/root" }) : null;
}

/** Fill in the systemd specifiers a daemon unit uses for a person: %i the instance, %I the instance unescaped, %h the manager's home. */
export function fillSpecifiers(content: string, { instance = "", home }: { instance?: string; home: string }): string {
  const values: Record<string, string> = { i: instance, I: instance.replace(/-/g, "/"), h: home, "%": "%" };
  return content.replace(/%([iIh%])/g, (_all, letter: string) => values[letter]!);
}

/** A unit's file; an instance is read from its template. */
export function readUnitFile(unit: string, dir: string): string | null {
  const file = isTemplateInstance(unit) ? unit.replace(/@[^@/]+\.service$/, "@.service") : unit;
  try { return fs.readFileSync(path.join(dir, file), "utf-8"); } catch { return null; }
}

/** `name@instance.service`: one person's copy of a shared box's template unit. */
export function isTemplateInstance(unit: string): boolean {
  return /@[^@/]+\.service$/.test(unit);
}
