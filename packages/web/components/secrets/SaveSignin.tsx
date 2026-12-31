"use client";
// Saving a site's sign-in (docs/architecture/vault.md "Saved sign-ins"), the
// two ways a person can: from their own Chrome on one of their online laptops
// (secrets.requestSigninCapture queues `vault_capture_signin` there; the
// laptop reads the cookies and stores them itself, after a check that Chrome
// holds them), or through the agent browser, which is a command to run. The web never holds a cookie: it sends a
// site and a name, and reads back the command's outcome, a count and an
// account name or the reason it failed.

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useMutation } from "convex/react";
import { Check, ChevronDown, ExternalLink, Laptop, Loader2 } from "lucide-react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { SECRET_NAME_RE, keepsOwnLogin, signinName, signinSite, type SecretMeta } from "@codecast/shared/contracts/secrets";
import { listedDeviceNames } from "@codecast/shared/contracts";
import { peopleOf } from "@codecast/shared/team/memberKind";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { useQueryNoThrow } from "../../hooks/useQueryNoThrow";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { localDeviceIdOf } from "../../hooks/useLocalDeviceId";
import { useDevices, deviceDisplayName, type Device } from "../DeviceBadge";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ConsequentialSwitch, SwitchReview } from "../consequential/ConsequentialSwitch";
import { KeyCap } from "../KeyCap";
import { ScopePicker, type VaultScope } from "./AddSecretDialog";
import { AccessChip, OnlyPicker } from "./AccessSection";
import { grantTo } from "@codecast/shared/contracts/secretAccess";
import { ADMINS_PICK, accessOfPicks, useKeptAsker, type OnlyPick } from "../../hooks/useCreateSecret";
import { CommandDisclosure, KindGlyph, Row } from "./parts";
import { FIELD_MONO, VAULT_DIALOG } from "../../lib/secretLook";
import { cn } from "../../lib/utils";
import { buttonVariants } from "../ui/button";
import { shareSigninLedger, signinAutofillLedger } from "../../lib/secretLedgers";
import { vaultFailure } from "./vaultModel";
import { useSampleVault, type SampleVault } from "./sampleVault";
import { modernButton } from "../ui/modernLook";
import { rosterOfTeam } from "../../lib/activeTeam";
import { useSyncVaultGroups, useVaultAdminsOnly, useVaultGroups } from "../../hooks/useSyncSecrets";

type Team = { id: string; name: string } | null;
type Saved = { short_id: string; name: string; host: string; cookies: number; action: "created" | "rotated" | "filled"; account_hint?: string };

/** Disambiguated human name for a laptop inside a list (hostname or short id only when display names collide). */
function formatListedName(names: Map<string, { name: string; host?: string }>, d: Device): string {
  const n = names.get(d.device_id);
  if (!n) return deviceDisplayName(d);
  return n.host ? `${n.name} (${n.host})` : n.name;
}

/** The command a person runs in their own terminal to save it from their Chrome there (agents are refused this read). */
function terminalLine(host: string, name: string, team: Team): string {
  const site = host || "<site>";
  const where = team ? ` --team ${/^[\w.-]+$/.test(team.name) ? team.name : `"${team.name.replace(/"/g, '\\"')}"`}` : " --personal";
  return `cast vault save-signin ${site} --from-chrome${name && name !== signinName(host) ? ` --name ${name}` : ""}${where}`;
}

/** The command's outcome in words a person can act on. */
function captureFailure(error: string, laptop: string): string {
  if (error === "expired_ttl") return `${laptop} never picked it up: is it asleep, or its codecast daemon stopped?`;
  if (/Unknown command/i.test(error)) return `codecast on ${laptop} is too old for this: run cast update there`;
  return error;
}

/** `profile` is the Chrome profile a 0 count was read from (a laptop on an older codecast leaves it out). */
type Checked = { host: string; cookies: number; account_hint?: string; profile?: string };

