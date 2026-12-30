"use client";

// Guided sign-in for Codex Cloud. Codex Cloud runs on the person's ChatGPT
// plan and has no API keys: codecast reads the tasks with the machine's own
// `codex login`. So the dialog asks that machine where its sign-in stands
// (its daemon checks with Codex and answers with the account and plan, never
// the token), and when there is none has the daemon run `codex login` there,
// which opens Codex's sign-in page in that machine's browser, then checks
// until it lands. Codecast never refreshes the login: a refresh would sign out
// the Codex the person runs themselves. A login whose access token ran out is
// still there, and Codex renews it when it is used, so that asks for no
// sign-in. A new sign-in ends the login in use on every machine that has it:
// over a login or an API key it goes through a review first.

import { useState } from "react";
import { RefreshCw } from "lucide-react";
import { CLOUD_AGENT_PROVIDERS } from "@codecast/shared/contracts";
import { useT } from "../../hooks/useI18n";
import { useCloudAgentLogin } from "../../lib/useProviderKeyCommand";
import { Spinner, Step } from "../MintTokenDialog";
import { Button } from "../ui/button";
import { CopyCommand } from "../conversation/blocks/shared";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { codexSignInLedger, codexSignInPlaceOf, type CodexSignInPlace } from "../consequential/codexSignInLedger";
import { CloudConnectDialog } from "./CloudConnectDialog";
import { usePinnedCloudAgentMachine } from "./machine";
import { useCloudAgentConnected } from "./credentials";
import { CloudAgentConnectedSync, CloudAgentRepoAccessLink } from "./parts";

const CODEX = CLOUD_AGENT_PROVIDERS.codex;

