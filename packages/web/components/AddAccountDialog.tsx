"use client";

// Signing in to an account none of the person's machines holds yet. The
// machine saves it beside its others and keeps the login it has. Lives at
// window level like ProfileSignInDialog, because the sign-in happens in a
// browser, often in another tab or on another device.

import { useState } from "react";
import { useMutation } from "convex/react";
import { Check, Copy, ExternalLink, Plus } from "lucide-react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import { tActive } from "@codecast/shared/i18n";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useT } from "../hooks/useI18n";
import { localDeviceIdOf } from "../hooks/useLocalDeviceId";
import { useMountEffect } from "../hooks/useMountEffect";
import { useLiveSettings, useSettingsData } from "../hooks/useSyncSettings";
import type { AccountProfiles } from "../lib/accountProfiles";
import { addFlowPhase, PROVIDER_NAME, signInMachines, type AccountProvider } from "../lib/addAccount";
import { copyToClipboard } from "../lib/utils";
import { useInboxStore } from "../store/inboxStore";
import { LoginCodePaste } from "./LoginCodePaste";
import { MintTokenDialog, Spinner } from "./MintTokenDialog";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

export function AddAccountDialogHost() {
  const provider = useInboxStore((s) => s.addAccount);
  return provider ? <AddAccountDialog key={provider} provider={provider} /> : null;
}

/** Opens the dialog. The one Add account button, wherever room runs out. */
export function AddAccountButton({ provider, prominent, size = "sm" }: { provider: AccountProvider; prominent: boolean; size?: "xs" | "sm" }) {
  const t = useT();
  return (
    <Button size={size} variant={prominent ? "amber" : "outline"} className="shrink-0" onClick={() => useInboxStore.getState().setAddAccount(provider)}>
      <Plus aria-hidden />
      {t("Add account")}
    </Button>
  );
}

