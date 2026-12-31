/**
 * `cast devices`: the machines on your account and the ones your teams opened
 * to you, and everything Settings > Machines and Agent features do to them,
 * from the shell. Each verb calls the same server function the web's control
 * does (devices.ts), so the two cannot disagree about what a change means.
 */

import * as fs from "node:fs";
import type { Command } from "commander";
import {
  CLOUD_AGENT_CREDENTIALS,
  CLOUD_AGENT_PROVIDERS,
  PROVIDER_KEYS,
  STALE_MACHINE_MS,
  checkoutMeasured,
  cloudAgentSetupSentence,
  cliErrorMessage,
  deviceDisplayName,
  listedDeviceNames,
  getProviderKeySpec,
  isMachineSetting,
  isRecordsReservation,
  MACHINE_SETTINGS,
  machineOutOfService,
  snippetBySlug,
  syncHoldOf,
  VAULT_LIST_BLOCK,
  type AgentToolSetupStatus,
} from "@codecast/shared/contracts";
import { convexSiteOf } from "@codecast/shared/contracts/convexSite";
import { commandGroup } from "../commandGroupLookup.js";
import { fmt, icons } from "../colors.js";
import { formatAgeShort } from "../publishCommand.js";
import { fullConversationId } from "../fullConversationId.js";
import { convexClient } from "../remote/convexClient.js";
import { deviceId as localDeviceId } from "../remote/device.js";
import { requireDestructiveConfirm } from "../destructiveCommands.js";
import { promptHiddenSecret } from "../hiddenSecret.js";
import { encryptProviderKey } from "../providerKeyCrypto.js";
import { deviceListView } from "./listView.js";
import { deviceLine, pickDevice } from "./resolve.js";
import { sshHostIntent, sshRouteLines } from "./sshHost.js";
import { isCurrent, notCurrent, settle, summaryLine, unsettled, verdictLine, versionMark, type Verdict } from "./updateReport.js";

export type Team = { _id: string; name: string; role?: string };

/** `client` prints a server refusal and exits; `raw` throws it, for a verb that reports each machine's refusal on its own line. */
export type Backend = { client: any; raw: any; token: string; api: any };

export function die(message: string): never {
  console.error(fmt.error(message));
  process.exit(1);
}

/** The signed-in client, with every server refusal printed as its one sentence (cliErrorMessage) rather than a request id and stack. */
export async function backend(): Promise<Backend> {
  let b: Awaited<ReturnType<typeof convexClient>>;
  try {
    b = await convexClient();
  } catch {
    die("not signed in on this machine: run cast auth (or cast login - with a setup token where there is no browser)");
  }
  const said = <T>(p: Promise<T>): Promise<T> => p.catch((err) => die(cliErrorMessage(err)));
  const client = {
    query: (fn: any, args: any) => said(b.client.query(fn, args)),
    mutation: (fn: any, args: any) => said(b.client.mutation(fn, args)),
  };
  return { ...b, client, raw: b.client };
}

const ownDevices = (b: Backend): Promise<any[]> => b.client.query(b.api.devices.listDevices, { api_token: b.token });
const teamMachines = (b: Backend): Promise<any[]> => b.client.query(b.api.devices.listAgentBoxes, { api_token: b.token });
export const myTeams = async (b: Backend): Promise<Team[]> =>
  ((await b.client.query(b.api.teams.getUserTeams, { api_token: b.token })) ?? []).map((t: any) => ({ _id: String(t._id), name: t.name, role: t.role }));

/** One of your own machines by name; exits with the candidates when the name is not exactly one. */
export async function ownDevice(b: Backend, needle: string): Promise<any> {
  const r = pickDevice(await ownDevices(b), needle, "machine of yours");
  if ("error" in r) die(r.error);
  return r.device;
}

/** Teams by name or id. None named: your only team, or an error naming them all. */
export function pickTeams(teams: Team[], names: string[]): Team[] {
  if (teams.length === 0) die("you are on no team");
  if (names.length === 0) {
    if (teams.length === 1) return teams;
    die(`you are on ${teams.length} teams; name one:\n${teams.map((t) => `  ${t.name}`).join("\n")}`);
  }
  return names.map((n) => {
    const q = n.toLowerCase();
    const exact = teams.filter((t) => t._id === n || t.name.toLowerCase() === q);
    const hits = exact.length ? exact : teams.filter((t) => t.name.toLowerCase().includes(q));
    if (hits.length !== 1) die(`${hits.length ? `"${n}" names ${hits.length} teams` : `no team of yours matches "${n}"`}:\n${(hits.length ? hits : teams).map((t) => `  ${t.name}`).join("\n")}`);
    return hits[0];
  });
}

