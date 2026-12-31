import { Suspense } from "react";
import Link from "next/link";
import { useConvexAuth } from "convex/react";
import { useRouter, useSearchParams } from "next/navigation";
import { Logo } from "../../components/Logo";
import { AppLoader } from "../../components/AppLoader";
import { AuthProviderButtons } from "../../components/AuthProviderButtons";
import { EmailVerificationForm } from "../../components/EmailVerificationForm";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useLocalAuth } from "../../lib/localAuth";
import { useEmailAuth } from "../../hooks/useEmailAuth";
import { Button } from "../../components/ui/button";
import { safeReturnTo } from "./returnTo";

function LoginForm() {
  const { isAuthenticated, isLoading } = useConvexAuth();
  // Local-first: an already-signed-in visitor (token in storage) bounces to
  // the app immediately — no waiting on the server handshake, which offline
  // would pin this page on the loader forever.
  const localAuthed = useLocalAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const reason = searchParams.get("reason");
  const returnTo = searchParams.get("return_to");
  const redirectTo = safeReturnTo(returnTo, "/inbox");
  // The address a sign-in is meant for (a managed device's profile names its
  // person): prefilled, and named in the subtitle.
  const loginHint = searchParams.get("login_hint")?.trim() || "";
  const { email, setEmail, password, setPassword, error, loading, submit: handleSubmit, pendingVerification, verified, startOver } = useEmailAuth("signIn", redirectTo, loginHint);

  useWatchEffect(() => {
    if (localAuthed || (!isLoading && isAuthenticated)) {
      router.replace(redirectTo);
    }
  }, [localAuthed, isAuthenticated, isLoading, router, redirectTo]);

  if (localAuthed || isLoading || isAuthenticated) {
    return (
<AppLoader />
    );
  }

  if (pendingVerification) {
    return (
      <EmailVerificationForm email={email} returnTo={redirectTo} onVerified={verified} onBack={startOver} />
    );
  }

  return (
    <main className="min-h-screen bg-gradient-to-br from-sol-bg via-sol-bg-alt to-sol-bg flex items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8 flex flex-col items-center">
          <Logo size="xl" className="text-sol-text" />
          <p className="text-sol-text-muted mt-3 text-sm">
            {loginHint
              ? <>Sign in as <span className="text-sol-text">{loginHint}</span></>
              : reason === "slack"
              ? "Sign in with the Codecast account that started this Slack connection."
              : reason === "connector"
                ? "Sign in with the Codecast account that started this connection."
              : reason === "whisk"
                ? "Sign in with the Codecast account that started connecting your mail and calendar."
                : reason === "session_expired"
                  ? "Your session expired. Please sign in again."
                  : reason === "connected"
                  ? "Account connected. Sign in the same way once more to open it."
                  : reason === "account_gone"
                  ? "You were signed out because that account no longer exists."
                  : reason === "oauth"
                    ? "GitHub sign-in didn't complete. Please try again."
                    : "Sign in to access your conversations"}
          </p>
        </div>

        <div className="bg-sol-bg-alt backdrop-blur-sm border border-sol-border rounded-xl p-8 shadow-xl">
          <AuthProviderButtons verb="in" redirectTo={redirectTo} />

          <div className="relative my-6">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-sol-border"></div>
            </div>
            <div className="relative flex justify-center text-sm">
              <span className="px-2 bg-sol-bg-alt text-sol-text-muted">or sign in with email</span>
            </div>
          </div>

          <form onSubmit={handleSubmit}>
            <div className="space-y-5">
            <div>
              <label
                htmlFor="email"
                className="block text-sm font-medium text-sol-text-muted mb-2"
              >
                Email
              </label>
              <input
                id="email"
                name="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full px-4 py-3 bg-sol-bg/50 border border-sol-border rounded-lg text-sol-text placeholder-sol-text-dim focus:outline-none focus:ring-2 focus:ring-sol-cyan/50 focus:border-transparent transition-all"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "auth-error" : undefined}
                placeholder="you@example.com"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <label
                  htmlFor="password"
                  className="block text-sm font-medium text-sol-text-muted"
                >
                  Password
                </label>
                <Link
                  href="/forgot-password"
                  className="text-sm text-sol-text-secondary underline decoration-sol-orange/70 underline-offset-2 hover:text-sol-text hover:decoration-sol-orange transition-colors"
                >
                  Forgot password?
                </Link>
              </div>
              <input
                id="password"
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 bg-sol-bg/50 border border-sol-border rounded-lg text-sol-text placeholder-sol-text-dim focus:outline-none focus:ring-2 focus:ring-sol-cyan/50 focus:border-transparent transition-all"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "auth-error" : undefined}
                placeholder="Enter your password"
              />
            </div>
          </div>

          {error && (
            <p id="auth-error" role="alert" className="mt-4 rounded-md border border-sol-red/40 bg-sol-red/10 px-3 py-2 text-sm text-sol-text text-center">{error}</p>
          )}

            <Button
              variant="amber"
              size="lg"
              type="submit"
              disabled={loading}
              className="mt-6 w-full"
            >
              {loading ? "Signing in..." : "Sign In"}
            </Button>
          </form>

          <p className="mt-6 text-center text-sm text-sol-text-muted">
            Don&apos;t have an account?{" "}
            <Link
              href={returnTo ? `/signup?return_to=${encodeURIComponent(returnTo)}` : "/signup"}
              className="font-medium text-sol-text-secondary underline decoration-sol-orange/70 underline-offset-2 hover:text-sol-text hover:decoration-sol-orange transition-colors"
            >
              Sign Up
            </Link>
          </p>
        </div>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={
<AppLoader />
    }>
      <LoginForm />
    </Suspense>
  );
}
