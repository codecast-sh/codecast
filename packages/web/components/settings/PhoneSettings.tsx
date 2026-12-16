// Settings › Phone (docs/proposals/personal-integrations.md sections 1 and 4):
// pair a phone with codecast's own number, so agents can text the person and
// the person can text their agents. One job, one primary action: pair.
//
// Everything paints from the myPhone singleton (useMyPhone); the press writes
// the draft through phoneSettingsSlice and the server write rides dispatch.
// The one value the store never holds is the pairing code: the server mints
// it and keeps only its hash, so it lives here, in the window that asked.
// The screen flips to paired from the feed when the person's text arrives.
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Copy } from "lucide-react";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { isParkedDispatchError } from "../../store/mutativeMiddleware";
import type { PairingStart } from "../../store/phoneSettingsSlice";
import { useMyPhone } from "../../hooks/useMyPhone";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useEventListener } from "../../hooks/useEventListener";
import { copyToClipboard } from "../../lib/utils";
import {
  AGENT_BLOCK_LABEL,
  agentRowLabel,
  agentFixable,
  formatHandle,
  liveAgentBlock,
  makeAgentPrivate,
  normalizeHandle,
  phoneScreen,
  spacedCode,
} from "../../lib/phoneSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { SettingsBadge, SettingsCallout, SettingsRow, SettingsSection } from "./ui";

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

export function PhoneSettings() {
  const phone = useMyPhone();
  const screen = phoneScreen(phone);
  const [pairing, setPairing] = useState<(PairingStart & { handle: string }) | null>(null);
  // The press lives here, above both screens: the draft shows the pairing
  // screen at once, and a refusal rolls it back to the form, which must still
  // hold the number and say why.
  const pair = usePairPress(setPairing);
  const [typed, setTyped] = useState("");

  return (
    <SettingsSection>
      {screen === "loading" ? (
        <SettingsRow label="Your phone">–</SettingsRow>
      ) : screen === "unpaired" ? (
        <PairForm line={phone!.line} pair={pair} typed={typed} setTyped={setTyped} />
      ) : screen === "pairing" ? (
        <PairingWait handle={phone!.handle!} line={pairing?.line ?? phone!.line} pairing={pairing?.handle === phone!.handle ? pairing : null} pair={pair} />
      ) : (
        <Paired opted_out={screen === "opted_out"} />
      )}
    </SettingsSection>
  );
}

function usePairPress(onStarted: (p: PairingStart & { handle: string }) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const press = (typed: string) => {
    const handle = normalizeHandle(typed);
    if (!handle || handle.includes("@")) {
      setError("Enter the number with its country code, like +1 415 555 0100");
      return;
    }
    setBusy(true);
    setError(null);
    useInboxStore
      .getState()
      .startPhonePairing(handle)
      .then((r) => onStarted({ ...r, handle }))
      .catch((e) => {
        if (!isParkedDispatchError(e)) setError(errorWords(e));
      })
      .finally(() => setBusy(false));
  };
  return { press, busy, error };
}

type PairPress = ReturnType<typeof usePairPress>;

function PairForm({ line, pair, typed, setTyped }: { line: string | null; pair: PairPress; typed: string; setTyped: (v: string) => void }) {
  const { press, busy, error } = pair;
  return (
    <>
      <form
        className="flex items-center justify-between gap-4 px-4 py-3 sm:px-5"
        onSubmit={(e) => {
          e.preventDefault();
          press(typed);
        }}
      >
        <label htmlFor="phone-pair-number" className="text-sm text-sol-text">Your number</label>
        <div className="flex items-center gap-2">
          <Input
            id="phone-pair-number"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="+1 415 555 0100"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="h-8 w-48 font-mono text-[13px]"
            aria-invalid={!!error}
          />
          <Button type="submit" size="sm" variant="cyan" disabled={busy || !typed.trim() || !line}>
            {busy ? "Getting code" : "Get code"}
          </Button>
        </div>
      </form>
      {!line ? (
        <SettingsCallout className="mx-4 mb-3 sm:mx-5">Codecast's number isn't live yet</SettingsCallout>
      ) : error ? (
        <SettingsCallout tone="danger" className="mx-4 mb-3 sm:mx-5">{error}</SettingsCallout>
      ) : null}
    </>
  );
}

