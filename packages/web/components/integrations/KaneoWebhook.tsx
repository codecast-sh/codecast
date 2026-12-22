// A Kaneo or Jira project's webhook (docs/architecture/issue-sync.md S13, S14).
// The tracker can't be told where to send events, so the person adds one there with the URL
// and secret shown here. The secret is shown once: after the reveal is closed
// the row says only "set" or "not set", and Rotate is the way to see a new one.
import { useState } from "react";
import { toast } from "sonner";
import { Check, Copy } from "lucide-react";
import { formatRelative } from "../../lib/utils";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { rotateWebhookLedger } from "../consequential/webhookLedger";
import { QuietButton } from "./parts";

export type WebhookSetup = (sourceId: string, rotate: boolean) => Promise<{ url?: string; secret?: string; error?: string; code?: string }>;

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2" data-webhook-field={label}>
      <span className="w-14 shrink-0 text-meta text-sol-text-dim">{label}</span>
      <input
        readOnly
        aria-label={label}
        value={value}
        onFocus={(e) => e.currentTarget.select()}
        className="h-7 min-w-0 flex-1 rounded border border-sol-border bg-sol-bg px-2 font-mono text-xs text-sol-text"
        data-secret={secret ? "true" : undefined}
      />
      <button
        type="button"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() => {
          void navigator.clipboard?.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
        className="shrink-0 rounded p-1 text-sol-text-muted hover:text-sol-text"
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

export function KaneoWebhook({ sourceId, name, isSet, setAt, setup, vendor = "Kaneo" }: { sourceId: string; name: string; isSet: boolean; setAt?: number; setup: WebhookSetup; vendor?: string }) {
  const [busy, setBusy] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [shown, setShown] = useState<{ url: string; secret: string } | null>(null);
  // The row's flag arrives with the next sync, so a setup that just succeeded counts as set until then.
  const [didSet, setDidSet] = useState(false);
  const set = isSet || didSet;

  const run = async (rotate: boolean) => {
    setBusy(true);
    try {
      const res = await setup(sourceId, rotate);
      if (res.error || !res.url || !res.secret) {
        // A teammate set it up since this page loaded: what is left to do here is Rotate, behind its review.
        if (res.code === "already_set") setDidSet(true);
        toast.error(res.error ?? "Couldn't set up the webhook");
      } else {
        setShown({ url: res.url, secret: res.secret });
        setDidSet(true);
      }
    } catch (e: any) {
      toast.error(e?.message ?? "Couldn't set up the webhook");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2" data-kaneo-webhook>
      <div className="flex items-center justify-between gap-4">
        <span className="text-xs text-sol-text-muted">
          Webhook <span data-webhook-state>{set ? "set" : "not set"}</span>
          {set && setAt ? <span data-webhook-when> {formatRelative(setAt)}</span> : null}
        </span>
        {set ? (
          <QuietButton onClick={() => setReviewing(true)} busy={busy} title="Make a new secret">
            Rotate
          </QuietButton>
        ) : (
          <QuietButton onClick={() => void run(false)} busy={busy}>
            Set up
          </QuietButton>
        )}
      </div>
      {reviewing && (
        <SwitchReview
          ledger={rotateWebhookLedger({ source: name, vendor })}
          onClose={() => setReviewing(false)}
          onConfirm={() => {
            setReviewing(false);
            void run(true);
          }}
        />
      )}
      {shown && (
        <div className="space-y-1.5 rounded border border-sol-border bg-sol-bg px-2.5 py-2" data-webhook-reveal>
          <div className="text-xs text-sol-text">Set up the webhook in {vendor}</div>
          <CopyField label="URL" value={shown.url} />
          <CopyField label="Secret" value={shown.secret} secret />
          <div className="flex justify-end">
            <QuietButton onClick={() => setShown(null)}>Done</QuietButton>
          </div>
        </div>
      )}
    </div>
  );
}
