import { useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { EMAIL_PROOF_NOTICE } from "../simple/useEmailProof";
import { useT } from "../../hooks/useI18n";

/**
 * The offer to prove a work address with an emailed code, for a person whose
 * coworker's team is open to their domain (convex/teamDiscovery.ts). Until
 * the address is proven the line says only that a team may be waiting. Once
 * it is, teamsForMyDomain answers with the teams and the caller shows those.
 * Draws its pieces into the caller's row; the code field is a form of its
 * own, so never mount it inside another form.
 */
export function WorkEmailProof({ domain }: { domain: string }) {
  const sendCode = useMutation(api.teamDiscovery.sendWorkEmailCode);
  const confirmCode = useMutation(api.teamDiscovery.confirmWorkEmailCode);
  const t = useT();
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState<"" | "sending" | "checking">("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");

  const run = (kind: "sending" | "checking", work: () => Promise<void>) => {
    if (busy) return;
    setError("");
    setBusy(kind);
    work().catch((err) => setError(humanizeConvexError(err))).finally(() => setBusy(""));
  };
  const send = () => run("sending", async () => {
    await sendCode({});
    setCode("");
    setSent(true);
  });
  const check = () => run("checking", async () => {
    // A wrong code is an answer, not a throw (convex/lib/emailProof): stay on the field and say so.
    const result = await confirmCode({ code });
    if (!result.proven) setError(result.error);
  });

  return (
    <>
      {sent ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); check(); }}>
          <span className="basis-full text-sm text-sol-text-muted">{t(EMAIL_PROOF_NOTICE)}</span>
          <span className="text-sm text-sol-text">{t("Enter the code we emailed you")}</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            className="w-24 rounded border border-sol-border bg-sol-bg px-2 py-0.5 font-mono text-sm text-sol-text"
            aria-label={t("Code")}
          />
          <button type="submit" disabled={code.length !== 6 || !!busy} className="text-sm font-medium text-sol-violet disabled:opacity-50">
            {t("Confirm")}
          </button>
          <button type="button" onClick={send} disabled={!!busy} className="text-sm text-sol-text-dim hover:text-sol-text disabled:opacity-50">
            {busy === "sending" ? t("Sending…") : t("Send a new code")}
          </button>
        </form>
      ) : (
        <>
          <span className="text-sm text-sol-text">
            {t("@{domain} may already have a team. Confirm your email to see it.", { domain })}
          </span>
          <button type="button" onClick={send} disabled={!!busy} className="shrink-0 text-sm font-medium text-sol-violet disabled:opacity-50">
            {busy === "sending" ? t("Sending…") : t("Email me a code")}
          </button>
        </>
      )}
      {error && <span className="text-sm text-sol-red" role="alert">{error}</span>}
    </>
  );
}