function AddAccountDialog({ provider }: { provider: AccountProvider }) {
  const t = useT();
  const close = () => useInboxStore.getState().setAddAccount(null);
  useLiveSettings("accountProfiles");
  const devices = (useSettingsData("accountProfiles").data as AccountProfiles | undefined)?.devices ?? [];
  const localDeviceId = useInboxStore(localDeviceIdOf);
  const machines = signInMachines(devices, localDeviceId);
  const now = useCoarseNow(5_000);
  // A sign-in already running is the one to show, whichever machine has it.
  const [picked, setPicked] = useState<string | null>(() => machines.find((d) => addFlowPhase(d.add_flow, provider, Date.now()) === "pending")?.device_id ?? null);
  const device = machines.find((d) => d.device_id === picked) ?? machines[0];
  const requestLogin = useMutation(api.accountSwitch.requestLoginFlow);
  const [busy, setBusy] = useState(false);
  const [minting, setMinting] = useState(false);
  // The flow on the machine when this dialog asked for a new one (0: none).
  // Until the server's stamp replaces it, its outcome is an earlier attempt's.
  const [replaced, setReplaced] = useState<number | null>(null);
  // An outcome shows only for a sign-in this dialog started or watched run.
  const [watched, setWatched] = useState<number | null>(null);

  const flow = device?.add_flow ?? null;
  const waiting = busy || (replaced !== null && (flow?.started_at ?? 0) === replaced);
  const seen = addFlowPhase(flow, provider, now);
  if (seen === "pending" && flow && watched !== flow.started_at) setWatched(flow.started_at);
  const ours = replaced !== null || (watched !== null && watched === flow?.started_at);
  const phase = waiting ? "pending" : seen === "pending" || ours ? seen : null;
  const machine = device?.label || t("your machine");
  const outdated = !!device && !device.adds_accounts;
  const who = flow?.email ?? flow?.profile ?? PROVIDER_NAME[provider];
  const added = provider === "claude" && phase === "confirmed" && !flow?.already
    ? device?.profiles.find((p) => !p.pool_share_id && (p.name === flow?.profile || (!!flow?.email && p.email === flow.email)))
    : undefined;
  // A Claude login stays on its machine; the others run on a token made for it.
  const offerOthers = !!added && !added.setup_token && devices.length > 1;

  const start = async (force: boolean) => {
    if (!device) return;
    setReplaced(flow?.started_at ?? 0);
    setBusy(true);
    try {
      const res = await requestLogin({
        device_id: device.device_id,
        add: provider,
        // On another device the page opens here instead, and its code goes back to the machine.
        ...(device.device_id === localDeviceId ? {} : { open_browser: false }),
        ...(force ? { force: true } : {}),
      });
      if (res && "already_pending" in res) setReplaced(null);
    } catch (err) {
      setReplaced(null);
      toast.error(err instanceof Error ? err.message : tActive("Couldn't start the sign-in"));
    } finally {
      setBusy(false);
    }
  };

  // The press that opened this asked for the sign-in. With several machines and none of them this one, it asks which.
  useMountEffect(() => {
    if (device && !outdated && seen !== "pending" && (machines.length === 1 || device.device_id === localDeviceId)) void start(false);
  });

  if (minting && added && device) return <MintTokenDialog device={device} profile={added} onClose={close} />;

  return (
    <Dialog open onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="max-h-[90dvh] max-w-md overflow-y-auto border-sol-border bg-sol-card" data-add-account={provider}>
        <DialogHeader>
          <DialogTitle className="text-sol-text">{provider === "claude" ? t("Add a Claude account") : t("Add a Codex account")}</DialogTitle>
          <DialogDescription className="sr-only">{t("Sign in to another account")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm text-sol-text">
          {machines.length > 1 && phase !== "confirmed" && (
            <label className="flex items-center gap-3">
              <span className="text-sol-text-muted">{t("Sign in on")}</span>
              <select
                className="h-8 min-w-0 flex-1 rounded border border-sol-border bg-sol-bg px-2 text-sm text-sol-text"
                value={device?.device_id}
                disabled={phase === "pending"}
                onChange={(e) => { setPicked(e.target.value); setReplaced(null); }}
              >
                {machines.map((d) => <option key={d.device_id} value={d.device_id}>{d.label}</option>)}
              </select>
            </label>
          )}

          {!device && <p className="text-sol-text-muted">{t("Turn on a computer that runs codecast to sign in there.")}</p>}
          {outdated && <p className="text-sol-text-muted">{t("Update codecast on {machine} to add an account.", { machine })}</p>}

          {phase === "pending" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Spinner label={waiting ? t("Starting the sign-in on {machine}", { machine }) : t("Waiting for you to sign in")} />
                <button type="button" disabled={busy} onClick={() => start(true)} className="text-meta text-sol-text-muted underline decoration-dotted underline-offset-2 hover:text-sol-text disabled:opacity-50">
                  {t("Start over")}
                </button>
              </div>
              {!waiting && flow?.url && device && (flow.code
                ? <DeviceCode url={flow.url} code={flow.code} />
                : provider === "claude" && <LoginCodePaste deviceId={device.device_id} flow={flow} defaultOpen={device.device_id !== localDeviceId} />)}
            </div>
          )}
          {(phase === "rejected" || phase === "stalled") && (
            <p role="alert" className="text-sol-red">
              {phase === "stalled" ? t("{machine} stopped answering.", { machine }) : t("Not added: {reason}", { reason: flow?.reason ?? "?" })}
            </p>
          )}
          {phase === "confirmed" && (flow?.already ? (
            <div className="space-y-1">
              <p>{t("{who} is already here.", { who })}</p>
              <p className="text-sol-text-muted">{t("The browser was signed in as that account. Switch accounts there, then try again.")}</p>
            </div>
          ) : (
            <p className="flex items-center gap-2"><Check className="h-4 w-4 shrink-0 text-sol-green" aria-hidden />{t("{who} added", { who })}</p>
          ))}
        </div>

        <DialogFooter className="gap-2">
          <Button size="sm" variant={phase === "confirmed" && !offerOthers && !flow?.already ? "default" : "ghost"} onClick={close}>
            {phase === "confirmed" ? t("Done") : t("Close")}
          </Button>
          {offerOthers && <Button size="sm" onClick={() => setMinting(true)}>{t("Use it on your other machines")}</Button>}
          {device && !outdated && phase !== "pending" && (phase !== "confirmed" || flow?.already) && (
            <Button size="sm" disabled={busy} onClick={() => start(phase === "stalled")}>
              {phase === null ? t("Sign in") : t("Try again")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Codex's sign-in from another device: a page, and the code it asks for. */
function DeviceCode({ url, code }: { url: string; code: string }) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md bg-sol-bg-alt/60 p-3">
      <span className="flex-1 select-all font-mono text-lg tracking-wider text-sol-text">{code}</span>
      <Button size="sm" variant="ghost" aria-label={t("Copy code")} onClick={() => void copyToClipboard(code)}><Copy aria-hidden /></Button>
      <Button size="sm" variant="outline" asChild>
        <a href={url} target="_blank" rel="noreferrer"><ExternalLink aria-hidden />{t("Open the page")}</a>
      </Button>
    </div>
  );
}
