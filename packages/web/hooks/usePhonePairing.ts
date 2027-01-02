// Only the requesting runtime can keep the plaintext. The singleton feed
// carries a public issuance ID so another window can retire a stale QR.
import { useRef, useState, useSyncExternalStore } from "react";
import { track } from "../lib/analytics";
import { useInboxStore } from "../store/inboxStore";
import type { TokenPairing } from "../store/phoneSettingsSlice";
import { useMyPhone } from "./useMyPhone";
import { useWatchEffect } from "./useWatchEffect";
import { useT } from "./useI18n";

export type PhoneSource = "setup" | "notifications" | "settings" | "agent_features";

type Issuance = {
  user: string;
  line: string;
  status: "pending" | "ready" | "failed" | "superseded" | "expired" | "paired";
  pairing?: TokenPairing;
};

// One outstanding request even across Strict Mode, remounts and two panels.
// Only a mounted, active panel asks for renewal. The store subscription
// survives closing Messages so a late pairing still retires the token.
export function createPhonePairingSession() {
  let current: Issuance | undefined;
  let cancelCurrent: (() => void) | undefined;
  const listeners = new Set<() => void>();
  function publish(value?: Issuance) {
    current = value;
    listeners.forEach((notify) => notify());
  }
  function start(user: string, line: string, explicit = false) {
    const store = useInboxStore.getState();
    const before = store.myPhone;
    if (store.currentUser?._id !== user || before?.line !== line) return;
    if (current?.user === user && current.line === line &&
        (current.status === "pending" || current.status === "ready" ||
          (!explicit && current.status === "failed"))) return;
    const owner = { user, line };
    const prior = before.pairing_id;
    if (!explicit && prior && (before.pairing_until == null || before.pairing_until > Date.now())) {
      if (current?.status === "superseded" && current.user === user && current.line === line) return;
      publish({ ...owner, status: "superseded" });
      return;
    }

    publish({ ...owner, status: "pending" });
    let cancelled = false;
    let seen = false;
    let finished = false;
    let timer: ReturnType<typeof setTimeout>;
    function finish(status?: Issuance["status"]) {
      finished = true;
      cancelCurrent = undefined;
      clearTimeout(timer);
      unsubscribe();
      publish(status && { ...owner, status });
      if (status === "paired") track("phone_paired", {});
    }
    function observe() {
      const s = useInboxStore.getState();
      const phone = s.myPhone;
      if (s.currentUser?._id !== user || phone?.line !== line) return finish();
      if (phone.verified && (!before?.verified || phone.handle !== before.handle)) return finish("paired");
      const pairing = current?.pairing;
      if (!pairing) return;
      // Mutation result and subscription push can arrive in either order.
      if (phone.pairing_id === pairing.pairing_id) seen = true;
      else if (seen || phone.pairing_id !== prior) {
        finish(phone.verified && !phone.pairing_id ? "paired" : "superseded");
      }
    }
    const unsubscribe = useInboxStore.subscribe(observe);
    function revoke(id: string) {
      const s = useInboxStore.getState();
      if (s.currentUser?._id !== user) return;
      // The server matches both owner and issuance. A slow cancellation
      // can never revoke a later request made in this or another window.
      void s.cancelPhoneTokenPairing(id).catch(() => {
        if (!current && useInboxStore.getState().currentUser?._id === user) publish({ ...owner, status: "failed" });
      });
    }
    cancelCurrent = () => {
      cancelled = true;
      const id = current?.pairing?.pairing_id;
      finish();
      if (id) revoke(id);
    };
    store.startPhoneTokenPairing().then((pairing) => {
      if (cancelled && pairing?.pairing_id) return revoke(pairing.pairing_id);
      if (finished) return;
      if (!pairing?.token || !pairing.pairing_id || pairing.line !== line || !(pairing.expires_at > Date.now())) return finish("failed");
      track("phone_pairing_started", {});
      timer = setTimeout(() => finish("expired"), pairing.expires_at - Date.now());
      publish({ ...owner, status: "ready", pairing });
      observe();
    }, () => { if (!finished) finish("failed"); });
  }
  return {
    start,
    cancel: () => cancelCurrent?.(),
    snapshot: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

const session = createPhonePairingSession();

export function usePhonePairing(source: PhoneSource, active = true) {
  const phone = useMyPhone();
  const user = useInboxStore((s) => s.currentUser?._id);
  const line = phone?.line;
  const t = useT();
  const opened = useRef(false);
  const [replacement, setReplacement] = useState<string>();
  const current = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  const request = current?.user === user && current?.line === line ? current : undefined;
  const replacing = !!replacement && replacement === user && !!phone?.verified && request?.status !== "paired";
  const waiting = active && (!phone?.verified || replacing);
  useWatchEffect(() => {
    if (active && !opened.current) track("phone_panel_opened", { source });
    opened.current = active;
  }, [active, source]);
  useWatchEffect(() => {
    if (!replacing) setReplacement(undefined);
    if (waiting && user && line) session.start(user, line);
  }, [waiting, replacing, user, line, request?.status === "expired"]);

  const pairing = waiting ? request?.pairing ?? null : null;
  const retry = () => { if (active && user && line) session.start(user, line, true); };
  return {
    phone, replacing, retry,
    replace: () => { setReplacement(user); retry(); },
    cancelReplace: () => {
      if (replacing) session.cancel();
      setReplacement(undefined);
    },
    pairing,
    /** The phone that sent this code texted STOP before, so the server will not answer it. */
    stopped: !!pairing && phone?.pairing_id === pairing.pairing_id && !!phone.pairing_opted_out,
    error: !waiting ? null : request?.status === "superseded" ? t("A newer pairing code is open elsewhere.")
      : request?.status === "failed" ? t("Couldn’t start pairing. Try again later.") : null,
  };
}
