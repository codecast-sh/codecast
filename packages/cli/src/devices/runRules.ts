/**
 * What change runs one of your machines takes: `close-runs` and `open-runs` (a stop, with an end when given), `runs-of`
 * (the repositories `cast flow run --device auto` may use it for, which then are the only ones it takes) and `run-disk`
 * (its own free disk limit). The server decides by them (convex lib/runChoice.ts).
 */
import type { Command } from "commander";
import { deviceDisplayName } from "@codecast/shared/contracts";
import { parseDuration } from "@codecast/shared/time";
import { fmt } from "../colors.js";
import { backend, die, ownDevice } from "./command.js";

export const shortRepo = (origin: string) => origin.replace(/^github\.com\//, "");
const at = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** A stop on a machine's runs that is still on, in words. */
export function runHoldWords(d: { line_hold?: { why: string; until?: number } }, now = Date.now()): string | null {
  const hold = d.line_hold;
  return hold && !(hold.until !== undefined && hold.until <= now) ? `closed for runs: ${hold.why}${hold.until ? ` (until ${at(hold.until)})` : ""}` : null;
}

/** When a stop ends: `--for 2h` from now, or `--until` a time with its zone. */
export function holdEnd(o: { for?: string; until?: string }, now = Date.now()): number | undefined {
  if (o.for && o.until) throw new Error("Give --for or --until, not both");
  if (o.for) return now + parseDuration(o.for);
  if (!o.until) return undefined;
  const end = /T.*(Z|[+-]\d\d:?\d\d)$/.test(o.until) ? Date.parse(o.until) : NaN;
  if (Number.isNaN(end)) throw new Error("--until takes a time with its zone, e.g. 2026-12-29T09:00Z");
  if (end <= now) throw new Error("That end time has passed already");
  return end;
}

/** A disk limit as typed: a number of GB, or "default" for the usual one (null). */
export function diskLimit(text: string): number | null {
  if (text === "default") return null;
  const gb = Number(text.replace(/\s*gb$/i, ""));
  if (!Number.isFinite(gb) || gb < 1) throw new Error("The limit is a number of GB, or default");
  return gb;
}

const orDie = <T>(read: () => T): T => { try { return read(); } catch (err) { return die((err as Error).message); } };

export function registerRunRules(devices: Command): void {
  devices
    .command("close-runs <device> <why...>")
    .description("Take no new change runs on one of your machines, by any way of starting them; what runs there goes on, and its label and repositories stay")
    .option("--for <time>", "Open again by itself after this long (2h, 1d)")
    .option("--until <time>", "Open again by itself at this time (2026-12-29T09:00Z)")
    .action(async (needle: string, words: string[], o: { for?: string; until?: string }) => {
      const until = orDie(() => holdEnd(o));
      const b = await backend();
      const d = await ownDevice(b, needle);
      const { line_hold } = await b.client.mutation(b.api.deviceReservation.setRunHold, { api_token: b.token, device_id: d.device_id, why: words.join(" "), ...(until !== undefined ? { until } : {}) });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} is ${runHoldWords({ line_hold })}`);
    });

  devices
    .command("open-runs <device>")
    .description("End a close-runs now")
    .action(async (needle: string) => {
      const b = await backend();
      const d = await ownDevice(b, needle);
      await b.client.mutation(b.api.deviceReservation.setRunHold, { api_token: b.token, device_id: d.device_id });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} is no longer closed for runs`);
    });

  devices
    .command("runs-of <device> [repos...]")
    .description("The repositories (owner/name) whose change runs one of your machines takes: cast flow run --device auto may choose it for them, and it refuses every other")
    .option("--none", "Open it for none: it takes runs by name only")
    .action(async (needle: string, repos: string[], o: { none?: boolean }) => {
      if (!repos.length && !o.none) die("Name the repositories, e.g. cast devices runs-of <device> owner/name, or --none");
      if (repos.length && o.none) die("Name repositories or --none, not both");
      const b = await backend();
      const d = await ownDevice(b, needle);
      const { run_repos } = await b.client.mutation(b.api.deviceReservation.setRunRules, { api_token: b.token, device_id: d.device_id, repos });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} takes ${run_repos.length ? `runs of ${run_repos.map(shortRepo).join(", ")} only` : "runs by name only"}`);
    });

  devices
    .command("run-disk <device> <gb>")
    .description("The free disk, in GB, one of your machines needs for one more change run; \"default\" for the usual limit")
    .action(async (needle: string, text: string) => {
      const disk_gb = orDie(() => diskLimit(text));
      const b = await backend();
      const d = await ownDevice(b, needle);
      await b.client.mutation(b.api.deviceReservation.setRunRules, { api_token: b.token, device_id: d.device_id, disk_gb });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} needs ${disk_gb === null ? "the usual free disk" : `${disk_gb} GB free disk`} for a run`);
    });
}