function PairingWait({
  handle,
  line,
  pairing,
  pair,
}: {
  handle: string;
  line: string | null;
  pairing: PairingStart | null;
  pair: PairPress;
}) {
  const now = useCoarseNow(15_000);
  const { press, busy, error } = pair;
  const live = pairing && pairing.expires_at > now ? pairing : null;
  const unpair = () => settle(useInboxStore.getState().unpairPhone());
  return (
    <>
      <SettingsRow label="Your number">
        <span className="font-mono text-[13px] text-sol-text-muted">{formatHandle(handle)}</span>
        <Button type="button" size="xs" variant="ghost" onClick={unpair}>Change</Button>
      </SettingsRow>
      {live ? (
        <div className="flex flex-col items-center gap-3 px-4 py-6 sm:px-5" data-testid="phone-pair-code">
          <div className="text-xs uppercase tracking-[0.14em] text-sol-text-dim">Text this code</div>
          <div className="select-all font-mono text-4xl font-semibold tabular-nums tracking-[0.18em] text-sol-text">{spacedCode(live.code)}</div>
          <div className="text-xs uppercase tracking-[0.14em] text-sol-text-dim">to</div>
          {line ? (
            <button
              type="button"
              className="group flex items-center gap-2 rounded-md px-2 py-1 font-mono text-lg text-sol-cyan hover:bg-sol-bg-highlight/40"
              onClick={() => void copyToClipboard(line).then(() => toast.success("Number copied"))}
              aria-label={`Copy ${formatHandle(line)}`}
            >
              {formatHandle(line)}
              <Copy className="h-3.5 w-3.5 opacity-50 group-hover:opacity-100" />
            </button>
          ) : null}
          <SettingsBadge tone="yellow" data-testid="phone-pair-waiting">Waiting for your text</SettingsBadge>
        </div>
      ) : (
        <SettingsRow label={pairing ? "Code expired" : "Code"}>
          <Button type="button" size="sm" variant="cyan" disabled={busy} onClick={() => press(handle)}>
            {busy ? "Getting code" : "New code"}
          </Button>
        </SettingsRow>
      )}
      {error ? <SettingsCallout tone="danger" className="mx-4 mb-3 sm:mx-5">{error}</SettingsCallout> : null}
    </>
  );
}

function Paired({ opted_out }: { opted_out: boolean }) {
  const s = useTrackedStore([
    (st) => st.myPhone,
    (st) => (st.myPhone?.agent_id ? st.conversations[st.myPhone.agent_id] : undefined),
    (st) => (st.myPhone?.agent_id ? st.sessions[st.myPhone.agent_id] : undefined),
  ]);
  const phone = s.myPhone!;
  const conv = phone.agent_id ? (s.conversations[phone.agent_id] ?? s.sessions[phone.agent_id]) : null;
  const block = liveAgentBlock(phone, conv as any);
  const setKind = (key: (typeof KINDS)[number]["key"], on: boolean) => settle(useInboxStore.getState().setPhoneTextKinds({ [key]: on }));
  const fix = () => makeAgentPrivate(useInboxStore.getState() as any, phone.agent_id!, block);
  const open = () => {
    const st = useInboxStore.getState();
    st.closeSettingsModal();
    st.openAnchorPanel(phone.agent_id ? { kind: "session", id: phone.agent_id } : undefined);
  };

  return (
    <>
      <SettingsRow label="Your phone">
        <span className="font-mono text-[13px] text-sol-text" data-testid="phone-paired-handle">{formatHandle(phone.handle)}</span>
        {opted_out ? <SettingsBadge tone="red">Texts off</SettingsBadge> : <SettingsBadge tone="green">Paired</SettingsBadge>}
        <UnpairButton />
      </SettingsRow>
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
    </>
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