/** A sample Vault's one laptop, whose Chrome always holds the site. */
const SAMPLE_LAPTOPS: Device[] = [{ device_id: "sample-laptop", label: "Sample laptop", platform: "darwin", last_seen: 0, is_remote: false, local_project_roots: [], online: true }];

/**
 * The online laptops a sign-in can be read from, in an order that holds: the
 * one the person is at, then by id. The first is the default until they pick.
 * The roster itself is ordered by last heartbeat, which swaps two online
 * laptops every few seconds, under a press or a pointer. Nor is this the
 * new-session default, which passes over a machine reserved from new work: a
 * reservation says nothing about whose Chrome is signed in.
 */
function useLaptops(onlineLocals: Device[]): Device[] {
  const here = useInboxStore(localDeviceIdOf);
  return useMemo(
    () => [...onlineLocals].sort((a, b) => Number(b.device_id === here) - Number(a.device_id === here) || a.device_id.localeCompare(b.device_id)),
    [onlineLocals, here],
  );
}

/** What a laptop would answer a sample Vault's command, at once. */
function sampleAnswer(sample: SampleVault, check: boolean, args: { site: string; name: string; team: Team }) {
  return JSON.stringify(check ? { host: args.site, cookies: 2, account_hint: "sample@example.test" } : sample.saveSignin(args));
}

type CommandStage = "sending" | "queued" | "working";

/** One `requestSigninCapture` command on a laptop and its answer: a check (counts the cookies) or a save. A sample Vault answers it itself. */
function useLaptopCommand<T>(check: boolean) {
  const t = useT();
  const request = useMutation(api.secrets.requestSigninCapture);
  const sample = useSampleVault();
  // `id` is null from the press until the server has queued the command.
  const [sent, setSent] = useState<{ id: Id<"daemon_commands"> | null; laptop: string; at: number; answer?: string } | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const { data: live, error: liveError } = useQueryNoThrow(api.users.getCommandResult, sent?.id && !sent.answer ? { command_id: sent.id } : "skip");
  const data = sent?.answer ? { result: sent.answer, error: undefined, claimed_at: Date.now() } : live;
  // Which press is current: an answer to one that was reset or pressed over is dropped.
  const press = useRef(0);
  const reset = () => {
    press.current++;
    setRefused(null);
    setSent(null);
  };
  const start = async (args: { site: string; name: string; device: Device; laptopName?: string; team: Team; only?: OnlyPick[] }) => {
    reset();
    const laptopName = args.laptopName || deviceDisplayName(args.device);
    if (sample) return setSent({ id: "sample" as Id<"daemon_commands">, laptop: laptopName, at: Date.now(), answer: sampleAnswer(sample, check, args) });
    const mine = press.current;
    const at = Date.now();
    setSent({ id: null, laptop: laptopName, at });
    const res: any = await request({
      site: args.site,
      name: args.name || undefined,
      device_id: args.device.device_id,
      ...(check ? { check: true } : {}),
      ...(args.team ? { team_id: args.team.id as Id<"teams"> } : { personal: true }),
      // A team sign-in restricted to the picked groups and people from the moment it lands.
      ...(args.team && args.only?.length && !check ? { access: accessOfPicks(args.only) as any } : {}),
    }).catch(vaultFailure);
    if (press.current !== mine) return;
    if (res?.error) {
      setSent(null);
      return setRefused(res.error);
    }
    if (!res?.command_id) {
      setSent(null);
      return setRefused(
        check
          ? t("Could not reach {laptop} to check Chrome: try again", { laptop: laptopName })
          : t("Could not reach {laptop} to save the sign-in: try again", { laptop: laptopName }),
      );
    }
    setSent({ id: res.command_id, laptop: laptopName, at });
  };
  let result: T | null = null;
  let failed = refused;
  if (sent && !sent.answer && sent.id && liveError) failed = vaultFailure(liveError).error;
  else if (sent && !sent.answer && sent.id && data === null) failed = t("Lost touch with {laptop}: try again", { laptop: sent.laptop });
  else if (sent && data?.error) failed = captureFailure(data.error, sent.laptop);
  else if (sent && data?.result) {
    try {
      result = JSON.parse(data.result);
    } catch {
      failed = "The laptop answered in a form this page does not read: update codecast there";
    }
  }
  const waiting = !!sent && !result && !failed ? sent.laptop : null;
  // Waiting has three stages a person can tell apart: sending to the server (id null),
  // queued waiting for the laptop to pick it up (claimed_at null or query still loading), or working on it.
  const stage: CommandStage | null = !waiting || !sent
    ? null
    : !sent.id
      ? "sending"
      : data?.claimed_at == null
        ? "queued"
        : "working";
  const progress = waiting && sent && stage ? { since: sent.at, unpicked: stage !== "working", stage } : null;
  return { start, reset, waiting, progress, result, failed };
}

