import { useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Copy, MessageSquare } from "lucide-react";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import { renderSVG } from "uqr";
import { usePhonePairing, type PhoneSource } from "../../hooks/usePhonePairing";
import { useT } from "../../hooks/useI18n";
import { visitorPlatform } from "../../lib/visitorPlatform";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog";
import { useEventListener } from "../../hooks/useEventListener";
import { copyToClipboard } from "../../lib/utils";
import {
  AGENT_BLOCK_LABEL,
  agentRowLabel,
  agentFixable,
  agentLeavesTeam,
  formatHandle,
  liveAgentBlock,
  makeAgentPrivate,
  pairingText,
  smsLink,
  stoppedPairingText,
} from "../../lib/phoneSettings";
import { HideFromTeamReview } from "../HideFromTeamReview";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsBadge, SettingsCallout, SettingsLinkRow, SettingsRow, SettingsSection } from "./ui";
import { useRouter } from "next/navigation";
import { snippetBySlug } from "@codecast/shared/contracts";
import { useDevices } from "../DeviceBadge";
import { agentFeatureHref } from "../../lib/agentFeatureHref";
import { snippetEnabledOn } from "../../lib/newSnippets";

const TEXTING = snippetBySlug("texting")!;

const KINDS = [
  { key: "text_decisions", label: "Decisions" },
  { key: "text_blocked", label: "Blocked sessions" },
  { key: "text_deploy_failed", label: "Failed deploys" },
  { key: "text_from_team", label: "Teammates' agents" },
] as const;

function errorWords(e: unknown): string {
  const raw = String((e as Error)?.message ?? e);
  // Convex wraps a thrown Error as "[Request ID: …] Server Error\nUncaught Error: <words>\n    at …".
  const m = /Uncaught Error: ([^\n]+)/.exec(raw);
  return (m ? m[1] : raw).trim();
}

/** A write the person pressed: the draft already shows it, so only a real
 *  refusal (the store rolled it back) needs saying. */
function settle(write: Promise<unknown>) {
  write.catch((e) => {
    if (!isParkedDispatchError(e)) toast.error(`Couldn't save: ${errorWords(e)}`);
  });
}