/** Pad to a visible width: colour codes take no columns. */
const visibleWidth = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").length;
const pad = (text: string, width: number) => text + " ".repeat(Math.max(1, width - visibleWidth(text)));

/** Names for a list: the display name, plus the hostname (or a short id) where two machines would otherwise read the same. */
function listNames(names: Map<string, { name: string; host?: string }>): Map<string, string> {
  return new Map([...names].map(([id, n]) => [id, n.host ? `${n.name} ${fmt.muted(n.host)}` : n.name]));
}

const seen = (d: any) => (d.online ? fmt.success("online") : fmt.muted(`${formatAgeShort(Date.now() - d.last_seen)} ago`));

function version(d: any, latest: string | null): string {
  if (!d.cli_version) return fmt.muted("—");
  const mark = versionMark(d, latest);
  if (mark === "below floor") return fmt.error(`${d.cli_version} (below floor)`);
  if (mark === "update") return fmt.warning(`${d.cli_version} (update)`);
  return d.cli_version;
}

/** The release the manifest names now (updateReport.versionMark), or null when it cannot be read. */
async function latestRelease(): Promise<string | null> {
  const { updater } = await import("../update.js");
  return (await updater.fetchManifest().catch(() => null))?.version ?? null;
}

/** Wait for the daemon's answer to a watched command, up to `seconds`. */
async function awaitOutcome(b: Backend, commandId: string, seconds: number): Promise<any | null> {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    const out = await b.client.query(b.api.devices.watchedCommandOutcome, { api_token: b.token, command_id: commandId });
    if (out && out.state !== "pending") return out;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

/** The daemon's answer, or a line saying it has not answered and the command is still queued. */
async function reportOutcome(b: Backend, d: any, commandId: string, seconds: number, json: boolean, render: (out: any) => void): Promise<void> {
  const out = seconds > 0 ? await awaitOutcome(b, commandId, seconds) : null;
  if (json) { console.log(JSON.stringify({ command_id: commandId, outcome: out })); return; }
  if (!out) {
    console.log(`${fmt.warning("queued")} ${deviceDisplayName(d)} has not answered${d.online ? "" : " (offline)"}; it runs when the daemon next reads its commands`);
    return;
  }
  if (out.state === "failed") die(`${deviceDisplayName(d)}: ${out.error}`);
  render(out);
}

function printSetup(s: AgentToolSetupStatus): void {
  const mark = (ok: boolean, label: string) => `${ok ? fmt.success(icons.check) : fmt.error(icons.cross)} ${label}`;
  console.log(`${s.tool}: ${s.ready ? fmt.success("ready") : fmt.warning("not ready")}`);
  if (s.tool === "browser") {
    console.log(`  ${mark(s.chrome_running, "Chrome running")}  ${mark(s.paired, "extension paired")}  ${mark(s.connected, "connected")}`);
  } else {
    console.log(`  ${mark(s.supported, "supported")}  ${mark(s.accessibility, "Accessibility")}  ${mark(s.screen_recording, "Screen Recording")}`);
  }
  if (s.detail) console.log(`  ${fmt.muted(s.detail)}`);
}

function sharedNames(d: any, teams: Team[]): string {
  return (d.shared_team_ids ?? []).map((id: string) => teams.find((t) => t._id === id)?.name ?? id.slice(0, 8)).join(", ");
}

export function registerDevicesCommand(program: Command): void {
  const devices = program
    .command("devices")
    .alias("machines")
    .description(commandGroup("devices").description);

  devices
    .command("ls", { isDefault: true })
    .alias("list")
    .description("Your machines and the team machines opened to you: state, version, sharing")
    .option("--all", "Also list team machines out of service (offline a day or more, or a cloud host that is gone)")
    .option("--json", "Machine-readable")
    .action(async (o: { json?: boolean; all?: boolean }) => {
      const b = await backend();
      const [own, allTeam, teams, latest] = await Promise.all([ownDevices(b), teamMachines(b), myTeams(b), o.json ? null : latestRelease()]);
      const now = Date.now();
      const view = deviceListView(own, allTeam, { all: o.all, now });
      const team = view.team;
      if (o.json) { console.log(JSON.stringify({ this_device: localDeviceId(), devices: own, team_machines: team, teams }, null, 2)); return; }
      const here = localDeviceId();
      const sorted = [...own].sort((a, b2) => Number(b2.online) - Number(a.online) || b2.last_seen - a.last_seen);
      const names = listNames(view.names);
      const line = (d: any, tail: string) =>
        console.log(`  ${fmt.id(d.device_id.slice(0, 8))}  ${pad(names.get(d.device_id)!, 44)}${pad(d.platform, 7)}${pad(version(d, latest), 19)}${pad(seen(d), 14)}${tail}`);
      console.log(fmt.highlight(`Your machines`) + fmt.muted(`  ${own.filter((d) => d.online).length} of ${own.length} online`));
      for (const d of sorted) {
        const tags = [
          d.device_id === here ? fmt.accent("this machine") : "",
          d.is_remote ? "cloud" : "",
          d.reserved_for ? fmt.warning(`reserved: ${d.reserved_for}`) : "",
          machineOutOfService(d, own, now) ? fmt.muted("inactive") : "",
          (d.shared_team_ids?.length ?? 0) ? fmt.accent(`shared: ${sharedNames(d, teams)}`) : "",
        ].filter(Boolean).join("  ");
        line(d, tags);
      }
      if (team.length) {
        console.log("\n" + fmt.highlight("Team machines") + fmt.muted("  sessions you start here run as their owner"));
        for (const t of team) {
          const owner = t.is_bot ? `bot ${t.bot_name ?? ""}` : (t.runner_name ?? "a teammate");
          const teamName = teams.find((x) => x._id === String(t.team_id))?.name ?? "";
          line(t, fmt.muted(`${owner} · ${teamName}`));
        }
      }
      const stale = own.filter((d) => !d.online && !d.reserved_for?.trim() && machineOutOfService(d, own, now));
      if (stale.length) console.log(fmt.muted(`\n${stale.length} inactive (not seen in ${STALE_MACHINE_MS / 3_600_000}h): cast devices rm --stale`));
      if (view.hiddenTeam) console.log(fmt.muted(`${stale.length ? "" : "\n"}${view.hiddenTeam} team machine${view.hiddenTeam === 1 ? "" : "s"} out of service not shown: cast devices --all`));
    });

  devices
    .command("show <device>")
    .description("One machine in full: version, sharing, settings, keys, repos, checkouts")
    .option("--json", "Machine-readable")
    .action(async (needle: string, o: { json?: boolean }) => {
      const b = await backend();
      const [own, team, teams, latest] = await Promise.all([ownDevices(b), teamMachines(b), myTeams(b), latestRelease()]);
      const r = pickDevice([...own, ...team.filter((t) => !own.some((d) => d.device_id === t.device_id))], needle);
      if ("error" in r) die(r.error);
      const d = r.device;
      if (o.json) { console.log(JSON.stringify(d, null, 2)); return; }
      const row = (k: string, v: string) => console.log(`  ${fmt.label(k.padEnd(12))} ${v}`);
      console.log(fmt.highlight(deviceDisplayName(d)));
      row("id", d.device_id);
      row("platform", `${d.platform}${d.is_remote ? " (cloud host)" : ""}${d.hostname ? `  ${d.hostname}` : ""}`);
      row("state", seen(d));
      row("version", version(d, latest));
      if (d.ssh_host) row("ssh", d.ssh_host);
      if (d.owner_user_id) {
        row("owner", d.is_bot ? `bot ${d.bot_name ?? ""}` : (d.runner_name ?? "a teammate"));
        row("via team", teams.find((t) => t._id === String(d.team_id))?.name ?? String(d.team_id));
        return;
      }
      row("shared", (d.shared_team_ids?.length ?? 0) ? sharedNames(d, teams) : fmt.muted("private"));
      row("placement", d.reserved_for ? fmt.warning(`reserved for ${d.reserved_for}`) : fmt.muted("any work"));
      const s = d.settings ?? {};
      const on = Object.entries(s.snippets ?? {}).filter(([, v]) => v).map(([k]) => k);
      row("settings", [
        `hooks ${s.hooks_enabled === false ? "off" : "on"}`,
        `auto-update ${s.auto_update === false ? "off" : "on"}`,
        `stable ${s.stable_mode ?? "off"}${s.stable_global ? " (global)" : ""}`,
      ].join(", "));
      const rounds = s.change_checks_per_machine;
      if (rounds !== undefined) row("change runs", rounds === 0 ? fmt.warning("none (change_checks.per_machine is 0)") : `${rounds} checked at once, the rest wait in line`);
      if (on.length) row("snippets", on.join(", "));
      row("keys", (d.managed_provider_ids?.length ?? 0) ? d.managed_provider_ids.join(", ") : fmt.muted("none managed"));
      const hold = syncHoldOf(d);
      if (hold) row("sync", fmt.warning(hold));
      for (const blk of d.cloud_agent_blocks ?? []) {
        if (blk.provider === VAULT_LIST_BLOCK) continue;
        const spec = (CLOUD_AGENT_PROVIDERS as Record<string, any>)[blk.provider];
        row("cloud agent", fmt.warning(spec ? cloudAgentSetupSentence(spec, blk, deviceDisplayName(d)) : `${blk.provider}: ${blk.kind.replace(/_/g, " ")}${blk.reason ? ` (${blk.reason})` : ""}`));
      }
      if (d.pending_sync_count) row("sync", fmt.warning(`${d.pending_sync_count} pending`));
      if (d.loop_freeze_1h_ms) row("freezes", `${Math.round(d.loop_freeze_1h_ms / 1000)}s in the last hour${d.loop_freeze_top ? ` (${d.loop_freeze_top})` : ""}`);
      for (const g of (d.git_plane ?? []).filter(checkoutMeasured)) {
        const state = g.needs_access ? fmt.warning("needs access") : !g.origin_ok ? fmt.error("no usable origin") : g.fetch_ok === false ? fmt.error("fetch failing") : fmt.success("ok");
        row("repo", `${g.root}  ${g.branch ?? ""} ${state}`);
      }
      if (d.git_pubkey && (d.git_plane ?? []).some((g: any) => g.needs_access)) row("git key", d.git_pubkey);
      row("checkouts", String(d.local_project_roots?.length ?? 0));
    });

  devices
    .command("share <device> [teams...]")
    .description("Open one of your machines to a team: teammates can start sessions on it, which run as you")
    .option("--yes", "Skip the confirmation")
    .action(async (needle: string, names: string[], o: { yes?: boolean }) => {
      const b = await backend();
      const d = await ownDevice(b, needle);
      const add = pickTeams(await myTeams(b), names);
      await requireDestructiveConfirm(["devices", "share"], { yes: o.yes, args: [needle, ...names] });
      const next = [...new Set([...(d.shared_team_ids ?? []), ...add.map((t) => t._id)])];
      await b.client.mutation(b.api.devices.setDeviceShares, { api_token: b.token, device_id: d.device_id, team_ids: next });
      console.log(`${fmt.success("ok")} ${add.map((t) => t.name).join(", ")} can start sessions on ${deviceDisplayName(d)}; they run as you`);
    });

  devices
    .command("unshare <device> [teams...]")
    .description("Close one of your machines to a team (every team when none is named)")
    .action(async (needle: string, names: string[]) => {
      const b = await backend();
      const d = await ownDevice(b, needle);
      const teams = await myTeams(b);
      const drop = names.length ? new Set(pickTeams(teams, names).map((t) => t._id)) : null;
      const next = drop ? (d.shared_team_ids ?? []).filter((id: string) => !drop.has(id)) : [];
      await b.client.mutation(b.api.devices.setDeviceShares, { api_token: b.token, device_id: d.device_id, team_ids: next });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} ${next.length ? `is shared with ${sharedNames({ shared_team_ids: next }, teams)} only` : "is private"}`);
    });

  devices
    .command("rename <device> [name...]")
    .description("Name one of your machines, as every screen shows it; with no name it goes back to its automatic one")
    .action(async (needle: string, words: string[]) => {
      const b = await backend();
      const d = await ownDevice(b, needle);
      const { display_name } = await b.client.mutation(b.api.deviceAppearance.renameDevice, { api_token: b.token, device_id: d.device_id, name: words.join(" ") });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} is now called ${deviceDisplayName({ ...d, display_name })}`);
    });

  devices
    .command("reserve <device> <purpose...>")
    .description("Keep one of your machines for one job: automatic placement skips it, so work lands there only by name (--device, a move, a line slot)")
    .action(async (needle: string, words: string[]) => {
      const purpose = words.join(" ").trim();
      if (!purpose) die("Name the job it is kept for, e.g. cast devices reserve <device> Union line");
      const b = await backend();
      const d = await ownDevice(b, needle);
      const res = await b.client.mutation(b.api.deviceReservation.setDeviceReservation, { api_token: b.token, device_id: d.device_id, purpose });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} is reserved for ${res.reserved_for}`);
    });

  devices
    .command("allow <device> [sessions...]")
    .description("On a machine kept for its records: the sessions that may still go on over a usage limit, each when it is named alone. <session>:move may change account too, which cast accounts use --continue --session needs. The list you give replaces the one before, none empties it, and no list prints it")
    .action(async (needle: string, refs: string[]) => {
      const b = await backend();
      const d = await ownDevice(b, needle);
      if (refs.length) {
        const at = { siteUrl: convexSiteOf(b.raw.url) ?? die("this server has no address for the command line"), apiToken: b.token };
        const allow = await Promise.all(refs.filter((ref) => ref !== "none").map(async (ref) => {
          const move = ref.endsWith(":move");
          return { conversation_id: await fullConversationId(at, move ? ref.slice(0, -5) : ref), ...(move ? { move } : {}) };
        }));
        await b.client.mutation(b.api.deviceReservation.setDeviceReservation, { api_token: b.token, device_id: d.device_id, allow });
      }
      // Read back from the server, so what is printed is what stands.
      const now = refs.length ? await ownDevice(b, d.device_id) : d;
      const list = now.records_allow ?? [];
      console.log(`${deviceDisplayName(now)} · ${now.reserved_for ? `reserved for ${now.reserved_for}` : "not reserved"}`);
      if (!isRecordsReservation(now)) console.log("  not kept for its records: no list applies, and none holds a session back here");
      else console.log(list.length ? list.map((a: any) => `  ${a.conversation_id}  ${a.move ? "goes on when named, may change account" : "goes on when named, on the account it has"}`).join("\n") : "  no session may go on over a usage limit");
    });

  devices
    .command("unreserve <device>")
    .description("Open a reserved machine to any work again")
    .action(async (needle: string) => {
      const b = await backend();
      const d = await ownDevice(b, needle);
      await b.client.mutation(b.api.deviceReservation.setDeviceReservation, { api_token: b.token, device_id: d.device_id, purpose: "" });
      console.log(`${fmt.success("ok")} ${deviceDisplayName(d)} takes any work again`);
    });

  devices
    .command("rm [devices...]")
    .alias("remove")
    .description("Remove offline machines from your list (sessions and transcripts stay; a daemon that runs again lists itself)")
    .option("--stale", "Every machine out of service: not seen in a day, or a cloud host whose instance is gone")
    .action(async (needles: string[], o: { stale?: boolean }) => {
      const b = await backend();
      const own = await ownDevices(b);
      const now = Date.now();
      const targets = o.stale
        ? own.filter((d) => !d.online && !d.reserved_for?.trim() && machineOutOfService(d, own, now))
        : needles.map((n) => { const r = pickDevice(own, n, "machine of yours"); if ("error" in r) die(r.error); return r.device; });
      if (!targets.length) { console.log(o.stale ? "no inactive machines" : "name machines to remove, or pass --stale"); return; }
      const res = await b.client.mutation(b.api.devices.removeDevices, { api_token: b.token, device_ids: targets.map((d: any) => d.device_id) });
      for (const id of res.removed) console.log(`${fmt.success("removed")} ${deviceLine(own.find((d) => d.device_id === id) ?? { device_id: id })}`);
      for (const s of res.skipped) console.log(`${fmt.warning("kept")}    ${deviceLine(own.find((d) => d.device_id === s.device_id) ?? { device_id: s.device_id })}: ${s.reason === "online" ? "online; stop its daemon (cast stop) first" : s.reason === "reserved" ? "reserved; cast devices unreserve it first" : s.reason}`);
      if (res.skipped.length) process.exitCode = 1;
    });

  devices
    .command("update [devices...]")
    .description("Update codecast on machines to the latest release and report what each one runs (works with automatic update off)")
    .option("--all", "Every machine of yours (inactive ones are listed and skipped)")
    .option("--wait <seconds>", "How long to wait for the machines to update", "300")
    .action(async (needles: string[], o: { all?: boolean; wait: string }) => {
      if (!o.all && !needles.length) die("name machines to update, or pass --all");
      const waitS = Number(o.wait);
      if (!Number.isFinite(waitS) || waitS < 0) die(`--wait takes seconds, not "${o.wait}"`);
      // The release as the manifest says now: a machine's own check is cached
      // for up to a day and cannot say whether it is current.
      const { updater } = await import("../update.js");
      const manifest = await updater.fetchManifest().catch(() => null);
      if (!manifest) die("could not read the release manifest (dl.codecast.sh), so cannot tell which machines are current");
      const latest = manifest.version;
      const b = await backend();
      const own = await ownDevices(b);
      const now = Date.now();
      const targets = o.all
        ? own
        : needles.map((n) => { const r = pickDevice(own, n, "machine of yours"); if ("error" in r) die(r.error); return r.device; });

      const names = listNames(listedDeviceNames(targets));
      const nameOf = (d: any) => names.get(d.device_id) ?? deviceDisplayName(d);
      const verdicts = new Map<string, Verdict>();
      const asked = new Map<string, { at: number; from?: string }>();
      for (const d of targets) {
        if (isCurrent(d.cli_version, latest)) { verdicts.set(d.device_id, { kind: "current" }); continue; }
        if (o.all && !d.online && machineOutOfService(d, own, now)) {
          verdicts.set(d.device_id, { kind: "skipped", reason: `inactive, last seen ${formatAgeShort(now - d.last_seen)} ago (cast devices remove --stale)` });
          continue;
        }
        // Runs from source, or from a folder it cannot write (an MDM install):
        // nothing here can update it, so --all lists it rather than fail on it.
        if (o.all && d.can_self_update === false) {
          verdicts.set(d.device_id, { kind: "skipped", reason: d.distribution === "source" ? "runs from source" : "cannot replace its own binary (folder not writable, or installed by an MDM)" });
          continue;
        }
        try {
          const res = await b.raw.mutation(b.api.devices.requestDeviceUpdate, { api_token: b.token, device_id: d.device_id, version: latest });
          asked.set(d.device_id, { at: res.requested_at, from: d.cli_version });
          console.log(`${fmt.muted("asked")} ${nameOf(d)} (on ${d.cli_version ?? "unknown"}) to update to ${latest}`);
        } catch (err) {
          verdicts.set(d.device_id, { kind: "failed", reason: cliErrorMessage(err) });
        }
      }

      // Each asked machine until its daemon reports the release running, or
      // its run fails, or the wait ends. A restarting daemon is briefly offline.
      // The roster as of each request, until a poll reads it back.
      let rows = new Map<string, any>(targets.map((d) => {
        const ask = asked.get(d.device_id);
        return [d.device_id, ask ? { ...d, update_requested_at: ask.at, update_state: "requested" } : d];
      }));
      const until = Date.now() + waitS * 1000;
      const waiting = (id: string) => !verdicts.has(id) && (rows.get(id)?.online || rows.get(id)?.update_state === "installing");
      if ([...asked.keys()].some(waiting) && waitS > 0) console.log(fmt.muted(`waiting up to ${waitS}s for the machines to update…`));
      while ([...asked.keys()].some(waiting) && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 3000));
        const fresh: any[] | null = await b.raw.query(b.api.devices.listDevices, { api_token: b.token }).catch(() => null);
        if (!fresh) continue;
        rows = new Map(fresh.map((d) => [d.device_id, d]));
        for (const [id, { at, from }] of asked) {
          if (verdicts.has(id) || !rows.get(id)) continue;
          const v = settle(rows.get(id), latest, at);
          if (!v) continue;
          verdicts.set(id, v.kind === "updated" ? { kind: "updated", from } : v);
          console.log(fmt.muted(`${v.kind === "updated" ? "updated" : "failed"} ${nameOf(rows.get(id))}`));
        }
      }
      for (const [id, { at }] of asked) {
        if (verdicts.has(id)) continue;
        const row = rows.get(id) ?? {};
        const seenAgo = row.last_seen ? formatAgeShort(Date.now() - row.last_seen) : undefined;
        verdicts.set(id, settle(row, latest, at) ?? unsettled(row, Math.round(waitS), seenAgo));
      }

      console.log(`\nlatest release ${latest}`);
      const width = Math.max(...targets.map((d) => visibleWidth(nameOf(d)))) + 2;
      for (const d of targets) {
        const row = rows.get(d.device_id) ?? d;
        console.log(verdictLine(verdicts.get(d.device_id)!, pad(nameOf(d), width), row.cli_version));
      }
      const all = [...verdicts.values()];
      console.log(summaryLine(all, latest));
      if (all.some(notCurrent)) process.exitCode = 1;
    });

  devices
    .command("ssh-host <device> [host]")
    .description("How to reach a machine over ssh, for attach commands: no host prints the saved one and whether codecast has a key for it here, a host sets it, --clear removes it; an admin may set a team agent box's")
    .option("--clear", "Remove the saved ssh host")
    .action(async (needle: string, host: string | undefined, o: { clear?: boolean }) => {
      const intent = sshHostIntent(host, o);
      if (intent.kind === "error") die(intent.message);
      const b = await backend();
      const [own, team] = await Promise.all([ownDevices(b), teamMachines(b)]);
      const editable = [...own, ...team.filter((t) => t.can_edit && !own.some((d) => d.device_id === t.device_id))];
      const r = pickDevice(editable, needle, "machine you can edit");
      if ("error" in r) die(r.error);
      const d = r.device;
      if (intent.kind === "show") {
        const [{ readHosts, toRemoteHost }, { readCheckHosts }, { sshCommandTo }] = await Promise.all([
          import("../browser/cloudHost.js"), import("../hosts/adopt.js"), import("../remote/session-move.js"),
        ]);
        const manager = own.find((m) => m.device_id === d.cloud_host?.managed_by);
        for (const l of sshRouteLines({
          name: deviceDisplayName(d), saved: d.ssh_host, isSelf: d.device_id === localDeviceId(), deviceId: d.device_id,
          cloudHost: d.cloud_host, registered: readHosts(), checkHosts: readCheckHosts(), keyExists: fs.existsSync,
          sshCommand: (h) => sshCommandTo(toRemoteHost(h)), managedHere: d.cloud_host?.managed_by === localDeviceId(),
          ...(manager ? { managerName: deviceDisplayName(manager) } : {}),
        })) console.log(l);
        return;
      }
      const res = await b.client.mutation(b.api.devices.setDeviceSshHost, {
        api_token: b.token,
        device_id: d.device_id,
        ssh_host: intent.kind === "set" ? intent.host : "",
        ...(d.owner_user_id ? { owner_user_id: d.owner_user_id } : {}),
      });
      console.log(res.ssh_host ? `${fmt.success("ok")} ${deviceDisplayName(d)}: ssh ${res.ssh_host}` : `${fmt.success("ok")} cleared ${deviceDisplayName(d)}'s ssh host`);
    });

  // app_push is the server's own switch (convex lib/hostPushAccess.ts): no daemon knows the name.
  const settings = [...Object.keys(MACHINE_SETTINGS), "app_push"].join(", ");
  devices
    .command("set <device> <setting> <value>")
    .description(`Turn a setting (${settings}) or an installed snippet on or off, or set stable to solo|team|off. app_push lets a listed cloud machine push through the codecast GitHub App, which is for the machine's person to decide`)
    .option("--global", "stable only: inject in every project, not just this one")
    .action(async (needle: string, setting: string, value: string, o: { global?: boolean }) => {
      // The setting and value are checked before any network call, so a typo
      // is answered at once and names the right form.
      const v = value.toLowerCase();
      let args: Record<string, unknown>;
      if (setting === "stable") {
        if (!["solo", "team", "off"].includes(v)) die(`stable takes solo, team or off (got "${value}"): cast devices set ${needle} stable team`);
        args = { snippet: "stable", enabled: v !== "off", mode: v, global: !!o.global };
      } else {
        const name = setting === "app_push" || isMachineSetting(setting) ? setting : snippetBySlug(setting)?.slug;
        if (!name) die(`unknown setting "${setting}": ${settings}, stable, or a snippet (cast install --help lists them)`);
        if (!["on", "off", "true", "false"].includes(v)) die(`${setting} takes on or off (got "${value}"): cast devices set ${needle} ${setting} off`);
        args = { snippet: name, enabled: v === "on" || v === "true" };
      }
      const b = await backend();
      const d = await ownDevice(b, needle);
      await b.client.mutation(b.api.devices.setDeviceSnippet, { api_token: b.token, device_id: d.device_id, ...args });
      console.log(`${fmt.success("ok")} ${setting} ${v} on ${deviceDisplayName(d)}${d.online || setting === "app_push" ? "" : fmt.warning(" (offline: lands only if it is back within 5 minutes)")}`);
    });

  devices
    .command("key <device> <op> <provider>")
    .description(`Set or remove a provider API key on a machine (op: set|rm); the key is sealed to that machine and never reaches the server readable. Providers: ${PROVIDER_KEYS.map((p) => p.id).join(", ")}`)
    .option("--wait <seconds>", "How long to wait for the machine to check the key", "30")
    .option("--json", "Machine-readable")
    .action(async (needle: string, op: string, provider: string, o: { wait: string; json?: boolean }) => {
      const spec = getProviderKeySpec(provider);
      if (!spec) die(`unknown provider "${provider}": ${PROVIDER_KEYS.map((p) => p.id).join(", ")}`);
      if (op !== "set" && op !== "rm") die(`the second word is set or rm (got "${op}"): cast devices key ${needle} set ${provider}`);
      const b = await backend();
      const d = await ownDevice(b, needle);
      if (op === "rm") {
        await b.client.mutation(b.api.devices.enqueueProviderKeyCommand, { api_token: b.token, device_id: d.device_id, op: "remove", provider: spec.id });
        console.log(`${fmt.success("ok")} removing the ${spec.label} key from ${deviceDisplayName(d)}`);
        return;
      }
      if (!d.provider_key_pubkey) die(`${deviceDisplayName(d)} runs a codecast too old to receive keys; cast devices update ${d.device_id.slice(0, 8)}`);
      const key = (await promptHiddenSecret(`Paste ${spec.label} API key for ${deviceDisplayName(d)} (hidden): `)).trim();
      if (!key) die("no key given");
      const payload = encryptProviderKey(d.provider_key_pubkey, spec.id, key);
      const res = await b.client.mutation(b.api.devices.enqueueProviderKeyCommand, { api_token: b.token, device_id: d.device_id, op: "set", provider: spec.id, payload });
      await reportOutcome(b, d, res.command_id, Number(o.wait) || 0, !!o.json, (out) =>
        console.log(`${fmt.success("ok")} ${spec.label} key set on ${deviceDisplayName(d)}${out.account ? ` (${out.account})` : ""}${out.detail ? `\n  ${fmt.warning(out.detail)}` : ""}`));
    });

  devices
    .command("login <device> <provider>")
    .description(`Check or start a cloud agent sign-in on a machine (${Object.keys(CLOUD_AGENT_PROVIDERS).join(", ")}); starting prints the page and code to finish it anywhere`)
    .option("--start", "Start a sign-in rather than check the current one")
    .option("--replace <what>", "With --start: end what the machine signs in with now, a login (on every machine that has it) or an api_key")
    .option("--wait <seconds>", "How long to wait for the machine's answer", "60")
    .option("--json", "Machine-readable")
    .action(async (needle: string, provider: string, o: { start?: boolean; replace?: string; wait: string; json?: boolean }) => {
      const replaces = CLOUD_AGENT_CREDENTIALS.find((c) => c === (o.replace ?? "none"));
      if (!replaces) die(`--replace takes login or api_key (got "${o.replace}")`);
      if (!Object.prototype.hasOwnProperty.call(CLOUD_AGENT_PROVIDERS, provider)) die(`unknown provider "${provider}": ${Object.keys(CLOUD_AGENT_PROVIDERS).join(", ")}`);
      const b = await backend();
      const d = await ownDevice(b, needle);
      const res = await b.client.mutation(b.api.devices.enqueueCloudAgentLoginCommand, {
        api_token: b.token, device_id: d.device_id, provider, op: o.start ? "start" : "check", ...(o.start ? { device_code: true, replaces } : {}),
      });
      await reportOutcome(b, d, res.command_id, Number(o.wait) || 0, !!o.json, (out) => {
        if (out.login) console.log(`${provider} on ${deviceDisplayName(d)}: ${out.login === "signed_in" ? fmt.success("signed in") : fmt.warning(out.login.replace("_", " "))}${out.account ? ` (${out.account})` : ""}`);
        if (out.url) console.log(`  open ${out.url}${out.detail ? ` and enter ${fmt.highlight(out.detail)}` : ""}`);
        else if (out.detail) console.log(`  ${out.detail}`);
        // A start answered with the login's state started nothing: the machine has something the command did not name.
        if (o.start && out.login && out.login !== "unreachable") console.log(out.login === "signed_out" && !out.detail ? "  Nothing was started: there is no credential to replace. Leave out --replace." : `  Nothing was started. To sign in anyway, add --replace ${out.login === "signed_out" ? "api_key" : "login, which ends that login on every machine that has it"}.`);
      });
    });

  devices
    .command("setup <device> <tool>")
    .description("Check or start a machine's setup for agent tools: browser (the Chrome extension) or computer (macOS grants)")
    .option("--start", "Open the next setup step on that machine's screen")
    .option("--wait <seconds>", "How long to wait for the machine's answer", "30")
    .option("--json", "Machine-readable")
    .action(async (needle: string, tool: string, o: { start?: boolean; wait: string; json?: boolean }) => {
      if (tool !== "browser" && tool !== "computer") die(`tool is browser or computer (got "${tool}"): cast devices setup ${needle} browser`);
      const b = await backend();
      const d = await ownDevice(b, needle);
      const res = await b.client.mutation(b.api.devices.enqueueAgentToolSetupCommand, { api_token: b.token, device_id: d.device_id, tool, op: o.start ? "start" : "check" });
      await reportOutcome(b, d, res.command_id, Number(o.wait) || 0, !!o.json, (out) => {
        if (out.setup) printSetup(out.setup);
        else console.log(`${fmt.success("ok")} ${out.detail ?? `${tool} setup sent to ${deviceDisplayName(d)}`}`);
      });
    });
}
