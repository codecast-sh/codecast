// When a downloaded OTA update is applied. reloadAsync() restarts the JS, so
// it waits until the app is out of sight (backgrounded or inactive), the
// standard expo-updates pattern, and never while a call is live: a person who
// switches apps mid-huddle backgrounds the app with the call still running,
// and a reload then would drop it (ct-111015). A call that ends while the app
// is out of sight applies the update then.
//
// Pure apart from what it is handed, so the rule is testable without a phone.

export type OtaApplier = {
  /** An update finished downloading. Applies at once if the app is already out of sight and no call is live. */
  updateReady(): void;
  /** Feed every AppState change. */
  appStateChanged(state: string): void;
  /** Feed every call snapshot change. */
  callChanged(): void;
};

export function createOtaApplier({
  reload,
  appState,
  inCall,
}: {
  reload: () => void;
  appState: () => string;
  inCall: () => boolean;
}): OtaApplier {
  let pending = false;
  const tryApply = () => {
    if (!pending) return;
    const state = appState();
    if (state !== "background" && state !== "inactive") return;
    if (inCall()) return;
    pending = false;
    reload();
  };
  return {
    updateReady() {
      pending = true;
      tryApply();
    },
    appStateChanged: () => tryApply(),
    callChanged: () => tryApply(),
  };
}

/** A call snapshot that a reload would cut off. */
export function callIsLive(phase: string | undefined): boolean {
  return phase === "connected" || phase === "connecting";
}
