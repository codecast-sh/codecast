"use client";

import { useRef, useState } from "react";
import { useMutation } from "convex/react";
import { X } from "lucide-react";
import { toast } from "sonner";
import { api } from "@codecast/convex/convex/_generated/api";
import { LOGIN_FLOW_STALE_MS } from "@codecast/convex/convex/ccAccountsShared";
import { useCoarseNow } from "../hooks/useCoarseNow";
import { useLiveSettings } from "../hooks/useSyncSettings";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { useInboxStore } from "../store/inboxStore";
import { LoginCodePaste } from "./LoginCodePaste";
import { Button } from "./ui/button";

// The login flow's device-row state, as listAccountProfiles reports it.
type LoginFlowState = {
  status: "pending" | "confirmed" | "rejected";
  email?: string;
  reason?: string;
  url?: string;
  started_at: number;
  finished_at?: number;
  revived?: number;
};

// The big sign-in call to action for auth-blocked sessions. Clicking asks the
// primary daemon to run `claude auth login` (requestLoginFlow), which pops the
// OAuth page in the machine's browser pre-filled with the expired account's
// email. The device row's cc_login_flow field is the whole state channel:
// pending renders the waiting spinner, confirmed announces the revive the
// server already kicked off, rejected says why and brings the button back.
export function SignInCta({
  device,
  signInAs,
  authSessionIds,
  endsNone,
  disabled,
}: {
  device: { device_id: string; label?: string; active_email?: string; login_flow?: LoginFlowState };
  /** The saved login to sign the machine in as, when not the one it names. */
  signInAs?: string;
  /** The sessions the sign-in restarts; none when all it does is give the others an account to continue on. */
  authSessionIds: string[];
  /** The account has no room for the model any of the blocked sessions run. */
  endsNone?: boolean;
  disabled: boolean;
}) {
  const requestLogin = useMutation(api.accountSwitch.requestLoginFlow);
  const [launching, setLaunching] = useState(false);
  const now = useCoarseNow(5_000);
  useLiveSettings("accountProfiles");
  const flow = device.login_flow;

  // The moment the daemon confirms, mirror the server's revive locally: stamp
  // the auth-blocked sessions as revive-in-flight so the counts drop on the
  // spot instead of on the kill/continue round trip.
  const handledConfirmRef = useRef(0);
  useWatchEffect(() => {
    if (flow?.status !== "confirmed" || !flow.finished_at) return;
    if (handledConfirmRef.current === flow.finished_at) return;
    handledConfirmRef.current = flow.finished_at;
    // Only a confirm from THIS incident revives — an old row from last week's
    // flow must not clear a fresh outage's counts.
    if (now - flow.finished_at < 3 * 60 * 1000) {
      useInboxStore.getState().markBlockedReviveRequested(authSessionIds);
    }
  }, [flow?.status, flow?.finished_at, now, authSessionIds]);

  const pending =
    (flow?.status === "pending" && now - flow.started_at < LOGIN_FLOW_STALE_MS) || launching;
  const confirmedRecent =
    flow?.status === "confirmed" && !!flow.finished_at && now - flow.finished_at < 3 * 60 * 1000;
  const rejectedRecent =
    flow?.status === "rejected" && !!flow.finished_at && now - flow.finished_at < 10 * 60 * 1000;

  // The button launches a sign-in for `signInAs`, else for the machine's
  // CURRENT login (requestLoginFlow stamps active_email at click time), so it
  // is labeled with that or the live active_email — an account switch under the banner, or a
  // cc_login_flow row left over from an earlier incident, must not pin the
  // old address. flow.email only labels the flow it belongs to: the pending
  // spinner and the confirmed panel.
  const email = signInAs ?? device.active_email ?? flow?.email;
  const who = email ?? "your Claude account";
  const flowWho = flow?.email ?? who;

  const handleClick = async (force = false) => {
    setLaunching(true);
    try {
      await requestLogin({ device_id: device.device_id, ...(signInAs ? { email: signInAs } : {}), ...(force ? { force: true } : {}) });
      // The device row's pending stamp echoes back through listAccountProfiles;
      // keep the local flag briefly so the button can't double-fire meanwhile.
      setTimeout(() => setLaunching(false), 5_000);
    } catch (err) {
      setLaunching(false);
      toast.error(err instanceof Error ? err.message : "Couldn't start the sign-in");
    }
  };

  if (pending) {
    return (
      <div className="mt-2 flex items-center gap-2.5 rounded-md border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2.5">
        <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-amber-500/30 border-t-amber-500" aria-hidden />
        <div className="min-w-0 text-meta leading-snug">
          <div className="font-semibold text-sol-text">Finish signing in as {flowWho} in your browser</div>
          <div className="text-sol-text-dim">
            The sign-in page opened on {device.label || "your machine"} — {authSessionIds.length > 0 ? "the blocked sessions restart on their own once it completes." : "the blocked sessions can continue once it completes."}
          </div>
          <button
            onClick={() => handleClick(true)}
            disabled={disabled}
            title={`Kill the running sign-in on ${device.label || "your machine"} and open a fresh browser page`}
            className="mt-1 font-medium text-amber-500 underline underline-offset-2 transition-colors hover:text-amber-400 disabled:opacity-60"
          >
            Page didn&apos;t open? Relaunch the sign-in
          </button>
          {flow?.status === "pending" && <LoginCodePaste deviceId={device.device_id} flow={flow} />}
        </div>
      </div>
    );
  }

  if (confirmedRecent) {
    const revived = flow?.revived ?? authSessionIds.length;
    return (
      <div className="mt-2 flex items-center gap-2.5 rounded-md border border-sol-green/30 bg-sol-green/[0.08] px-3 py-2.5">
        <svg className="h-3.5 w-3.5 shrink-0 text-sol-green" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
          <path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div className="min-w-0 text-meta leading-snug">
          <div className="font-semibold text-sol-text">Signed in{flow?.email ? ` as ${flow.email}` : ""}</div>
          <div className="text-sol-text-dim">
            {revived > 0
              ? `Restarting ${revived} blocked session${revived === 1 ? "" : "s"} on the fresh login.`
              : "The blocked sessions can continue on it."}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-2 rounded-md border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2.5">
      {rejectedRecent && (
        <div className="mb-1.5 flex items-center gap-1.5 text-meta font-medium text-sol-red">
          <X className="h-3 w-3 shrink-0" />
          <span className="min-w-0 truncate">
            Sign-in didn&apos;t complete{flow?.reason ? ` — ${flow.reason}` : ""}
          </span>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button
          variant="amber"
          size="sm"
          onClick={() => handleClick()}
          disabled={disabled}
          title={`Run /login on ${device.label || "your machine"} — opens the browser sign-in${email ? ` for ${email}` : ""}`}
        >
          <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5} aria-hidden>
            <circle cx="7.5" cy="15.5" r="3.5" />
            <path d="M10 13L20 3M17 6l2 2M14 9l2 2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {rejectedRecent ? `Try signing in as ${who} again` : `Sign in as ${who}`}
        </Button>
        <span className="text-meta leading-snug text-sol-text-dim">
          {endsNone
            ? "Opens your browser to re-authenticate, so the machine can run other models. The blocked sessions wait for their model's limit to reset."
            : authSessionIds.length > 0
            ? `Opens your browser to re-authenticate, then restarts the signed-out session${authSessionIds.length === 1 ? "" : "s"} automatically.`
            : "Opens your browser to re-authenticate. The blocked sessions can then continue on this account."}
        </span>
      </div>
    </div>
  );
}
