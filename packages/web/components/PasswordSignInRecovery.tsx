import { useT } from "../hooks/useI18n";

/** A full navigation also clears the code step when already on /login. */
export function PasswordSignInRecovery({ message, email, returnTo }: {
  message: string;
  email: string;
  returnTo?: string;
}) {
  const t = useT();
  const params = new URLSearchParams({ login_hint: email });
  if (returnTo) params.set("return_to", returnTo);
  return (
    <main className="min-h-screen bg-sol-bg flex items-center justify-center px-4">
      <div className="max-w-md text-center text-sol-text">
        <p role="status">{t(message)}</p>
        <a className="mt-4 inline-block underline text-sol-blue" href={`/login?${params}`}>{t("Sign in")}</a>
      </div>
    </main>
  );
}
