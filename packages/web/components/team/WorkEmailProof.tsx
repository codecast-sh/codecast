import { useState } from "react";
import { useMutation } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { humanizeConvexError } from "@codecast/shared/contracts";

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
  const [phase, setPhase] = useState<"idle" | "sending" | "code" | "checking">("idle");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");

  const fail = (err: unknown) => setError(humanizeConvexError(err));
  const startProof = () => {
    setError("");
    setPhase("sending");
    sendCode({}).then(() => setPhase("code")).catch((err) => { fail(err); setPhase("idle"); });
  };
  const checkCode = () => {
    setError("");
    setPhase("checking");
    // A wrong code is an answer, not a throw (convex/lib/emailProof): stay on the field and say so.
    confirmCode({ code })
      .then((result) => {
        if (result.proven) return setPhase("idle");
        setError(result.error);
        setPhase("code");
      })
      .catch((err) => { fail(err); setPhase("code"); });
  };

  return (
    <>
      {phase === "code" || phase === "checking" ? (
        <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); checkCode(); }}>
          <span className="text-sm text-sol-text">Enter the code we emailed you</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoFocus
            className="w-24 rounded border border-sol-border bg-sol-bg px-2 py-0.5 font-mono text-sm text-sol-text"
            aria-label="Code"
          />
          <button type="submit" disabled={code.length !== 6 || phase === "checking"} className="text-sm font-medium text-sol-violet disabled:opacity-50">
            Confirm
          </button>
        </form>
      ) : (
        <>
          <span className="text-sm text-sol-text">
            Someone at <span className="font-mono">@{domain}</span> may already be on codecast. Confirm your email to see their team.
          </span>
          <button type="button" onClick={startProof} disabled={phase === "sending"} className="shrink-0 text-sm font-medium text-sol-violet disabled:opacity-50">
            {phase === "sending" ? "Sending…" : "Email me a code"}
          </button>
        </>
      )}
      {error && <span className="text-sm text-sol-red">{error}</span>}
    </>
  );
}
