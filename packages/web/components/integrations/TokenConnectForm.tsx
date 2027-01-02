// The connect form for a token-paste app (Sentry, PostHog, an app connector):
// the settings its descriptor lists, then the token itself in a masked
// field the browser never reads as a login (see SECRET_PROPS). Shared by the /settings/integrations card and the /capabilities Apps
// tab, so both surfaces ask for the same fields with the same rules.
//
// The fields come from `descriptor.tokenConfig`, the same list the server
// validates against (tokenConnectors.parseTokenConfig) and the CLI turns into
// flags, so a provider's settings are declared once.

import { useState, type CSSProperties, type FormEvent } from "react";
import { ExternalLink, Eye, EyeOff, Lock, Plus, X } from "lucide-react";
import { tokenCreateUrl, type AppDescriptor } from "@codecast/shared/contracts";
import { QuietButton } from "./parts";

/**
 * Keeps password managers and the browser's own autofill out. A text field
 * followed by a password field reads to Chrome as a login form whatever
 * autoComplete says, so it filled the first setting with the person's email
 * and the token with a saved site password. So no field here is
 * type=password (the token is masked by style instead), no name looks like a
 * username, and the managers that read their own opt-out attributes see them.
 */
const NO_FILL = { autoComplete: "off", "data-1p-ignore": "true", "data-lpignore": "true", "data-bwignore": "true", "data-form-type": "other" } as const;
const MASKED: CSSProperties = { WebkitTextSecurity: "disc" } as CSSProperties;

const INPUT =
  "mt-1 h-7 w-full rounded border border-sol-border bg-sol-bg px-2 font-mono text-xs text-sol-text focus:border-sol-cyan focus:outline-none";

/** A self-hosted tracker's own address and request headers, as typed. */
export type EndpointInput = { base_url: string; headers: Record<string, string> };