export function ConnectCodexDialog({ onClose, deviceId }: { onClose: () => void; deviceId?: string | null }) {
  const t = useT();
  const { device, machine } = usePinnedCloudAgentMachine(deviceId, useCloudAgentConnected(CODEX));
  const { view, replaces, waiting, timedOut, signIn, recheck, prompt } = useCloudAgentLogin(CODEX.id, device);
  const signedIn = view.state === "signed_in";
  const needsSignIn = view.state === "signed_out";
  // The login is there and only its access token ran out: Codex renews it itself.
  const renews = view.state === "expired" && !waiting;
  // Where the reviewed sign-in is finished; set while the review is open.
  const [review, setReview] = useState<CodexSignInPlace | null>(null);
  const account = "account" in view ? view.account : undefined;
  // A machine with no browser (a cloud host) signs in with a code, from a terminal there.
  const headless = !!device?.is_remote;
  const oldDaemon = view.state === "failed" && /Unknown command/i.test(view.error);

  // One press on a machine with no login; over an API key the review opens first.
  const startSignIn = (place: CodexSignInPlace) => {
    if (replaces === null) void signIn({ deviceCode: place === "code" });
    else setReview(place);
  };

  const step1 = signedIn || waiting ? "done" : needsSignIn ? "active" : "todo";
  const step2 = signedIn ? "done" : waiting ? "active" : "todo";

  return (
    <CloudConnectDialog
      title="Connect Codex"
      description={<>Codex Cloud tasks run on OpenAI's machines, on your ChatGPT plan. Codecast reads and drives them from {machine} with the Codex sign-in there.</>}
      device={device}
      machine={machine}
      needsPubkey={false}
      outdated={oldDaemon}
      done={signedIn}
      onClose={onClose}
    >
      {view.state === "checking" && <Spinner label={`checking the Codex sign-in on ${machine}`} />}

      {signedIn && (
        <p className="rounded-md border border-sol-green/30 bg-sol-green/10 p-2.5 text-sol-green">
          {machine} is signed in to Codex{view.account ? ` as ${view.account}` : ""}{view.plan ? ` (${view.plan} plan)` : ""}.
        </p>
      )}
      {signedIn && <CloudAgentConnectedSync spec={CODEX} onNavigate={onClose} />}

      {renews && (
        <div className="space-y-2 rounded-md border border-sol-border bg-sol-bg-alt/60 p-3" data-codex-renews>
          <p>
            {account
              ? t("{machine} still has its Codex login ({account}). Codex renews it the next time it is used there.", { machine, account })
              : t("{machine} still has its Codex login. Codex renews it the next time it is used there.", { machine })}
          </p>
          <Button type="button" size="sm" onClick={() => void recheck()} className="h-7 px-2.5 text-meta" data-codex-recheck>{t("Check again")}</Button>
          {timedOut && <p className="text-meta text-amber-500">{t("The sign-in didn't finish.")}</p>}
          <button type="button" aria-haspopup="dialog" onClick={() => setReview(headless ? "code" : "there")} className="block text-left text-meta text-sol-text-dim underline underline-offset-2 hover:text-sol-text" data-codex-sign-in-again>
            {t("Codex there says it is signed out? Sign in again")}
          </button>
        </div>
      )}

      {(needsSignIn || waiting) && !signedIn && headless && (
        <div className="space-y-2 rounded-md border border-sol-border bg-sol-bg-alt/60 p-3">
          <p>
            {!needsSignIn ? <>Signing in to Codex on {machine}.</> : <>{machine} has no Codex sign-in.{view.detail ? ` ${view.detail}` : ""}</>}{" "}
            It has no browser, so it signs in with a code you enter here.
          </p>
          {prompt ? <DeviceCodeSteps prompt={prompt} /> : (
            <Button type="button" size="sm" onClick={() => startSignIn("code")} disabled={waiting} className="h-7 px-2.5 text-meta" data-codex-sign-in>
              {waiting ? "Getting a code…" : "Sign in with a code"}
            </Button>
          )}
          {waiting && <Spinner label="waiting for the sign-in" />}
          {timedOut && <p className="text-meta text-amber-500">The sign-in didn't finish. Try again.</p>}
          {replaces === null && <TerminalSignIn />}
        </div>
      )}
      {(needsSignIn || waiting) && !signedIn && !headless && (
        <ol className="space-y-3 rounded-md border border-sol-border bg-sol-bg-alt/60 p-3">
          <Step n={1} state={step1}>
            {!needsSignIn
              ? <>Signing in to Codex on {machine}.</>
              : <>{machine} has no Codex sign-in.{view.detail ? ` ${view.detail}` : ""}</>}
            <span className="mt-1.5 block">
              <Button type="button" size="sm" onClick={() => startSignIn("there")} disabled={waiting} className="h-7 px-2.5 text-meta" data-codex-sign-in>
                {waiting ? "Signing in…" : "Sign in to Codex"}
              </Button>
            </span>
          </Step>
          <Step n={2} state={step2}>
            Codex opens its sign-in page in the browser on {machine}. Sign in with the ChatGPT account your Codex Cloud tasks run on.
            {waiting && <Spinner label="waiting for the sign-in" />}
            {prompt ? <DeviceCodeSteps prompt={prompt} /> : !waiting && (
              <button type="button" onClick={() => startSignIn("code")} className="mt-1 block text-meta text-sol-text-dim underline underline-offset-2 hover:text-sol-text">
                Not at {machine}? Sign in here with a code
              </button>
            )}
            {timedOut && <span className="mt-1 block text-meta text-amber-500">The sign-in didn't finish. Try again.</span>}
          </Step>
        </ol>
      )}

      {view.state === "disabled" && (
        <p className="rounded-md border border-sol-red/30 bg-sol-red/10 p-2.5 text-sol-red">{view.detail ?? "Codex Cloud is not enabled for this ChatGPT workspace."}</p>
      )}
      {view.state === "unreachable" && (
        <p className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-500">
          Couldn't reach Codex from {machine}{view.detail ? `: ${view.detail}` : ""}.
        </p>
      )}
      {view.state === "failed" && (
        <p className="rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-amber-500">{view.error}</p>
      )}

      {view.state !== "checking" && !waiting && !renews && (
        <button type="button" onClick={() => void recheck()} className="inline-flex items-center gap-1 text-meta text-sol-text-dim hover:text-sol-text">
          <RefreshCw className="h-3 w-3" aria-hidden /> Check again
        </button>
      )}
      {review && (replaces === "login" || replaces === "api_key") && (
        <SwitchReview
          ledger={codexSignInLedger({ machine, account, replaces, ...(headless ? {} : { place: review }) })}
          onPick={(option) => setReview(codexSignInPlaceOf(option))}
          onClose={() => setReview(null)}
          onConfirm={() => { setReview(null); void signIn({ deviceCode: review === "code", over: replaces }); }}
        >
          {headless && <div className="border-b border-sol-border/60 px-5 py-2.5"><TerminalSignIn /></div>}
        </SwitchReview>
      )}
      <p className="text-meta text-sol-text-dim">
        Tasks run in the repository's Codex environment. Set one up under <CloudAgentRepoAccessLink spec={CODEX} className="hover:text-sol-text" />.
      </p>
    </CloudConnectDialog>
  );
}

/** The sign-in as a command, for a machine with no browser. Over a login it is shown in the review alone, beside what it ends. */
function TerminalSignIn() {
  return <p className="text-meta text-sol-text-dim" data-codex-terminal>Or in a terminal there: <CopyCommand command={CODEX.login.headlessArgv.join(" ")} /></p>;
}

/** The page and one-time code a device-code sign-in finishes with, on any device. */
function DeviceCodeSteps({ prompt }: { prompt: { url: string; code: string } }) {
  return (
    <span className="mt-1.5 block space-y-1">
      <a href={prompt.url} target="_blank" rel="noreferrer" className="block underline underline-offset-2">Open <span className="modern:font-mono">{prompt.url.replace(/^https:\/\//, "")}</span></a>
      <span className="block">and enter <span className="select-all rounded bg-sol-bg px-1.5 py-0.5 font-mono text-[12px] font-bold tracking-wider text-sol-text">{prompt.code}</span></span>
    </span>
  );
}
