// Every server request to OpenAI on the deployment's key goes through
// openaiFetch, so the vendor rule (lib/vendorGuard: a regulated team's content
// reaches OpenAI only once Codecast holds a BAA with it) has one home.
import { VENDOR_CALL_MS, vendorRefusalFor, withinLimit, type VendorGate } from "./vendorGuard";

/** The refusal for sending this gate's content to OpenAI, or null when it may go. */
export function openaiRefusal(gate: VendorGate): Promise<string | null> {
  return vendorRefusalFor(gate.ctx, gate.scope, "openai");
}

/** api.openai.com, or the gateway or regional endpoint a deployment names in
 *  OPENAI_BASE_URL. Paths carry their own /v1, so the base stops before it. */
export function openaiBaseUrl(): string {
  return (process.env.OPENAI_BASE_URL || "https://api.openai.com").replace(/\/+$/, "");
}

/**
 * One request to the OpenAI API (`path` like "/v1/embeddings"), with the
 * deployment's key as the bearer. Null when the key is missing or the gate's
 * team may not send to OpenAI; the caller decides what a missing answer means.
 * Throws once `timeout_ms` passes (VENDOR_CALL_MS when it names none), unless
 * `init` brings the signal that ends it.
 */
export async function openaiFetch(gate: VendorGate, path: `/${string}`, init: RequestInit = {}, opts: { timeout_ms?: number } = {}): Promise<Response | null> {
  const key = process.env.OPENAI_API_KEY;
  if (!key || (await openaiRefusal(gate))) return null;
  const send = (signal: AbortSignal) => fetch(`${openaiBaseUrl()}${path}`, { ...init, signal, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${key}` } });
  return init.signal ? send(init.signal) : withinLimit(opts.timeout_ms ?? VENDOR_CALL_MS, send);
}
