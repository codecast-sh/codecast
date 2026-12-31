// Whether the key that sends mail can do more than send
// (docs/architecture/vault.md "Moving to the key service"). codecast only
// sends, and a key with Full access can also read back what was sent.
import { internalAction } from "./_generated/server";

// A domain nobody has. Asking for it lists nothing: Resend answers a key that
// may only send with `restricted_api_key`, and any other that there is no such domain.
const NO_DOMAIN = "https://api.resend.com/domains/00000000-0000-0000-0000-000000000000";

type MailKey = { kind: "sending" | "full" | "unclear" | "not set"; status?: number };

/** `sending` is right. `full` is to be replaced, and so is `unclear` unless Resend's own page says Sending access. */
export const kind = internalAction({
  args: {},
  handler: async (): Promise<MailKey> => {
    const key = process.env.RESEND_API_KEY?.trim();
    if (!key) return { kind: "not set" };
    const res = await fetch(NO_DOMAIN, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!res) return { kind: "unclear" };
    const name = (await res.json().catch(() => null))?.name;
    if (res.status === 401 && name === "restricted_api_key") return { kind: "sending", status: 401 };
    return { kind: res.status === 404 && name === "not_found" ? "full" : "unclear", status: res.status };
  },
});
