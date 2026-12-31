// One call to the Anthropic Messages API on the deployment's own key, so a
// feature that needs a model never asks the caller's machine for one. Returns
// null when the key is missing or the call fails; the caller decides what a
// missing answer means.

import { priceFor, usageCost } from "@platform/agent/meter";
import { replyText, type MessagesRequest } from "@platform/assistant/messages";
import { CHEAP_MODEL, sendsThinkingOff } from "@codecast/shared/contracts/modelOptions";
import { OutOfTime, VENDOR_CALL_MS, vendorRefusalFor, withinLimit, type VendorGate } from "./vendorGuard";

// sendsThinkingOff: whether prod posts this model with thinking off; the evals
// read the same rule to know which surfaces their replay cannot match.
export { CHEAP_MODEL, sendsThinkingOff };
/** The current Sonnet, for work the cheap model is too small for. It refuses any temperature. */
export const STRONG_MODEL = "claude-sonnet-5-5";

/** Where every Messages call goes: api.anthropic.com, or the gateway or
 *  regional endpoint a deployment names in ANTHROPIC_BASE_URL. */
export function anthropicBaseUrl(): string {
  return (process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com").replace(/\/+$/, "");
}

/**
 * The model a request is posted with. Request builders name a tier
 * (CHEAP_MODEL, STRONG_MODEL), and a deployment whose endpoint names its
 * models differently sets CODECAST_CHEAP_MODEL and CODECAST_STRONG_MODEL.
 * Any other model goes as named.
 */
export function wireModel(model: string): string {
  if (model === CHEAP_MODEL) return process.env.CODECAST_CHEAP_MODEL || CHEAP_MODEL;
  if (model === STRONG_MODEL) return process.env.CODECAST_STRONG_MODEL || STRONG_MODEL;
  return model;
}

/** The longest one model call may take, its OpenRouter retry included, unless its caller names another limit. */
export const MODEL_CALL_MS = VENDOR_CALL_MS;
/** The longest a scheduled job may spend on model calls: while it waits it holds one of the few slots every other scheduled job needs. */
export const MODEL_JOB_MS = 90_000;

/** The limit for a call starting now in a job that ends at `job_ends_at`. */
export const modelCallMs = (job_ends_at: number): number => Math.max(1, Math.min(MODEL_CALL_MS, job_ends_at - Date.now()));

export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface ModelReply {
  text: string;
  usage: ModelUsage;
  /** Why the model stopped ("end_turn", "max_tokens", ...), as the API reported it. */
  stop_reason?: string | null;
}

/** One call's outcome for a caller that pays for it: the reply, if any, and the usage the API reported, even for a call that failed. */
export interface MeteredCall {
  reply: ModelReply | null;
  /** Null when the API reported none (no response, a timeout, an error without usage). */
  usage: ModelUsage | null;
  /** Why there is no reply, in the API's words when it gave any. */
  error?: string;
  /** The request never got an answer: the network failed, it timed out, or the API answered 5xx. Another try may succeed. */
  transient?: boolean;
}

/**
 * One Messages API request, as the server sends it. The evals replay the same
 * object, so a prompt measured offline is the prompt prod posts.
 */
export type SurfaceRequest = MessagesRequest & {
  /** Images sent after the prompt, each introduced by its label, so the model can see what the prompt names by that label. */
  images?: Array<{ label: string; url: string }>;
  /** A JSON schema the answer is generated under (structured outputs), so it is always one well-formed object of that shape. */
  output_schema?: Record<string, unknown>;
  /** How hard a thinking model works (output_config.effort); its thinking bills as output. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
};

/** The user turn: the prompt alone, or the prompt followed by each labelled image. */
function userContent(req: SurfaceRequest) {
  if (!req.images?.length) return req.prompt;
  return [
    { type: "text" as const, text: req.prompt },
    ...req.images.flatMap((img) => [
      { type: "text" as const, text: `${img.label}:` },
      { type: "image" as const, source: { type: "url" as const, url: img.url } },
    ]),
  ];
}

/**
 * The JSON body prod posts for a request. Key order is model, max_tokens,
 * temperature, thinking, system, messages, tools, output_config: every server call site uses
 * that order, so JSON.stringify of this object is byte-identical to what each
 * site sent.
 *
 * The cheap model thinks by default, and its thinking spends the reply's
 * max_tokens. Its prompts are short single answers sized for a model that
 * did not think, so it runs with thinking off, whichever model
 * CODECAST_CHEAP_MODEL puts in its place (wireModel). A request that names an
 * effort asks for the thinking, and sizes max_tokens for it.
 */
export function anthropicBody(req: SurfaceRequest) {
  return {
    model: wireModel(req.model),
    max_tokens: req.max_tokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(sendsThinkingOff(req.model) && !req.effort ? { thinking: { type: "disabled" as const } } : {}),
    ...(req.system ? { system: req.system } : {}),
    messages: [{ role: "user" as const, content: userContent(req) }],
    ...(req.tools ? { tools: req.tools } : {}),
    ...(req.output_schema || req.effort
      ? { output_config: { ...(req.output_schema ? { format: { type: "json_schema" as const, schema: req.output_schema } } : {}), ...(req.effort ? { effort: req.effort } : {}) } }
      : {}),
  };
}

/**
 * Who a call on the deployment's key is for. Prod passes the gate (the content's
 * scope), and a regulated team's content goes nowhere while Anthropic is not
 * BAA covered (lib/vendorGuard). The evals pass their own key and send only
 * frozen fixtures.
 */
export type AnthropicAuth = { gate: VendorGate } | { apiKey: string };

/** The refusal for this call's content, or null when it may go. */
async function anthropicRefusal(auth: AnthropicAuth): Promise<string | null> {
  return "gate" in auth ? vendorRefusalFor(auth.gate.ctx, auth.gate.scope, "anthropic") : null;
}

/**
 * POST one request to the Messages API: the one fetch every server site goes
 * through. Returns the raw response so a site that reads the status or the
 * usage can; null when the key is missing or the content's team may not send
 * to Anthropic. A call on the deployment's key throws once `timeout_ms` passes
 * (MODEL_CALL_MS when it names none), or sooner when the caller's `signal`
 * fires; one on a caller's own key (the evals) waits as long as it takes.
 */
export async function postMessages(req: SurfaceRequest, opts: AnthropicAuth & { signal?: AbortSignal; timeout_ms?: number }): Promise<Response | null> {
  const apiKey = "apiKey" in opts ? opts.apiKey : process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  if (await anthropicRefusal(opts)) return null;
  if (!("gate" in opts)) return sendMessages(req, apiKey, null, opts.signal);
  return withinLimit(opts.timeout_ms ?? MODEL_CALL_MS, (signal) => sendMessages(req, apiKey, opts.gate, signal), opts.signal);
}

/**
 * The fetch itself, for a caller that has already asked the gate. When
 * Anthropic refuses for want of credit or capacity and the deployment has
 * OPENROUTER_API_KEY, the same request goes again through OpenRouter, so
 * titles, summaries and questions to sessions keep working through an
 * Anthropic billing lapse. The caller gets an Anthropic-shaped response
 * either way. Only gated (prod) calls fall over: the evals measure Anthropic
 * itself.
 */
async function sendMessages(req: SurfaceRequest, apiKey: string, gate: VendorGate | null, signal?: AbortSignal): Promise<Response> {
  stopIfAborted(signal);
  const response = await fetch(`${anthropicBaseUrl()}/v1/messages`, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(anthropicBody(req)),
  });
  const fallbackKey = process.env.OPENROUTER_API_KEY;
  if (response.ok || !gate || !fallbackKey) return response;
  // Reading the refusal consumes it, so the caller gets a copy.
  const refusal = await response.text();
  const kept = () => new Response(refusal, { status: response.status, statusText: response.statusText, headers: response.headers });
  if (!fallsOver(response.status, refusal)) return kept();
  const blocked = await vendorRefusalFor(gate.ctx, gate.scope, "openrouter");
  if (blocked) return kept();
  console.warn(`Anthropic refused (${response.status}: ${refusal.slice(0, 160)}); retrying through OpenRouter`);
  try {
    stopIfAborted(signal);
    const fallback = await fetch("https://openrouter.ai/api/v1/messages", {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fallbackKey}`, "anthropic-version": "2023-06-01", "X-Title": "Codecast" },
      body: JSON.stringify(openRouterBody(req)),
    });
    const text = await fallback.text();
    // A fallback that fails, or answers with no readable message, leaves the
    // caller Anthropic's refusal, which names the real cause.
    if (!fallback.ok || !isMessageJson(text)) {
      console.error(`OpenRouter fallback failed (${fallback.status}): ${text.slice(0, 300)}`);
      return kept();
    }
    return new Response(text, { status: fallback.status, headers: { "Content-Type": "application/json" } });
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error("OpenRouter fallback failed:", error);
    return kept();
  }
}

/** The Convex runtime's fetch ends on an abort that happens while it runs and
 *  ignores one that came before, so a request is never started on a spent signal. */
function stopIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("the model call ran out of time before it was sent");
}

/**
 * Whether Anthropic's refusal is about the account rather than the request:
 * out of credit, a billing problem, or overloaded. A bad request stays a bad
 * request on any provider, so it does not fall over.
 */
export function fallsOver(status: number, body: string): boolean {
  if (status === 529 || status === 402) return true;
  let type = "";
  let message = body;
  try {
    const parsed = JSON.parse(body);
    type = String(parsed?.error?.type ?? "");
    message = String(parsed?.error?.message ?? "");
  } catch {}
  if (type === "overloaded_error" || type === "billing_error") return true;
  return /credit balance|purchase credits|billing/i.test(message);
}

const isMessageJson = (text: string): boolean => {
  try {
    return Array.isArray(JSON.parse(text)?.content);
  } catch {
    return false;
  }
};

/** OpenRouter's name for an Anthropic model: `claude-haiku-5-5` is `anthropic/claude-haiku-5.5`. */
export function openRouterModel(model: string): string {
  if (model.includes("/")) return model;
  return `anthropic/${model.replace(/-\d{8}$/, "").replace(/-(\d+)-(\d+)$/, "-$1.$2")}`;
}

/**
 * The request as OpenRouter's Anthropic-compatible endpoint takes it: the
 * same body, the model under OpenRouter's name, and the system prompt as a
 * block marked for the prompt cache, so a fallback call reuses the cached
 * system prompt the way calls to Anthropic do.
 */
export function openRouterBody(req: SurfaceRequest) {
  const body = anthropicBody(req);
  return {
    ...body,
    model: openRouterModel(body.model),
    ...(req.system ? { system: [{ type: "text" as const, text: req.system, cache_control: { type: "ephemeral" as const } }] } : {}),
  };
}

/** Forward a Messages call byte for byte under the deployment's key: a cast
 *  machine's model route (castMachineProxy.ts), which streams the raw answer
 *  back to the machine. `path` is the route and query, `/v1/messages…`. */
export function forwardMessages(path: string, headers: Headers, body: ArrayBuffer): Promise<Response> {
  return fetch(`${anthropicBaseUrl()}${path}`, { method: "POST", headers, body });
}

// Message Batches: the same request bodies, run asynchronously at half the
// price. For passes over many rows where nothing waits on the answer.

/** A batch request carries every prompt of its pass, and its results every reply. */
const BATCH_CALL_MS = 180_000;

const apiHeaders = (apiKey: string) => ({ "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" });

export interface BatchState {
  id: string;
  processing_status: "in_progress" | "canceling" | "ended";
  request_counts: { processing: number; succeeded: number; errored: number; canceled: number; expired: number };
  results_url: string | null;
}

/** One batch of requests from one scope, each under its own id. Throws on a refusal, since a caller that submits wants to know why. */
export async function createBatch(gate: VendorGate, requests: Array<{ custom_id: string; req: SurfaceRequest }>): Promise<BatchState> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set on this deployment");
  const refusal = await anthropicRefusal({ gate });
  if (refusal) throw new Error(refusal);
  const response = await withinLimit(BATCH_CALL_MS, (signal) => fetch(`${anthropicBaseUrl()}/v1/messages/batches`, {
    method: "POST",
    signal,
    headers: apiHeaders(apiKey),
    body: JSON.stringify({ requests: requests.map((r) => ({ custom_id: r.custom_id, params: anthropicBody(r.req) })) }),
  }));
  if (!response.ok) throw new Error(`batch create answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response.json();
}

export async function getBatch(id: string): Promise<BatchState> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set on this deployment");
  const response = await withinLimit(MODEL_CALL_MS, (signal) => fetch(`${anthropicBaseUrl()}/v1/messages/batches/${encodeURIComponent(id)}`, { signal, headers: apiHeaders(apiKey) }));
  if (!response.ok) throw new Error(`batch read answered ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response.json();
}

export interface BatchResult {
  custom_id: string;
  /** The reply's text when the request succeeded. */
  text: string | null;
  usage: ModelUsage | null;
  stop_reason: string | null;
  error?: string;
}

/** An ended batch's results, keyed by custom_id (they arrive in any order). */
export async function batchResults(state: BatchState): Promise<BatchResult[]> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set on this deployment");
  if (!state.results_url) return [];
  const url = state.results_url;
  const response = await withinLimit(BATCH_CALL_MS, (signal) => fetch(url, { signal, headers: apiHeaders(apiKey) }));
  if (!response.ok) throw new Error(`batch results answered ${response.status}`);
  const out: BatchResult[] = [];
  for (const line of (await response.text()).split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    const result = row.result ?? {};
    if (result.type === "succeeded") {
      out.push({ custom_id: row.custom_id, text: replyText(result.message) || null, usage: usageOf(result.message), stop_reason: result.message?.stop_reason ?? null });
    } else {
      out.push({ custom_id: row.custom_id, text: null, usage: null, stop_reason: null, error: result.type === "errored" ? String(result.error?.error?.message ?? result.error?.message ?? "errored") : String(result.type) });
    }
  }
  return out;
}

// The reply's text: every text block, in order, trimmed (@platform/assistant,
// whose own tools read Messages replies the same way).
export { replyText } from "@platform/assistant/messages";

type CallArgs = Omit<SurfaceRequest, "model"> & {
  model?: string;
  label: string;
  /** Whose content this call sends (lib/vendorGuard). */
  gate: VendorGate;
  /** Give up after this long (MODEL_CALL_MS when absent), so a stalled call cannot outlive its caller. */
  timeout_ms?: number;
};

export async function callModel(args: CallArgs): Promise<ModelReply | null> {
  return (await callModelMetered(args)).reply;
}

const usageOf = (data: any): ModelUsage | null =>
  data?.usage && (typeof data.usage.input_tokens === "number" || typeof data.usage.output_tokens === "number")
    ? { input_tokens: data.usage.input_tokens ?? 0, output_tokens: data.usage.output_tokens ?? 0 }
    : null;

/** callModel, keeping the usage of a call that failed when the API reported it, so a caller with a spend cap can bill it. */
export async function callModelMetered(args: CallArgs): Promise<MeteredCall> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { reply: null, usage: null };
  const refusal = await anthropicRefusal({ gate: args.gate });
  if (refusal) return { reply: null, usage: null, error: refusal };
  try {
    const response = await withinLimit(args.timeout_ms ?? MODEL_CALL_MS, (signal) => sendMessages(
      {
        model: args.model ?? CHEAP_MODEL,
        system: args.system,
        prompt: args.prompt,
        max_tokens: args.max_tokens,
        temperature: args.temperature,
        images: args.images,
        output_schema: args.output_schema,
        effort: args.effort,
      },
      apiKey,
      args.gate,
      signal,
    ));
    if (!response.ok) {
      const body = await response.text();
      console.error(`${args.label} API error:`, response.status, body.slice(0, 300));
      let usage: ModelUsage | null = null;
      let message = `the model API answered ${response.status}`;
      try {
        const parsed = JSON.parse(body);
        usage = usageOf(parsed);
        if (typeof parsed?.error?.message === "string") message = `${message}: ${parsed.error.message}`;
      } catch {}
      return { reply: null, usage, error: message, ...(response.status >= 500 ? { transient: true } : {}) };
    }
    const data = await response.json();
    const text = replyText(data);
    if (!text) {
      console.error(`${args.label} empty reply:`, data.stop_reason, (data.content ?? []).map((b: any) => b?.type).join(","));
      return { reply: null, usage: usageOf(data), error: `the model gave no answer (stopped: ${data.stop_reason ?? "unknown"})` };
    }
    const usage = usageOf(data) ?? { input_tokens: 0, output_tokens: 0 };
    return { reply: { text, usage, stop_reason: data.stop_reason ?? null }, usage };
  } catch (error) {
    console.error(`${args.label} failed:`, error);
    return { reply: null, usage: null, error: error instanceof OutOfTime ? "the model call timed out" : "the model call failed", transient: true };
  }
}

/**
 * A conservative stand-in for a call whose usage the API never reported (a
 * timeout, a dropped connection): its prompt as input tokens, counted at
 * three characters a token, which overstates English text; no output.
 */
export function estimatedUsage(system: string | undefined, prompt: string): ModelUsage {
  return { input_tokens: Math.ceil(((system ?? "").length + prompt.length) / 3), output_tokens: 0 };
}

/** Dollars for a usage on the cheap model. */
export function cheapModelCost(usage: ModelUsage): number {
  return modelCost(CHEAP_MODEL, usage);
}

/**
 * Dollars for a usage on `model`, as posted (wireModel), from the one price
 * table (`PRICE_OVERRIDES` in @platform/agent). A model it does not list is
 * charged at its dearest entry, so a cap never undercounts.
 */
export function modelCost(model: string, usage: ModelUsage): number {
  return usageCost({ input: usage.input_tokens, output: usage.output_tokens, cacheRead: 0, cacheWrite: 0 }, priceFor(wireModel(model)));
}

// The JSON value a reply starts with: one implementation, shared with the CLI
// (learning-loop.md LL8, the model call contract).
export { parseJsonBlock } from "@codecast/shared/contracts/modelCall";