/**
 * Saving one site's sign-in into one place from a laptop's Chrome. A press
 * first checks that Chrome holds the site's cookies; only a count goes on, to
 * the share review for a team or straight to the save for Only me, so nobody
 * confirms a share that was never possible. `review` is the share review,
 * for the caller to show in place of its own dialog.
 */
function useSigninWays({ host, name, team, onSaving, onSaved, only: chosen, replacing }: { host: string; name: string; team: Team; onSaving?: (saving: boolean) => void; onSaved?: (s: Saved) => void; only?: OnlyPick[]; replacing?: SecretMeta }) {
  // Saving over a sign-in keeps its access (changing that is its Access section's job), so the confirm counts who has it now.
  const only: OnlyPick[] | undefined = replacing
    ? replacing.access && replacing.access.team === "none"
      ? replacing.access.grants.map((g) => ({ to: grantTo(g.to), name: g.name }))
      : undefined
    : chosen;
  const devices = useDevices();
  const laptops = useLaptops(useSampleVault() ? SAMPLE_LAPTOPS : devices.onlineLocals);
  const laptopNames = useMemo(() => listedDeviceNames(laptops), [laptops]);
  // The team it lands in, which for a request may not be the workspace that is open: its roster is then not held, and the review says it has no count.
  const roster = useInboxStore((s) => rosterOfTeam(s, team?.id));
  useSyncVaultGroups(team?.id);
  const adminsOnly = useVaultAdminsOnly(team?.id);
  const me = useInboxStore((s) => String(s.currentUser?._id ?? ""));
  const groups = useVaultGroups(team?.id);
  // Restricted with Only: the admins when picked, the picked people, the people in the picked groups, and the person saving it.
  // Naming nobody in an admins only Vault is the admins: the review says so and the save carries it, whatever the switch says when the laptop gets to it.
  // A request nobody restricted lands the same way.
  const toAdmins = !only?.length && adminsOnly && (!replacing || (replacing.status === "requested" && !replacing.access));
  const shown = toAdmins ? [ADMINS_PICK] : only;
  // The person who asked keeps use of it, whoever else it goes to.
  const asker = useKeptAsker(replacing, shown ?? null);
  const audience = asker ? [...(shown ?? []), asker] : shown;
  const idsOf = (p: OnlyPick) =>
    p.to.admins ? roster && peopleOf(roster).filter((m: any) => m.role === "admin").map((m: any) => String(m._id))
      : p.to.user ? [p.to.user]
        : groups.find((g) => g._id === p.to.group)?.people.map((x) => x._id) ?? null;
  const reached = audience?.length ? audience.map(idsOf) : [roster && peopleOf(roster).map((m: any) => String(m._id))];
  const people = reached.some((ids) => !ids) ? null : new Set([...(audience?.length ? [me] : []), ...reached.flatMap((ids) => ids ?? [])]).size;
  // The laptop the person picked, or the one they pressed on: the check, the review and the save all stay on it.
  const [picked, setPicked] = useState<Device | null>(null);
  const [reviewing, setReviewing] = useState(false);
  const check = useLaptopCommand<Checked>(true);
  const save = useLaptopCommand<Saved>(false);
  const found = check.result && check.result.cookies > 0 ? check.result : null;
  // Mid-press it holds even if that laptop misses a heartbeat; at rest an offline one gives way.
  const running = !!check.waiting || !!save.waiting || (!!found && !save.result && !save.failed);
  const device = laptops.find((d) => d.device_id === picked?.device_id) ?? (running && picked ? picked : laptops[0] ?? null);
  const laptopName = device ? formatListedName(laptopNames, device) : "";
  const blocked = !host ? "Name the site" : keepsOwnLogin(host) ? "Google keeps its own login" : !SECRET_NAME_RE.test(name) ? "Fix the name" : null;
  // Tell the enclosing request card before the write flips the row ready, so the card stays mounted until the outcome arrives.
  const savingRef = useRef(false);
  const setSaving = (next: boolean) => {
    if (savingRef.current === next) return;
    savingRef.current = next;
    onSaving?.(next);
  };
  const go = () => {
    setReviewing(false);
    if (!device) return;
    setSaving(true);
    void save.start({ site: host, name, device, laptopName, team, only: toAdmins ? [ADMINS_PICK] : replacing ? undefined : audience });
  };
  const press = () => {
    if (!device || blocked) return;
    setPicked(device);
    setSaving(false);
    save.reset();
    void check.start({ site: host, name, device, laptopName, team });
  };
  // What was checked is for this site, laptop and place only.
  const restart = () => {
    check.reset();
    setReviewing(false);
  };
  useWatchEffect(restart, [host, team?.id]);
  // "Not signed in" is about the laptop that was checked: once that one is offline and the button names another, it goes.
  // A failure stays, since it is often the only word on why the press ended (the laptop never picked it up).
  useWatchEffect(() => {
    if (check.result && !found && picked && device?.device_id !== picked.device_id) restart();
  }, [device?.device_id]);
  const pick = (d: Device) => {
    if (d.device_id !== device?.device_id) restart();
    setPicked(d);
  };
  // The parsed answer is a new object each render; its count names it.
  const foundSig = found ? `${found.host}:${found.cookies}` : null;
  useWatchEffect(() => {
    if (found) team ? setReviewing(true) : go();
  }, [foundSig]);
  const state: "idle" | "checking" | "signed-out" | "saving" | "saved" | "failed" = save.result
    ? "saved"
    : save.waiting
      ? "saving"
      : save.failed || check.failed
        ? "failed"
        : check.waiting
          ? "checking"
          : check.result && !found
            ? "signed-out"
            : "idle";
  // Release the card hold only when the save itself finishes or fails — not on
  // intermediate states (a personal request calls go() from the found effect in
  // the same commit where state is still "idle" before "saving" renders).
  useWatchEffect(() => {
    if (save.result || save.failed) setSaving(false);
  }, [save.result, save.failed]);
  useWatchEffect(() => {
    if (save.result) onSaved?.(save.result);
  }, [save.result?.short_id]);
  // Only a read-only check can be stopped locally; a queued save still runs on the laptop, so keep showing its outcome.
  const stopCheck = () => {
    if (state !== "checking") return;
    check.reset();
    setReviewing(false);
  };
  const review =
    reviewing && team && device && found ? (
      <SwitchReview
        ledger={shareSigninLedger({ host, team: team.name, people, laptop: laptopName, cookies: found.cookies, account_hint: found.account_hint, only: audience?.map((p) => p.name) })}
        onClose={() => (setReviewing(false), check.reset())}
        onConfirm={go}
      />
    ) : null;
  return { host, name, team, laptops, laptopNames, laptopName, device, pick, blocked, press, stopCheck, state, progress: save.progress ?? check.progress, checkedProfile: check.result?.profile, failed: save.failed ?? check.failed, saved: save.result, review };
}

