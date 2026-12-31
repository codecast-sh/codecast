import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { useQueryNoThrow } from "../../../hooks/useQueryNoThrow";
import { reportSignupConversion } from "../../../lib/googleAds";
import { useAuthActions } from "@convex-dev/auth/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useState, Suspense, useRef } from "react";
import { useWatchEffect } from "../../../hooks/useWatchEffect";
import { useCodecastSignOut } from "../../../hooks/useCodecastSignOut";
import { useSearchParams, useRouter } from "next/navigation";
import { AppLoader } from "../../../components/AppLoader";
import { buildDesktopDeepLink } from "../../../lib/desktop";
import { oauthProviderButton } from "@platform/auth/web";
import { useLocalAuth } from "../../../lib/localAuth";
import { markCliConnected } from "../../../lib/cliConnected";
import { Button } from "../../../components/ui/button";
import { formatRelativeTime } from "../../../lib/conversationFormat";

function CliAuthContent() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  // /login sends a visitor holding a stored token straight back here, so
  // leaving for /login while that token is still being validated ping-pongs
  // between the two pages. Wait instead: a rejected token is cleared from
  // storage, which flips this to false and the redirect below runs once.
  const localAuthed = useLocalAuth();
  const currentUser = useQuery(
    api.users.getCurrentUser,
    isAuthenticated ? {} : "skip"
  );
  const createToken = useMutation(api.apiTokens.createToken);
  const depositCliAuth = useMutation(api.cliAuth.deposit);
  const searchParams = useSearchParams();
  const router = useRouter();
  const { signIn } = useAuthActions();
  const signOut = useCodecastSignOut();
  const [status, setStatus] = useState<"waiting" | "sending" | "success" | "error">("waiting");
  const [viaRelay, setViaRelay] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const oauthStarted = useRef(false);

  const nonce = searchParams.get("nonce");
  const port = searchParams.get("port");
  // The desktop app runs this same flow with mode=desktop: no localhost
  // listener to call back — delivery is always the server relay, which the
  // app watches via cliAuth.pendingDeposit.
  const isDesktopMode = searchParams.get("mode") === "desktop";
  // Which provider button was clicked in the desktop app. When this browser
  // has no session yet, we jump straight into that provider's OAuth instead
  // of parking the user on the login page.
  const provider = oauthProviderButton(searchParams.get("provider"));
  const device = searchParams.get("device") || (isDesktopMode ? "Codecast Desktop" : "CLI Device");
  // What the server recorded when `cast auth` registered this request: its
  // device, network and start time. Null for a request that was never
  // registered (an older CLI, the desktop app). The registered device name
  // wins over the URL, which anyone can write.
  const request = useQueryNoThrow(
    api.cliAuth.requestInfo,
    isAuthenticated && nonce ? { nonce } : "skip",
  ).data;
  const deviceName = request?.device_name ?? decodeURIComponent(device);
  const requestDead = request ? request.used || Date.now() > request.expires_at : false;
  // The CLI's device id, when it sent one: the token minted below binds to it
  // and works only from that machine. Absent (an older CLI, the desktop sign
  // in, whose token is consumed by the exchange anyway), the token is unbound.
  const deviceIdParam = searchParams.get("device_id");
  // A managed device (MDM profile) enrolling into its team: the CLI sends the
  // enrollment POST /cli/enroll answered and the person its profile names.
  // Authorize then completes the enrollment and mints the same device-bound
  // token (managedDevices.completeEnrollment) instead of createToken.
  const enrollmentId = searchParams.get("enroll");
  const loginHint = searchParams.get("login_hint");
  const completeEnrollment = useMutation(api.managedDevices.completeEnrollment);
  const enrollment = useQueryNoThrow(
    api.managedDevices.enrollmentPreview,
    isAuthenticated && enrollmentId ? { enrollment_id: enrollmentId } : "skip",
  ).data;

  // The person's next stop is the terminal's setup questions, then their
  // sessions. Land this tab in the inbox, where those sessions appear as the
  // daemon syncs them, instead of leaving it on a page that says to close it.
  const loginPath = (returnPath: string) =>
    `/login?return_to=${encodeURIComponent(returnPath)}${loginHint ? `&login_hint=${encodeURIComponent(loginHint)}` : ""}`;

  const handOffToInbox = () => {
    markCliConnected();
    setTimeout(() => router.replace("/inbox"), 1500);
  };

  const deliverAuth = async () => {
    if (requestDead) return;
    setStatus("sending");

    let tokenResult: { token: string };
    try {
      tokenResult = enrollmentId
        ? await completeEnrollment({ enrollment_id: enrollmentId, name: deviceName, device_id: deviceIdParam ?? "" })
        : await createToken({ name: deviceName, ...(deviceIdParam ? { device_id: deviceIdParam } : {}) });
    } catch (err) {
      console.error("Auth token mint error:", err);
      setStatus("error");
      // An enrollment refusal (wrong account, revoked device) says what to do.
      const refusal = err instanceof ConvexError ? (err.data as { message?: string } | undefined)?.message : undefined;
      setErrorMessage(
        refusal ?? "Couldn't create an API token for this device. Please reload this page and try again."
      );
      return;
    }

    // The sign in is real as soon as the token exists: the server records
    // `cli_authed` inside createToken, and a mint whose hand off to the CLI
    // later fails is still counted there. Reporting here — before the delivery
    // branches below — keeps the ads number and the product metric describing
    // the same event, and covers the desktop path too. No-ops unless the ads
    // tag is configured.
    reportSignupConversion();

    if (!isDesktopMode) {
      // Target 127.0.0.1 explicitly (not "localhost"): on macOS "localhost"
      // resolves to ::1 first, but the CLI auth server binds IPv4 only. Safari
      // does not fall back from a refused IPv6 connection, so a "localhost"
      // fetch fails with "Load failed". 127.0.0.1 matches the bind exactly.
      let response: Response | null = null;
      try {
        response = await fetch(`http://127.0.0.1:${port}/callback`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            userId: currentUser!._id,
            apiToken: tokenResult.token,
            nonce: nonce,
          }),
        });
      } catch (err) {
        // fetch() only throws on a transport failure: nothing is listening on
        // that port — most often because the CLI runs on a DIFFERENT machine
        // (cast auth over SSH; 127.0.0.1 here is the browser's machine). Fall
        // through to the server relay below: the CLI polls for it by nonce
        // while it waits, so a remote auth still completes hands-free.
        console.error("Auth callback connection error, relaying via server:", err);
      }

      if (response) {
        if (!response.ok) {
          // The server answered but refused — most often a stale nonce from an
          // earlier `cast auth` run still holding the port.
          console.error("Auth callback rejected:", response.status);
          setStatus("error");
          setErrorMessage(
            "The CLI rejected this sign-in. It may be left over from an earlier 'cast auth' run."
          );
          return;
        }
        setStatus("success");
        handOffToInbox();
        return;
      }
    }

    try {
      await depositCliAuth({
        nonce: nonce!,
        token: tokenResult.token,
        device_name: deviceName,
      });
      setViaRelay(true);
      setStatus("success");
      if (!isDesktopMode) handOffToInbox();
    } catch (relayErr) {
      console.error("Auth relay deposit error:", relayErr);
      setStatus("error");
      setErrorMessage(
        isDesktopMode
          ? "Couldn't hand the sign-in to the desktop app. Go back to Codecast and try again."
          : `Couldn't reach the cast CLI on 127.0.0.1:${port}. It may have stopped waiting.`
      );
    }
  };

  useWatchEffect(() => {
    if (isLoading) {
      return;
    }

    if (!isAuthenticated) {
      const returnPath = `/auth/cli?${new URLSearchParams(searchParams.toString()).toString()}`;
      // Desktop provider hint: run that provider's OAuth right here and come
      // back to this page authed — the user already said which account kind
      // they want, so the login page would be a pointless stop.
      if (provider && !oauthStarted.current) {
        oauthStarted.current = true;
        signIn(provider.id, { redirectTo: returnPath }).catch(() => {
          router.push(loginPath(returnPath));
        });
        return;
      }
      if (oauthStarted.current) {
        return; // OAuth redirect in flight
      }
      if (localAuthed) {
        return;
      }
      // Most people running `cast auth` already have an account — send them to
      // sign-in (which links to sign-up), not the other way around. /login
      // preserves return_to and bounces back here once the session exists.
      router.push(loginPath(returnPath));
      return;
    }

    if (!currentUser) {
      return;
    }

    if (!nonce || (!port && !isDesktopMode)) {
      setStatus("error");
      setErrorMessage("Missing nonce or port parameters");
      return;
    }

    // Both modes wait for the explicit Authorize click below — an emailed
    // link must not be able to connect a stranger's device just by being
    // opened in a signed-in browser.
  }, [isAuthenticated, isLoading, localAuthed, currentUser, nonce, port, device, provider, router, signIn]);

  if (isLoading || !isAuthenticated) {
    return (
      <div className="min-h-screen bg-sol-bg flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-sol-bg-alt/50 rounded-lg p-8 border border-sol-border">
          <AppLoader
            className="min-h-0 bg-transparent"
            size={32}
            label={
              provider
                ? `Continuing to ${provider.label} sign-in...`
                : "Redirecting to login..."
            }
          />
        </div>
      </div>
    );
  }

  // The browser holds the session; connecting a device is an explicit grant,
  // so both modes get a real consent step showing which account is about to
  // be handed over — never an auto-fire on page load.
  if (status === "waiting") {
    const wrongAccount = !!(enrollmentId && enrollment?.email && currentUser?.email && enrollment.email.toLowerCase() !== currentUser.email.toLowerCase());
    return (
      <div className="min-h-screen bg-sol-bg flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-sol-bg-alt/50 rounded-lg p-8 border border-sol-border">
          <div className="text-center">
            <h1 className="text-2xl font-semibold text-sol-text mb-2">
              {enrollmentId ? `Enroll this device into ${enrollment?.team_name ?? "your team"}` : isDesktopMode ? "Sign in to the desktop app" : "Connect your terminal"}
            </h1>
            <p className="text-sol-text-muted mb-6">
              {wrongAccount ? (
                <>
                  {deviceName} belongs to <span className="text-sol-text">{enrollment!.email}</span>. You're signed in as{" "}
                  <span className="text-sol-text">{currentUser!.email}</span>.
                </>
              ) : (
                <>
                  {deviceName} will be {isDesktopMode ? "signed in" : "connected"} as{" "}
                  <span className="text-sol-text">{currentUser?.email ?? "your account"}</span>.
                </>
              )}
            </p>
            {request && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm text-left bg-sol-bg-alt/60 rounded-lg px-4 py-3 mb-6">
                <dt className="text-sol-text-dim">Device</dt>
                <dd className="text-sol-text truncate">{request.device_name}</dd>
                <dt className="text-sol-text-dim">Network</dt>
                <dd className="text-sol-text font-mono truncate">
                  {request.ip}
                  {request.country ? <span className="text-sol-text-muted"> · {request.country}</span> : null}
                </dd>
                <dt className="text-sol-text-dim">Started</dt>
                <dd className={requestDead ? "text-sol-red" : "text-sol-text"}>
                  {request.used ? "Already used" : requestDead ? "Expired" : formatRelativeTime(request.created_at)}
                </dd>
              </dl>
            )}
            {requestDead ? (
              <Button variant="amber" size="lg" disabled className="w-full">
                Run cast auth again
              </Button>
            ) : wrongAccount ? (
              // The profile names another person: the server would refuse this
              // account, so the one action is signing in as that person.
              <Button
                variant="amber"
                size="lg"
                onClick={() => void signOut()}
                className="w-full"
              >
                Sign in as {enrollment!.email}
              </Button>
            ) : (
              <Button
                variant="amber"
                size="lg"
                onClick={deliverAuth}
                className="w-full"
              >
                Authorize
              </Button>
            )}
            <p className="text-sol-text-dim text-sm mt-4">
              Didn&apos;t request this from {isDesktopMode ? "the Codecast app" : "cast auth"}? Close this page.
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (status === "sending") {
    return (
      <div className="min-h-screen bg-sol-bg flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-sol-bg-alt/50 rounded-lg p-8 border border-sol-border">
          <div className="text-center">
            <AppLoader className="min-h-0 bg-transparent mb-4" size={32} />
            <h1 className="text-2xl font-semibold text-sol-text mb-2">
              {isDesktopMode ? "Signing in the desktop app" : "Authenticating CLI"}
            </h1>
            <p className="text-sol-text-muted">
              Generating API token for {deviceName}...
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (status === "error") {
    return (
      <div className="min-h-screen bg-sol-bg flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-sol-bg-alt/50 rounded-lg p-8 border border-sol-border">
          <div className="text-center">
            <div className="mb-4">
              <svg
                className="mx-auto h-12 w-12 text-sol-red"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                />
              </svg>
            </div>
            <h1 className="text-2xl font-semibold text-sol-text mb-2">
              Authentication Failed
            </h1>
            <p className="text-sol-text-muted mb-5">{errorMessage}</p>
            {isDesktopMode ? (
              <p className="text-sol-text-muted text-sm">
                Switch back to the Codecast app and start the sign-in again — it
                will open a fresh page here.
              </p>
            ) : (
            <div className="text-left bg-sol-bg-alt/60 rounded-lg p-4 text-sm">
              <p className="text-sol-text-muted mb-2">To finish connecting:</p>
              <ol className="list-decimal list-inside space-y-1.5 text-sol-text-muted">
                <li>
                  Re-run <code className="font-semibold text-sol-text">cast auth</code> in your
                  terminal and complete it within 5 minutes.
                </li>
                <li>
                  Or skip the browser entirely: open{" "}
                  <a
                    href="/settings/cli"
                    className="text-sol-text-secondary underline decoration-sol-orange/70 underline-offset-2 hover:text-sol-text hover:decoration-sol-orange"
                  >
                    Settings → CLI
                  </a>
                  , generate a token, and run{" "}
                  <code className="font-semibold text-sol-text">cast login &lt;token&gt;</code>.
                </li>
              </ol>
            </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-sol-bg flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-sol-bg-alt/50 rounded-lg p-8 border border-sol-border">
        <div className="text-center">
          <div className="mb-4">
            <svg
              className="mx-auto h-12 w-12 text-sol-green"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
          </div>
          <h1 className="text-2xl font-semibold text-sol-text mb-2">
            {isDesktopMode ? "Desktop app signed in" : "CLI Authenticated"}
          </h1>
          {isDesktopMode ? (
            <>
              <p className="text-sol-text-muted mb-6">
                Codecast will finish signing in on its own in a moment — you can
                close this tab and switch back to it.
              </p>
              <Button asChild variant="amber" size="lg">
                <a href={buildDesktopDeepLink("/inbox")}>Open Codecast</a>
              </Button>
            </>
          ) : (
            <>
              <p className="text-sol-text-muted mb-2">
                {viaRelay
                  ? "Signed in — your terminal will finish connecting in a few seconds."
                  : "Your terminal is now connected to codecast."}
              </p>
              <p className="text-sol-text-dim text-sm mb-6">
                Device: {deviceName}
              </p>
              <p className="text-sol-text-muted text-sm">
                Taking you to your inbox. Finish setup in your terminal, and your sessions appear there as they sync.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function CliAuthPage() {
  return (
    <Suspense
      fallback={
        <AppLoader />
      }
    >
      <CliAuthContent />
    </Suspense>
  );
}