export function PhoneDialog({ source, open, onOpenChange }: {
  source: Exclude<PhoneSource, "settings">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] max-w-lg overflow-y-auto" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{t("Text messages")}</DialogTitle></DialogHeader>
        {open && <PhoneSettings source={source} onClose={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

export function PhoneSettings({ source = "settings", onClose }: { source?: PhoneSource; onClose?: () => void }) {
  const { phone, pairing, stopped, error, retry, replacing, replace, cancelReplace } = usePhonePairing(source);
  const t = useT();
  return (
    <SettingsSection>
      {replacing && <SettingsRow label={t("Replace phone")}><Button size="sm" variant="outline" onClick={cancelReplace}>{t("Cancel")}</Button></SettingsRow>}
      {phone?.verified && !replacing ? (
        <Paired replace={replace} opted_out={phone.opted_out} onClose={onClose} />
      ) : phone && !phone.line ? (
        <SettingsCallout className="m-4">{t("Codecast's number isn't live yet")}</SettingsCallout>
      ) : error ? (
        <SettingsRow label={error}><Button size="sm" onClick={retry}>{t("Try again")}</Button></SettingsRow>
      ) : pairing ? (
        <PairingWait line={pairing.line} token={pairing.token} stopped={stopped} />
      ) : (
        <SettingsRow label={t("Preparing your message…")} />
      )}
    </SettingsSection>
  );
}

function PairingWait({ line, token, stopped }: { line: string; token: string; stopped: boolean }) {
  const t = useT();
  const platform = visitorPlatform() === "ios" ? "ios" : /Android/i.test(navigator.userAgent) ? "android" : "qr";
  const body = pairingText(token);
  const link = smsLink(line, body, platform);
  const qr = useMemo(() => platform === "qr" ? renderSVG(link, { border: 4, ecc: "M" }) : null, [platform, link]);
  return (
    <div data-private className="ph-no-capture rr-block">
      <div className="flex flex-col items-center gap-3 px-4 py-5 text-center">
        {qr ? (
          <>
            <p className="text-sm font-medium text-sol-text">{t("Scan with your phone and send the text")}</p>
            <img className="size-48 rounded-lg" src={`data:image/svg+xml,${encodeURIComponent(qr)}`} alt={t("Scan to pair your phone")} />
          </>
        ) : (
          <Button asChild variant="cyan"><a href={link}><MessageSquare className="size-4" />{t("Open Messages")}</a></Button>
        )}
        {stopped ? (
          <SettingsCallout tone="warning"><span role="status">{stoppedPairingText(line)}</span></SettingsCallout>
        ) : (
          <span role="status" className="text-xs text-sol-text-muted">{t("Waiting for your text…")}</span>
        )}
      </div>
      <CopyRow label={t("Copy number")} value={line} display={formatHandle(line)} />
      <CopyRow label={t("Copy message")} value={body} display={<>{body.slice(0, -token.length)}<span className="whitespace-nowrap font-mono text-[13px]">{token}</span></>} />
    </div>
  );
}

function CopyRow({ label, value, display }: { label: string; value: string; display?: React.ReactNode }) {
  const t = useT();
  const copy = () => copyToClipboard(value).then(() => toast.success(t("Copied")), () => toast.error(t("Couldn’t copy")));
  return (
    <div className="flex items-center justify-between gap-3 border-t border-sol-border px-4 py-2 sm:px-5">
      <span className="select-all text-sm text-sol-text">{display ?? value}</span>
      <Button variant="ghost" size="sm" aria-label={label} title={label} onClick={copy}><Copy className="size-4" /></Button>
    </div>
  );
}

function Paired({ opted_out, onClose, replace }: { replace: () => void; opted_out: boolean; onClose?: () => void }) {
  const t = useT();
  const s = useTrackedStore([
    (st) => st.myPhone,
    (st) => (st.myPhone?.agent_id ? st.conversations[st.myPhone.agent_id] : undefined),
    (st) => (st.myPhone?.agent_id ? st.sessions[st.myPhone.agent_id] : undefined),
  ]);
  const phone = s.myPhone!;
  const conv = phone.agent_id ? (s.conversations[phone.agent_id] ?? s.sessions[phone.agent_id]) : null;
  const block = liveAgentBlock(phone, conv as any);
  const setKind = (key: (typeof KINDS)[number]["key"], on: boolean) => settle(useInboxStore.getState().setPhoneTextKinds({ [key]: on }));
  const [hiding, setHiding] = useState(false);
  const makePrivate = () => makeAgentPrivate(useInboxStore.getState() as any, phone.agent_id!, block);
  const fix = () => (agentLeavesTeam(useInboxStore.getState() as any, phone.agent_id!, block) ? setHiding(true) : makePrivate());
  const open = () => {
    const st = useInboxStore.getState();
    onClose?.();
    st.closeSettingsModal();
    st.openAnchorPanel(phone.agent_id ? { kind: "session", id: phone.agent_id } : undefined);
  };

  return (
    <>
      <SettingsRow label="Your phone" className="flex-wrap">
        <span data-private className="ph-no-capture font-mono text-[13px] text-sol-text" data-testid="phone-paired-handle">{formatHandle(phone.handle)}</span>
        {opted_out ? <SettingsBadge tone="red">Texts off</SettingsBadge> : <SettingsBadge tone="green">Paired</SettingsBadge>}
        <UnpairButton />
      </SettingsRow>
      {phone.line && <SettingsRow label={t("New number?")}>
        <Button size="sm" variant="outline" onClick={replace}>{t("Replace phone")}</Button>
      </SettingsRow>}
      {opted_out ? (
        <SettingsCallout tone="warning" className="mx-4 my-3 sm:mx-5">
          <span data-testid="phone-opted-out">You texted STOP.</span> Text START to <span className="font-mono">{formatHandle(phone.line)}</span> to turn them back on.
        </SettingsCallout>
      ) : (
        <>
          <SettingsRow label="Codecast's number">
            <span className="font-mono text-[13px] text-sol-text-muted">{formatHandle(phone.line)}</span>
          </SettingsRow>
          {KINDS.map((k) => (
            <SettingsRow key={k.key} label={k.label}>
              <Switch checked={phone[k.key]} onCheckedChange={(on) => setKind(k.key, on)} aria-label={`Text me ${k.label.toLowerCase()}`} />
            </SettingsRow>
          ))}
          <AgentTextingRow onClose={onClose} />
        </>
      )}
      <SettingsRow label={agentRowLabel(block)} description={block ? AGENT_BLOCK_LABEL[block] : undefined}>
        {!block ? (
          <SettingsBadge tone="green" data-testid="phone-agent-ok">Private</SettingsBadge>
        ) : agentFixable(block) && phone.agent_id ? (
          <Button type="button" size="sm" variant="cyan" onClick={fix} data-testid="phone-agent-fix">Make private</Button>
        ) : (
          <Button type="button" size="sm" variant="outline" onClick={open} data-testid="phone-agent-open">
            {block === "no_anchor" ? "Set up" : "Open"}
          </Button>
        )}
      </SettingsRow>
      {hiding && phone.agent_id ? <HideFromTeamReview conversationId={phone.agent_id} act={makePrivate} onClose={() => setHiding(false)} /> : null}
    </>
  );
}

/** The person's own agents text through an agent feature, switched per machine, so this row counts the machines and opens its card. */
function AgentTextingRow({ onClose }: { onClose?: () => void }) {
  const t = useT();
  const router = useRouter();
  const { devices } = useDevices();
  const reporting = devices.filter((d) => d.settings);
  const on = reporting.filter((d) => snippetEnabledOn(d.settings, TEXTING)).length;
  if (reporting.length === 0) return null;
  return (
    <SettingsLinkRow
      label={t("Your agents")}
      value={t("On for {on} of {total, plural, one {# machine} other {# machines}}", { on, total: reporting.length })}
      onClick={() => {
        onClose?.();
        useInboxStore.getState().closeSettingsModal();
        router.push(agentFeatureHref("texting"));
      }}
    />
  );
}

/** Unpair stops every text both ways, so the first press arms it and the
 *  second unpairs. A press anywhere else, or Esc, disarms. */
function UnpairButton() {
  const [armed, setArmed] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  useEventListener(
    "pointerdown",
    (e) => {
      if (!button.current?.contains(e.target as Node)) setArmed(false);
    },
    armed ? document : null,
  );
  const press = () => {
    if (!armed) return setArmed(true);
    setArmed(false);
    settle(useInboxStore.getState().unpairPhone());
  };
  return (
    <button
      ref={button}
      type="button"
      onClick={press}
      onKeyDown={(e) => e.key === "Escape" && setArmed(false)}
      data-testid="phone-unpair"
      className={`rounded-md px-2 py-1 text-[12px] font-medium transition-colors ${armed ? "bg-sol-red text-white" : "text-sol-red hover:bg-sol-red/10"}`}
    >
      {armed ? "Unpair and stop texts" : "Unpair"}
    </button>
  );
}