export type SigninWaysState = ReturnType<typeof useSigninWays>;

/** Seconds since a press, so a wait reads as progress rather than a spinner. */
function Elapsed({ since }: { since: number }) {
  const now = useCoarseNow(1000);
  return <span className="shrink-0 tabular-nums opacity-70">{Math.max(0, Math.round((now - since) / 1000))}s</span>;
}

/** The laptop button; its face is the state: waiting for the laptop, reading Chrome, saving, or not signed in (Check again, and Open the site). */
export function ChromeButton({ ways: w }: { ways: SigninWaysState }) {
  const t = useT();
  if (!w.device) {
    return (
      <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-dashed border-sol-border px-3 text-[12px] text-sol-text-dim" data-vault-signin-no-laptop>
        <Laptop size={13} /> No laptop online
      </span>
    );
  }
  const laptopName = w.laptopName;
  const busy = w.state === "checking" || w.state === "saving";
  const signedOut = w.state === "signed-out";
  const label = busy
    ? w.progress?.unpicked
      ? `Waiting for ${laptopName}`
      : w.state === "checking"
        ? `Reading Chrome on ${laptopName}`
        : `Saving from ${laptopName}`
    : signedOut
      ? "Check again"
      : `From my Chrome on ${laptopName}`;
  return (
    <div className="flex min-w-0 items-center gap-2">
      {signedOut && (
        <a
          href={`https://${w.host}`}
          target="_blank"
          rel="noreferrer"
          className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-sol-border px-3 text-[12.5px] text-sol-text hover:border-sol-text-dim ${modernButton({ variant: "outline", size: "md" })}`}
          data-vault-signin-open
        >
          Open <span className="modern:font-mono">{w.host}</span> <ExternalLink size={12} className="text-sol-text-dim" />
        </a>
      )}
      <div
        className={cn(
          buttonVariants({ variant: busy || signedOut ? "outline" : "yellow", size: "sm" }),
          "min-w-0 items-stretch gap-0 overflow-hidden p-0 modern:px-0",
          busy && "border-sol-yellow/60 bg-sol-yellow/10 text-sol-text hover:bg-sol-yellow/10 hover:text-sol-text",
        )}
        data-vault-signin-button={w.state}
        data-vault-signin-stage={w.progress?.stage}
      >
        <button
          type="button"
          disabled={!!w.blocked || busy}
          onClick={w.press}
          className={cn(
            "inline-flex flex-1 min-w-0 items-center gap-1.5 px-3 text-[12.5px] font-semibold transition-colors",
            busy
              ? "cursor-wait text-sol-text"
              : "cursor-pointer hover:brightness-110 active:brightness-95 disabled:cursor-not-allowed disabled:bg-sol-border disabled:text-sol-text-dim",
          )}
          data-vault-signin-chrome
        >
          {busy ? <Loader2 size={13} className="shrink-0 animate-spin text-sol-yellow" /> : <Laptop size={13} className="shrink-0" />}
          <span className="truncate">{label}</span>
          {busy && w.progress ? <Elapsed since={w.progress.since} /> : null}
        </button>
        {w.laptops.length > 1 && !busy && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Pick a laptop"
                className={cn(
                  "inline-flex shrink-0 cursor-pointer items-center justify-center border-l px-2 hover:brightness-110 active:brightness-95",
                  signedOut ? "border-sol-border" : "border-sol-bg/25",
                )}
              >
                <ChevronDown size={13} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {w.laptops.map((d) => {
                const n = w.laptopNames.get(d.device_id);
                return (
                  <DropdownMenuItem key={d.device_id} onSelect={() => w.pick(d)}>
                    <Laptop size={13} />
                    <span>{n?.name ?? deviceDisplayName(d)}</span>
                    {n?.host ? <span className="ml-1 text-sol-text-dim">{n.host}</span> : null}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {w.state === "checking" && (
        <button
          type="button"
          onClick={w.stopCheck}
          aria-label={t("Stop checking")}
          className="inline-flex h-7 shrink-0 items-center rounded-md px-2 text-[12px] text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text"
          data-vault-signin-stop
        >
          {t("Stop")}
        </button>
      )}
    </div>
  );
}

/** Extra hint under the button only when the wait needs one the button face cannot say (slow laptop or macOS Keychain prompt). */
function ProgressNote({ laptop, progress }: { laptop: string; progress: { since: number; unpicked: boolean; stage: CommandStage } }) {
  const t = useT();
  const now = useCoarseNow(1000);
  const sec = Math.max(0, Math.floor((now - progress.since) / 1000));
  const slow = progress.unpicked && sec >= 10;
  const keychain = !progress.unpicked && sec >= 4;
  if (!slow && !keychain) return null;
  const text = slow
    ? t("Still waiting for {laptop}: make sure it's awake and codecast is running", { laptop })
    : t("If macOS asks for Keychain access on {laptop}, click Always Allow", { laptop });
  return (
    <div className={cn("flex min-w-0 items-center gap-1.5 text-[12px]", slow ? "text-sol-orange" : "text-sol-text-muted")} role="status" aria-live="polite" data-vault-signin-progress={slow ? "slow" : "keychain"}>
      <span className={cn("size-1.5 shrink-0 rounded-full", slow ? "bg-sol-orange" : "bg-sol-yellow")} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
    </div>
  );
}

/** What the press is doing or ended in, when the button alone cannot say it: slow/Keychain hint, saved (a link to it), or why not. */
function Outcome({ ways: w }: { ways: SigninWaysState }) {
  if (w.saved) {
    return (
      <div className="flex min-w-0 items-center gap-1.5 text-[12px]" data-vault-signin-state="saved">
        <Check size={13} className="shrink-0 text-sol-green" />
        <Link href={`/vault?s=${w.saved.short_id}`} className="truncate font-mono text-sol-text hover:underline">{w.saved.name}</Link>
        <span className="shrink-0 tabular-nums text-sol-text-muted">{w.saved.cookies} cookies</span>
        {w.saved.account_hint && <span className="truncate text-sol-text-muted">· {w.saved.account_hint}</span>}
      </div>
    );
  }
  if ((w.state === "checking" || w.state === "saving") && w.progress && w.device) {
    return <ProgressNote laptop={w.laptopName} progress={w.progress} />;
  }
  if (w.state === "signed-out" && w.device) {
    return (
      <div className="flex min-w-0 items-center gap-1.5 text-[12px]" data-vault-signin-state="signed-out">
        <span className="size-1.5 shrink-0 rounded-full bg-sol-red" />
        <span className="shrink-0 text-sol-red">Not signed in to <span className="modern:font-mono">{w.host}</span></span>
        <span className="truncate text-sol-text-muted">
          · Chrome{w.checkedProfile ? `, profile ${w.checkedProfile}` : ""}, on {w.laptopName}
        </span>
      </div>
    );
  }
  if (w.state === "failed") return <div className="text-[12px] text-sol-red" role="alert" data-vault-signin-state="failed">{w.failed}</div>;
  if (w.blocked && w.host) return <div className="text-meta text-sol-text-dim">{w.blocked}</div>;
  return null;
}

/** The same save from a terminal on the laptop, folded behind "In a terminal". */
function InTerminal({ ways: w }: { ways: SigninWaysState }) {
  return <CommandDisclosure label="In a terminal" text={terminalLine(w.host, w.name, w.team)} data-vault-signin-terminal />;
}

/** Add > Sign-in on the Vault page: the site, its name and who can use it, then the laptop button; the share review replaces the dialog while it is open. */
export function SaveSigninDialog({ scope, rows, onClose, onSaved }: { scope: VaultScope; rows: SecretMeta[]; onClose: () => void; onSaved?: (shortId: string) => void }) {
  const [siteText, setSiteText] = useState("");
  const [typedName, setTypedName] = useState<string | null>(null);
  const [where, setWhere] = useState<"team" | "personal">(scope.team ? "team" : "personal");
  const [only, setOnly] = useState<OnlyPick[]>([]);
  const host = (signinSite(siteText) ?? "");
  const name = typedName ?? signinName(host);
  const team: Team = where === "team" && scope.team ? { id: scope.team.id, name: scope.team.name } : null;
  const workspace = team ? scope.team!.key : scope.personal;
  // A name already holding a sign-in here is replaced; one holding anything else is not free.
  const clash = useMemo(() => rows.find((r) => r.workspace === workspace && r.name === name), [rows, workspace, name]);
  const nameState = !name ? null : !SECRET_NAME_RE.test(name) ? "Lowercase letters, digits and dashes" : clash && clash.kind !== "signin" ? "Taken by a " + clash.kind : clash ? "Replaces the saved one" : null;
  const nameBad = !!name && (!SECRET_NAME_RE.test(name) || (!!clash && clash.kind !== "signin"));
  const replacing = clash?.kind === "signin" ? clash : undefined;
  const ways = useSigninWays({ host, name: nameBad ? "" : name, team, only, replacing, onSaved: (s) => onSaved?.(s.short_id) });
  if (ways.review) return ways.review;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent hideClose className={VAULT_DIALOG} data-vault-save-signin>
        <header className="flex items-center gap-2.5 border-b border-sol-border/60 px-5 py-3.5">
          <KindGlyph kind="signin" />
          <DialogTitle className="text-[15px] font-semibold tracking-normal text-sol-text">Save a sign-in</DialogTitle>
          <DialogDescription className="sr-only">Store a site's sign-in so every agent's browser starts signed in.</DialogDescription>
        </header>
        <div className="flex min-h-0 flex-col overflow-y-auto px-5 py-3">
          <Row label="Site" align="input">
            <input value={siteText} onChange={(e) => setSiteText(e.target.value)} placeholder="vercel.com" spellCheck={false} autoFocus className={FIELD_MONO} data-vault-signin-site />
          </Row>
          <Row label="Name" align="input">
            <div className="flex items-center gap-2">
              <input value={name} onChange={(e) => setTypedName(e.target.value.toLowerCase())} placeholder="vercel-signin" spellCheck={false} className={`${FIELD_MONO} ${nameBad ? "border-sol-red/70" : ""}`} />
              {nameState && <span className={`shrink-0 text-meta ${nameBad ? "text-sol-red" : clash ? "text-sol-orange" : "text-sol-green"}`}>{nameState}</span>}
            </div>
          </Row>
          <Row label="Who can use it" align="input">
            <ScopePicker scope={scope} value={where} onChange={setWhere} />
            {where === "team" && scope.team && (replacing ? replacing.access && <div className="mt-1.5"><AccessChip row={replacing} /></div> : <OnlyPicker teamId={scope.team.id} value={only} onChange={setOnly} />)}
          </Row>
          <div className="flex min-w-0 flex-col gap-1.5 pt-2" data-vault-signin-ways>
            <Outcome ways={ways} />
            <InTerminal ways={ways} />
          </div>
        </div>
        <footer className="flex items-center justify-between gap-2 border-t border-sol-border/60 bg-sol-bg-alt/40 px-5 py-3">
          <button type="button" onClick={onClose} className={`inline-flex h-8 shrink-0 items-center gap-2 rounded-md border border-sol-border px-3 text-[12.5px] text-sol-text-muted hover:text-sol-text ${modernButton({ variant: "outline", size: "md" })}`}>
            Cancel <span className="hidden sm:inline-flex"><KeyCap size="xs">esc</KeyCap></span>
          </button>
          <ChromeButton ways={ways} />
        </footer>
      </DialogContent>
    </Dialog>
  );
}

/** A sign-in request's fill: the laptop button, aimed at the request's own name, site and workspace. */
export function SigninRequestFill({ row, onSaving, onSaved }: { row: SecretMeta; onSaving?: (saving: boolean) => void; onSaved?: (s: Saved) => void }) {
  const teamName = useInboxStore((s) => (s.teams ?? []).find((t: any) => String(t._id) === row.team_id)?.name ?? "the team");
  const [siteText, setSiteText] = useState(row.sites?.[0] ?? "");
  const site = row.sites?.[0] ?? siteText;
  // The cookies land under the request's access (its proposal), so the confirm counts who that is.
  const ways = useSigninWays({ host: (signinSite(site) ?? ""), name: row.name, team: row.team_id ? { id: row.team_id, name: teamName } : null, replacing: row, onSaving, onSaved });
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-vault-signin-request={row.name}>
      {!row.sites?.length && (
        <input value={siteText} onChange={(e) => setSiteText(e.target.value)} placeholder="Site, like vercel.com" spellCheck={false} className={FIELD_MONO} />
      )}
      <div className="flex min-w-0 items-center gap-2">
        <ChromeButton ways={ways} />
        {row.access && <AccessChip row={row} />}
      </div>
      <Outcome ways={ways} />
      <InTerminal ways={ways} />
      {ways.review}
    </div>
  );
}

// ── Every sign-in request, filled from Chrome with no press ────────────────

/**
 * The Vault's standing yes: every sign-in an agent asks for in this workspace
 * is read from the person's Chrome on one laptop and saved, by the server
 * sending that laptop the same command Save sign-in sends (signinAutofill.ts).
 * Turning it on is reviewed; off is one press.
 */
export function SigninAutofill({ team, asked }: { team: Team; asked: number }) {
  const { onlineLocals, devices } = useDevices();
  const roster = useInboxStore((s) => rosterOfTeam(s, team?.id));
  const people = roster && peopleOf(roster).length;
  const where = team ? { team_id: team.id as Id<"teams"> } : { personal: true };
  const { data: grant } = useQueryNoThrow(api.signinAutofill.mine, where);
  const set = useMutation(api.signinAutofill.set);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const laptops = useLaptops(onlineLocals);
  const laptopNames = useMemo(() => listedDeviceNames(laptops), [laptops]);
  const allDeviceNames = useMemo(() => listedDeviceNames(devices), [devices]);
  const optionToId = useMemo(() => new Map(laptops.map((d) => [formatListedName(laptopNames, d), d.device_id])), [laptops, laptopNames]);
  const laptop = laptops.find((d) => d.device_id === pickedId) ?? laptops[0] ?? null;
  const on = !!grant;
  const onDevice = devices.find((d) => d.device_id === grant?.device_id);
  const onLabel = onDevice ? formatListedName(allDeviceNames, onDevice) : "a laptop";
  const turn = async (device_id?: string) => {
    setFailed(null);
    const res: any = await set({ ...where, ...(device_id ? { device_id } : {}) }).catch(vaultFailure);
    if (res?.error) setFailed(res.error);
  };
  if (!on && !laptop) return null;
  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-[12.5px]" data-vault-signin-autofill={on ? "on" : "off"}>
      {failed && <span className="truncate text-sol-red">{failed}</span>}
      <ConsequentialSwitch
        on={on}
        ledger={signinAutofillLedger({ team: team?.name ?? null, people, laptop: laptop ? formatListedName(laptopNames, laptop) : "", laptops: laptops.map((d) => formatListedName(laptopNames, d)), asked })}
        onPick={(opt) => setPickedId(optionToId.get(opt) ?? null)}
        onTurnOn={() => laptop && void turn(laptop.device_id)}
        onTurnOff={() => void turn()}
        trigger={({ on, press }) => (
          <button
            type="button"
            onClick={press}
            title={on ? "Turn off" : undefined}
            className={`inline-flex h-8 min-w-0 items-center gap-1.5 rounded-md border px-3 ${on ? "border-sol-green/60 text-sol-text" : "border-sol-border text-sol-text-muted hover:text-sol-text"} ${modernButton({ variant: "outline", size: "md" })}`}
          >
            {on ? <span className="size-1.5 shrink-0 rounded-full bg-sol-green" /> : <Laptop size={13} className="shrink-0" />}
            <span className="truncate">{on ? `Sign-ins from Chrome on ${onLabel}` : "Sign-ins from Chrome"}</span>
          </button>
        )}
      />
    </span>
  );
}
