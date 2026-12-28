"use client";

// The way out of a new, empty account for someone who already has one: a
// provider sign-in opened a second account (convex/accountEmail.ts). They name
// their account's address, enter the code mailed to it, and sign in again. The
// phone's is packages/mobile/components/auth/ConnectAccount.tsx.
import { useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { useCodecastSignOut } from "../hooks/useCodecastSignOut";
import { useT } from "../hooks/useI18n";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

/** How many letters and digits the mailed code has (convex/lib/emailProof). */
const CODE_LENGTH = 10;
type Step = { at: "closed" } | { at: "address" } | { at: "code"; sentTo: string } | { at: "done" };

export function ConnectAccount() {
  const t = useT();
  const signOut = useCodecastSignOut();
  const { data: offered } = useQueryNoThrow(api.accountEmail.canConnectAccount, {});
  const request = useMutation(api.accountEmail.requestAccountConnect);
  const confirm = useMutation(api.accountEmail.confirmAccountConnect);
  const [step, setStep] = useState<Step>({ at: "closed" });
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Once connected the server stops offering it, and the last step still has to show.
  if (offered !== true && step.at !== "done") return null;

  const go = (next: Step) => {
    setStep(next);
    setValue("");
    setError("");
  };

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (step.at === "address") {
        go({ at: "code", sentTo: (await request({ email: value.trim() })).sent_to });
      } else if (step.at === "code") {
        const result = await confirm({ email: step.sentTo, code: value });
        if (result.connected) go({ at: "done" });
        else setError(result.error);
      }
    } catch (err) {
      setError(humanizeConvexError(err, t("Couldn't connect. Try again.")));
    } finally {
      setBusy(false);
    }
  };

  if (step.at === "closed") {
    return (
      <div className="mt-3 text-center">
        <Button variant="ghost" size="sm" onClick={() => go({ at: "address" })}>{t("Open my existing account")}</Button>
      </div>
    );
  }
  if (step.at === "done") {
    return (
      <div className="mt-3 space-y-2 text-center text-sm text-sol-text" role="status">
        <p>{t("Account connected. Sign in the same way once more to open it.")}</p>
        <Button variant="cyan" size="sm" onClick={() => void signOut().then(() => window.location.assign("/login"))}>{t("Sign in again")}</Button>
      </div>
    );
  }
  const code = step.at === "code";
  const ready = code ? value.replace(/[^a-z0-9]/gi, "").length === CODE_LENGTH : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
  return (
    <form
      className="mt-3 flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && !busy) void submit();
      }}
    >
      {code && <p className="basis-full truncate text-xs text-sol-text-muted">{t("Code sent to {email}", { email: step.sentTo })}</p>}
      <Input
        key={step.at}
        type={code ? "text" : "email"}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          if (error) setError("");
        }}
        placeholder={code ? "ABCDE23456" : "you@example.com"}
        aria-label={code ? t("Code") : t("Your account's email")}
        autoComplete={code ? "one-time-code" : "email"}
        autoFocus
        className={`h-8 min-w-0 flex-1 text-sm ${code ? "font-mono uppercase" : ""}`}
      />
      <Button type="submit" variant="cyan" size="sm" disabled={!ready || busy}>{code ? t("Connect") : t("Send code")}</Button>
      <Button type="button" variant="ghost" size="sm" onClick={() => go({ at: "closed" })}>{t("Cancel")}</Button>
      {error && <p className="basis-full text-xs text-sol-red" role="alert">{error}</p>}
    </form>
  );
}
