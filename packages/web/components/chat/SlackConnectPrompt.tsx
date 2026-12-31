import { ArrowUpRight, Check, Loader2, X } from "lucide-react";
import { SlackLogo } from "../SlackLogo";
import { useT } from "../../hooks/useI18n";
import type { SlackDelivery } from "../../lib/slackDelivery";
import "./chat.css";

export function SlackConnectPrompt({ auth, connected, busy, started, error, onConnect }: {
  auth: SlackDelivery["auth"];
  /** A connect just finished, but this room does not see it (yet). */
  connected: boolean;
  busy: boolean;
  started: boolean;
  error: string | null;
  onConnect: () => void;
}) {
  const t = useT();
  if (auth === "ready") return null;
  if (auth === "checking") return (
    <div className="ch-slack-connect ch-slack-connect-checking" role="status">
      <SlackLogo className="w-3.5 h-3.5" muted />
      <span>{t("Checking your Slack connection…")}</span>
    </div>
  );
  const reconnect = auth === "reconnect";
  const title = connected ? t("Slack connected") : reconnect ? t("Allow replies in Slack") : t("Reply in Slack, too");
  const body = connected
    ? reconnect
      ? t("Slack hasn’t allowed sending as you yet. If this doesn’t change in a moment, allow replies again.")
      : t("This conversation can’t use it yet. If this doesn’t change in a moment, connect the Slack workspace this conversation is in.")
    : started
      ? t("Finish connecting in Slack. Your draft stays here.")
      : reconnect
        ? t("Slack needs permission to send as you. For now, your messages stay in Codecast.")
        : t("Your messages stay in Codecast until you connect your Slack account.");
  return (
    <div className="ch-slack-connect">
      <SlackLogo className="ch-slack-connect-icon" />
      <div className="ch-slack-connect-copy" aria-live="polite">
        <span className="ch-slack-connect-title">{title}</span>
        <p>{body}</p>
        {error && <p className="ch-slack-connect-error" role="alert">{error}</p>}
      </div>
      <button type="button" className="ch-slack-connect-button" onClick={onConnect} disabled={busy}>
        {busy ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
        {busy ? t("Opening Slack…") : started && !connected ? t("Open Slack again") : reconnect ? t("Allow replies") : t("Connect Slack")}
        {!busy && <ArrowUpRight className="w-3 h-3" aria-hidden="true" />}
      </button>
    </div>
  );
}

/** The connect worked: says so where the person left off, and what it changed.
 *  Stays until they dismiss it or send a message. */
export function SlackConnectedNotice({ room, onSetUpMirror, onDismiss }: {
  /** What Slack is to this room: a DM sent as them, a DM whose
   *  messages stay here (no link, not loaded yet, or paused), a mirrored channel, or a channel whose
   *  mirror is still to be set up. */
  room: "dm" | "local-dm" | "mirrored" | "unmirrored";
  onSetUpMirror: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  return (
    <div className="ch-slack-connect ch-slack-connected">
      <SlackLogo className="ch-slack-connect-icon" />
      <div className="ch-slack-connect-copy" role="status">
        <span className="ch-slack-connect-title">
          <Check className="ch-slack-connected-check" aria-hidden="true" />
          {t("Slack connected")}
        </span>
        <p>{room === "dm"
          ? t("Messages you send here now go to Slack too, as you.")
          : room === "mirrored"
            ? t("The new Slack permissions are in place for this channel.")
            : room === "unmirrored"
              ? t("Next, choose the Slack channel to mirror with this one.")
              : t("Codecast can now use your Slack account.")}</p>
      </div>
      {room === "unmirrored" && (
        <button type="button" className="ch-slack-connect-button" onClick={onSetUpMirror}>{t("Set up mirror")}</button>
      )}
      <button type="button" className="ch-slack-connected-close" onClick={onDismiss} aria-label={t("Dismiss")}>
        <X className="w-3.5 h-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
