// What the GitHub connect callback leaves on the URL it returns to
// (`?github=connected` or `?github=failed&reason=<code>`), and the reading of it.
import { useRouter, useSearchParams } from "next/navigation";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { describeReturnReason } from "@codecast/shared/contracts/connectorReasons";

/** Reads the callback's answer off the URL once, consumes it, and reports a failure through `onFailed`. */
export function useGithubConnectReturn(onFailed: (message: string) => void) {
  const router = useRouter();
  const searchParams = useSearchParams();
  useWatchEffect(() => {
    const result = searchParams.get("github");
    if (!result) return;
    if (result === "failed") onFailed(describeReturnReason(searchParams.get("reason")));
    const next = new URLSearchParams(searchParams.toString());
    next.delete("github");
    next.delete("reason");
    const q = next.toString();
    // The panel renders inside the settings modal over whatever page carried the return.
    router.replace(`${window.location.pathname}${q ? `?${q}` : ""}`, { scroll: false });
  }, [searchParams, router, onFailed]);
}
