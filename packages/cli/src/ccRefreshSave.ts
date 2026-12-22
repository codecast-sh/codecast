import { createHash } from "node:crypto";
import type { rotateOauthCredential } from "./ccAccounts.js";

type Rotation = Awaited<ReturnType<typeof rotateOauthCredential>>;
type Pair = Extract<Rotation, { ok: true }>;

function grant(credential: Pair["cred"]): string {
  const oauth = credential?.claudeAiOauth;
  return createHash("sha256").update(JSON.stringify([oauth?.accessToken, oauth?.refreshToken])).digest("hex");
}

// A refresh token can be spent only once. Keep a failed save in this process
// until the next refresh, without putting a copy of a keychain secret on disk.
const unsaved = new Map<string, { source: string; pair: Pair }>();
const inFlight = new Map<string, { source: string; promise: Promise<Rotation> }>();

export function rotateAndSave(
  target: string, credential: Pair["cred"], exchange: () => Promise<Rotation>, save: (cred: Pair["cred"]) => Promise<void>,
): Promise<Rotation> {
  const source = grant(credential);
  const running = inFlight.get(target);
  if (running) return running.source === source ? running.promise
    : Promise.resolve({ ok: false, dead: false, reason: "Login changed during refresh" });

  const operation = async (): Promise<Rotation> => {
    const pending = unsaved.get(target);
    // The snapshot may have succeeded before the launch store failed. Retry
    // either half with the same pair, but never apply it to a different login.
    const retry = pending && (pending.source === source || grant(pending.pair.cred) === source);
    if (!retry) unsaved.delete(target);
    const result = retry ? pending.pair : await exchange();
    if (!result.ok) return result;
    try {
      await save(result.cred);
      unsaved.delete(target);
      return result;
    } catch {
      unsaved.set(target, retry ? pending : { source, pair: result });
      return { ok: false, dead: false, reason: "Could not save renewed login. Will retry on the next refresh." };
    }
  };
  const promise = operation().finally(() => inFlight.delete(target));
  inFlight.set(target, { source, promise });
  return promise;
}