export function TokenConnectForm({
  descriptor,
  busy,
  onSubmit,
  onCancel,
  current,
}: {
  descriptor: AppDescriptor;
  busy: boolean;
  /** Resolves true once the connection is stored; the parent closes the form. For an app with its own endpoint the address and headers come third. */
  onSubmit: (token: string, config: Record<string, string>, endpoint?: EndpointInput) => Promise<boolean>;
  onCancel: () => void;
  /** What a stored connection holds, as set / not set. Never the values: a reconnect types them again. */
  current?: { base_url: boolean; headers: boolean };
}) {
  const fields = descriptor.tokenConfig ?? [];
  const endpointSpec = descriptor.endpoint;
  const [values, setValues] = useState<Record<string, string>>({});
  const [token, setToken] = useState("");
  const [shown, setShown] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  // One blank row is always on offer; rows with no name are dropped on submit.
  const [headers, setHeaders] = useState<{ name: string; value: string }[]>([{ name: "", value: "" }]);
  const setHeader = (i: number, part: "name" | "value", text: string) =>
    setHeaders((rows) => rows.map((r, j) => (j === i ? { ...r, [part]: text } : r)));

  // Where the token is made, from the host the person typed (or its default), and the scopes it needs.
  const helpUrl = descriptor.tokenHelp ? tokenCreateUrl(descriptor.tokenHelp.createUrl, fields, { ...values, base_url: baseUrl }) : "";
  // A page on the person's own server has no address until they type it.
  const help = descriptor.tokenHelp && /^https?:\/\//.test(helpUrl) ? { scopes: descriptor.tokenHelp.scopes, url: helpUrl } : null;

  // Defaulted and optional fields may stay empty; the server fills defaults.
  const missing = fields.some((f) => !f.default && !f.optional && !(values[f.key] ?? "").trim());
  // An app connector needs no secret: codecast signs every request it makes.
  const ready = (!!token.trim() || !!descriptor.tokenOptional) && !missing && (!endpointSpec?.required || !!baseUrl.trim());

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    const config = Object.fromEntries(
      Object.entries(values).map(([k, val]) => [k, val.trim()]).filter(([, val]) => val),
    );
    const endpoint: EndpointInput | undefined = endpointSpec
      ? {
          base_url: baseUrl.trim(),
          headers: Object.fromEntries(headers.map((h) => [h.name.trim(), h.value]).filter(([name]) => name)),
        }
      : undefined;
    const stored = await onSubmit(token.trim(), config, endpoint);
    // A stored token has no reason to stay in page memory; a refused one stays
    // so the person can fix a setting without pasting again.
    if (stored) {
      setToken("");
      setHeaders([{ name: "", value: "" }]);
    }
  };

  // The address of a self-hosted tracker, and the request headers of a gateway in front of it.
  const endpointBlock = endpointSpec && (
    <div className="space-y-2" data-endpoint>
      <label className="block">
        <span className="flex items-center gap-1.5 text-mark uppercase tracking-wider text-sol-text-dim">
          {endpointSpec.label ?? "Base URL"}
          {current && <span className="normal-case tracking-normal" data-endpoint-state="base_url">{current.base_url ? "set" : "not set"}</span>}
        </span>
        <input
          type="text"
          name={`cc-${descriptor.id}-base-url`}
          value={baseUrl}
          placeholder={endpointSpec.placeholder}
          onChange={(e) => setBaseUrl(e.target.value)}
          spellCheck={false}
          {...NO_FILL}
          data-base-url-field
          className={INPUT}
        />
      </label>
      {endpointSpec.headers !== false && (
        <div>
          <span className="flex items-center gap-1.5 text-mark uppercase tracking-wider text-sol-text-dim">
            Headers
            {current && <span className="normal-case tracking-normal" data-endpoint-state="headers">{current.headers ? "set" : "not set"}</span>}
            <span className="ml-auto inline-flex items-center gap-1 normal-case tracking-normal" title="Sent with every request to your server, stored encrypted, never shown again.">
              <Lock className="h-3 w-3" aria-hidden />
              encrypted
            </span>
          </span>
          {headers.map((h, i) => (
            <div key={i} className="mt-1 flex items-center gap-1.5" data-header-row>
              <input
                type="text"
                name={`cc-${descriptor.id}-header-name-${i}`}
                value={h.name}
                placeholder="CF-Access-Client-Id"
                aria-label="Header name"
                onChange={(e) => setHeader(i, "name", e.target.value)}
                spellCheck={false}
                autoCapitalize="off"
                {...NO_FILL}
                className="h-7 w-2/5 rounded border border-sol-border bg-sol-bg px-2 font-mono text-xs text-sol-text focus:border-sol-cyan focus:outline-none"
              />
              <input
                type="text"
                name={`cc-${descriptor.id}-header-value-${i}`}
                value={h.value}
                aria-label="Header value"
                onChange={(e) => setHeader(i, "value", e.target.value)}
                spellCheck={false}
                autoCapitalize="off"
                {...NO_FILL}
                data-masked="true"
                style={MASKED}
                className="h-7 min-w-0 flex-1 rounded border border-sol-border bg-sol-bg px-2 font-mono text-xs text-sol-text focus:border-sol-cyan focus:outline-none"
              />
              <button
                type="button"
                aria-label="Remove header"
                onClick={() => setHeaders((rows) => (rows.length > 1 ? rows.filter((_, j) => j !== i) : [{ name: "", value: "" }]))}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-sol-text-dim hover:text-sol-text"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
          <button
            type="button"
            onClick={() => setHeaders((rows) => [...rows, { name: "", value: "" }])}
            className="mt-1 inline-flex items-center gap-1 text-meta text-sol-text-muted hover:text-sol-text"
          >
            <Plus className="h-3 w-3" aria-hidden /> Add header
          </button>
        </div>
      )}
    </div>
  );

  // Where the token is made: a row of its own above the token, or a small link at the token's name.
  const inlineHelp = !!descriptor.tokenHelp?.inline;

  return (
    <form onSubmit={submit} autoComplete="off" className="mt-2 space-y-2 rounded-md bg-sol-bg-highlight/30 px-3 py-2.5">
      {endpointSpec?.first && endpointBlock}
      <div className="grid gap-2 sm:grid-cols-2">
        {fields.map((f) => (
          <label key={f.key} className="block">
            <span className="text-mark uppercase tracking-wider text-sol-text-dim">{f.label}</span>
            <input
              type="text"
              name={`cc-${descriptor.id}-setting-${f.key}`}
              value={values[f.key] ?? ""}
              placeholder={f.placeholder ?? f.default}
              onChange={(e) => setValues((prev) => ({ ...prev, [f.key]: e.target.value }))}
              spellCheck={false}
              {...NO_FILL}
              className={INPUT}
            />
          </label>
        ))}
      </div>
      {!endpointSpec?.first && endpointBlock}
      {help && !inlineHelp && (
        <div className="flex flex-wrap items-center gap-1.5 text-meta" data-token-help>
          <a href={help.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sol-link hover:underline">
            Create {descriptor.tokenLabel?.toLowerCase() ?? "token"} <ExternalLink className="h-3 w-3" aria-hidden />
          </a>
          {help.scopes.map((sc) => (
            <span key={sc} className="rounded bg-sol-bg-alt px-1.5 font-mono text-meta text-sol-text-muted" data-token-scope>{sc}</span>
          ))}
        </div>
      )}
      <label className="block">
        <span className="flex items-center gap-1.5 text-mark uppercase tracking-wider text-sol-text-dim">
          {descriptor.tokenLabel ?? "Token"}
          {descriptor.tokenOptional ? " (optional)" : ""}
          {help && inlineHelp && (
            <a href={help.url} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1 normal-case tracking-normal text-sol-link hover:underline" data-token-help>
              Create {descriptor.tokenLabel ?? "token"} <ExternalLink className="h-3 w-3" aria-hidden />
            </a>
          )}
          <span
            className={`${help && inlineHelp ? "" : "ml-auto "}inline-flex items-center gap-1 normal-case tracking-normal`}
            data-token-note
            title={
              descriptor.tokenOptional && !token.trim()
                ? `With no secret, codecast signs every request it makes to ${descriptor.name}, and the app checks the signature against codecast's published keys.`
                : `Checked with one call to ${descriptor.name} before it is saved, then stored encrypted. Agents act through the backend and never see it.`
            }
          >
            <Lock className="h-3 w-3" aria-hidden />
            {descriptor.tokenOptional && !token.trim() ? "codecast signs every request" : "encrypted"}
          </span>
        </span>
        <span className="relative block">
          <input
            type="text"
            name={`cc-${descriptor.id}-secret`}
            value={token}
            placeholder={descriptor.tokenPlaceholder}
            onChange={(e) => setToken(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            {...NO_FILL}
            data-token-field
            data-masked={shown ? undefined : "true"}
            style={shown ? undefined : MASKED}
            className={`${INPUT} pr-7`}
          />
          <button
            type="button"
            onClick={() => setShown((v) => !v)}
            aria-label={shown ? "Hide" : "Show"}
            aria-pressed={shown}
            className="absolute right-1 top-1/2 mt-0.5 inline-flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-sol-text-dim hover:text-sol-text"
          >
            {shown ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        </span>
      </label>
      <div className="flex items-center gap-3">
        <QuietButton type="submit" disabled={!ready} busy={busy}>
          {busy ? "Checking" : "Connect"}
        </QuietButton>
        <QuietButton onClick={onCancel} disabled={busy} className="border-transparent text-sol-text-muted">
          Cancel
        </QuietButton>
      </div>
    </form>
  );
}
