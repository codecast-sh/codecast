import { needsPasswordSignIn } from "@codecast/shared/contracts/signIn";
import { PasswordSignInRecovery } from "../../components/PasswordSignInRecovery";
import Link from "next/link";
import { useLocation } from "react-router";
import { readPasswordResetLink, type PasswordResetLink } from "@codecast/shared/contracts/passwordResetLink";
import { leaveTo, useResetConfirm } from "../../hooks/useEmailAuth";
import { Button } from "../../components/ui/button";

function ResetPasswordForm({ link }: { link: PasswordResetLink }) {
  const { newPassword, setNewPassword, confirmPassword, setConfirmPassword, error, loading, submit: handleSubmit } =
    useResetConfirm(link, () => leaveTo("/inbox"));

  if (needsPasswordSignIn(error)) return <PasswordSignInRecovery message={error} email={link.email} />;

  return (
    <main className="min-h-screen bg-gradient-to-br from-sol-bg via-sol-bg-alt to-sol-bg flex items-center justify-center px-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <h1 className="text-3xl font-semibold text-sol-text tracking-tight">
            Reset your password
          </h1>
          <p className="text-sol-text-muted mt-2 text-sm">
            Choose a new password for <span className="font-medium text-sol-text">{link.email}</span>
          </p>
        </div>

        <form
          onSubmit={handleSubmit}
          className="bg-sol-bg-alt/50 backdrop-blur border border-sol-border rounded-xl p-8 shadow-2xl"
        >
          <div className="space-y-5">
            <div>
              <label
                htmlFor="newPassword"
                className="block text-sm font-medium text-sol-text-muted mb-2"
              >
                New Password
              </label>
              <input
                id="newPassword"
                name="newPassword"
                type="password"
                autoComplete="new-password"
                required
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="sol-input w-full py-3"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "auth-error" : undefined}
                placeholder="At least 8 characters"
              />
            </div>

            <div>
              <label
                htmlFor="confirmPassword"
                className="block text-sm font-medium text-sol-text-muted mb-2"
              >
                Confirm Password
              </label>
              <input
                id="confirmPassword"
                name="confirmPassword"
                type="password"
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="sol-input w-full py-3"
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? "auth-error" : undefined}
                placeholder="Confirm your password"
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
            {loading ? "Resetting..." : "Reset Password"}
          </Button>

          <p className="mt-6 text-center text-sm text-sol-text-muted">
            Need a new link?{" "}
            <Link
              href="/forgot-password"
              className="font-medium text-sol-text-secondary underline decoration-sol-orange/70 underline-offset-2 hover:text-sol-text hover:decoration-sol-orange transition-colors"
            >
              Request again
            </Link>
          </p>
        </form>
      </div>
    </main>
  );
}

function IncompleteLink() {
  return (
    <main className="min-h-screen bg-gradient-to-br from-sol-bg via-sol-bg-alt to-sol-bg flex items-center justify-center px-4">
      <div className="w-full max-w-md text-center">
        <h1 className="text-3xl font-semibold text-sol-text tracking-tight">Reset your password</h1>
        <p className="text-sol-text-muted mt-2 mb-8 text-sm">This reset link is incomplete.</p>
        <Button asChild variant="amber" size="lg" className="w-full">
          <Link href="/forgot-password">Request a new link</Link>
        </Button>
      </div>
    </main>
  );
}

export default function ResetPasswordPage() {
  const { hash } = useLocation();
  const link = readPasswordResetLink(hash);
  return link ? <ResetPasswordForm key={hash} link={link} /> : <IncompleteLink />;
}
