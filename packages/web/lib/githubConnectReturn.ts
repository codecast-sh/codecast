// What the GitHub connect callback leaves on the URL it returns to
// (`?github=connected` or `?github=failed&reason=<code>`), and the reading of it.
import { useRouter, useSearchParams } from "next/navigation";
import { useWatchEffect } from "../hooks/useWatchEffect";

/** What a refusal code from the callback reads as. A URL never puts its own words on screen. */
const RETURN_REASONS: Record<string, string> = {
  denied: "GitHub access was not granted.",
  not_linked: "Link GitHub to this account first.",
  wrong_account: "That GitHub account is not the one linked to this account.",
};
export const RETURN_FAILED = "GitHub did not complete the connection. Try again.";

export function describeGithubReturn(reason: string | null | undefined): string {
  return (reason && Object.hasOwn(RETURN_REASONS, reason) ? RETURN_REASONS[reason] : null) ?? RETURN_FAILED;
}

/** Reads the callback's answer off the URL once, consumes it, and reports a failure through `onFailed`. */
export function useGithubConnectReturn(onFailed: (message: string) => void) {
  const router = useRouter();
  const searchParams = useSearchParams();
  useWatchEffect(() => {
    const result = searchParams.get("github");
    if (!result) return;
    if (result === "failed") onFailed(describeGithubReturn(searchParams.get("reason")));
    const next = new URLSearchParams(searchParams.toString());
    next.delete("github");
    next.delete("reason");
    const q = next.toString();
    // The panel renders inside the settings modal over whatever page carried the return.
    router.replace(`${window.location.pathname}${q ? `?${q}` : ""}`, { scroll: false });
  }, [searchParams, router, onFailed]);
}
