"use client";
// One secret, opened from the Vault list: its fields masked with reveal and
// copy, a login's live 2FA code, a sign-in's health, its env vars, sites and
// note edited in place, a new value typed into the field it replaces, Ask
// first, previous values with Restore, who used it from which session, and Delete.

import { useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, Fingerprint, Loader2, Lock, X } from "lucide-react";
import { envNameIssue, isExpiring, siteProblem, type EnvNameIssue, type FilePayload, type KeyPayload, type LoginPayload, type SecretMeta, type SecretMetaEdit, type SecretVersionMeta, type SigninPayload } from "@codecast/shared/contracts/secrets";
import { peopleOf } from "@codecast/shared/team/memberKind";
import { useInboxStore } from "../../store/inboxStore";
import { useT } from "../../hooks/useI18n";
import { useAskFirstLock, useSecretHistory, useSwapPending, useSwapValue, useVaultActions, type SecretEvent } from "../../hooks/useSyncSecrets";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { formatRelativeTime, formatFullTimestamp } from "../../lib/conversationFormat";
import { EntityIdPill } from "../EntityIdPill";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { KeyCap } from "../KeyCap";
import { Switch } from "../ui/switch";
import { PERSON_ONLY, useAgentDrivenTab } from "../../lib/agentTabGuard";
import { FieldProblem, KindGlyph, MaskedField, ReplaceButton, RevealButton, Row, ScopeMark, TotpCode, type Replace } from "./parts";
import { KIND } from "../../lib/secretLook";
import { useCopy } from "../../hooks/useCopy";
import { useReveal } from "../../hooks/useReveal";
import { entityRoute } from "@codecast/shared/entities";
import { ShareControl } from "../ShareControl";
import { DeclineRequest, ValueEditor } from "./ValueForm";
import { AccessSection, LockedDetail } from "./AccessSection";
import { askFirstOffLedger, deleteLedger, restoreLedger, rotateLedger, touchIdOffLedger, type LedgerTeam } from "../../lib/secretLedgers";
import { EVENT_TONE, EVENT_VERB, HEALTH, envVars, formatIn, isStub, nameIssue, namesIn, isStaged, secretHealth, splitList, withPendingAskFirst } from "./vaultModel";
import { modernButton } from "../ui/modernLook";
import { teamMembersOf, isAdminOfTeam } from "../../lib/activeTeam";

const FOOTER_ACT = "h-7 rounded-md px-2.5 text-[12px] text-sol-text-dim hover:bg-sol-red/10 hover:text-sol-red";

/** A list of short strings edited in place: chips with ×, and a field that adds on Enter, space or comma. */
function ChipEditor({ items, implied, onChange, problemOf, placeholder, mono = true }: { items: string[]; implied?: string[]; onChange: (next: string[]) => void; problemOf?: (s: string) => string | EnvNameIssue | null; placeholder: string; mono?: boolean }) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | EnvNameIssue | null>(null);
  const [focused, setFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const showImplied = !items.length && !!implied?.length;
  // Beside the vars in use by default, the field stays a quiet slot until it is focused.
  const quiet = showImplied && !focused && !text;
  const add = () => {
    const next = splitList(text).filter((x) => !items.includes(x));
    const bad = next.map((x) => problemOf?.(x)).find(Boolean);
    if (bad) return setProblem(bad);
    if (next.length) onChange([...items, ...next]);
    setText("");
    setProblem(null);
  };
  return (
    <div>
      <div className="flex cursor-text flex-wrap items-center gap-1" onClick={() => inputRef.current?.focus()}>
        {items.map((x) => (
          <span key={x} className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded border border-sol-border bg-sol-bg-alt/60 py-[1px] pl-1.5 pr-0.5 text-meta text-sol-text ${mono ? "font-mono" : ""}`}>
            {/* A long site or variable ends in "…" inside the panel instead of pushing it sideways. */}
            <span className="min-w-0 truncate" title={x}>{x}</span>
            <button type="button" onClick={() => onChange(items.filter((y) => y !== x))} aria-label={`Remove ${x}`} className="shrink-0 rounded p-0.5 text-sol-text-dim hover:text-sol-red">
              <X size={11} />
            </button>
          </span>
        ))}
        {/* The vars injected while none is set: dashed, as the list draws them, since they come from the name. */}
        {showImplied &&
          implied?.map((x) => (
            <span key={x} className="max-w-full truncate rounded border border-dashed border-sol-border/70 px-1.5 py-[1px] font-mono text-meta text-sol-text-muted" title={x} data-vault-env-default>
              {x}
            </span>
          ))}
        <input
          ref={inputRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setProblem(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === "," || (e.key === " " && text.trim())) {
              e.preventDefault();
              add();
            } else if (e.key === "Backspace" && !text && items.length) onChange(items.slice(0, -1));
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            if (text.trim()) add();
          }}
          placeholder={quiet ? undefined : placeholder}
          aria-label={placeholder}
          spellCheck={false}
          // Beside chips the field takes what is left of their line ("Add" needs 3rem), so it wraps under them only when the line is full.
          // Quiet, it has no width at all, so it never opens a blank line under the defaults; a click on the row focuses it.
          className={`${quiet ? "w-0 min-w-0 flex-none p-0" : `${items.length ? "min-w-[3rem]" : "min-w-[7rem]"} flex-1 px-1 py-0.5`} bg-transparent text-[12px] text-sol-text outline-none placeholder:text-sol-text-dim ${mono ? "font-mono" : ""}`}
        />
      </div>
      <FieldProblem issue={problem} />
    </div>
  );
}

/** A list a viewer who does not manage the secret reads: env vars or sites as quiet chips. */
function ReadList({ items }: { items: string[] }) {
  if (!items.length) return <span className="pt-0.5 text-[12px] text-sol-text-dim">None</span>;
  return (
    <span className="flex flex-wrap gap-1 pt-0.5">
      {items.map((x) => (
        <span key={x} className="rounded border border-sol-border/60 px-1.5 py-px font-mono text-meta text-sol-text-muted">{x}</span>
      ))}
    </span>
  );
}

/** Text saved when focus leaves or on ⌘↵, reverted on Esc. */
function InlineText({ value, onSave, placeholder, problemOf, className, multiline, label }: { value: string; onSave: (v: string) => void; placeholder: string; problemOf?: (v: string) => string | null; className: string; multiline?: boolean; label: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? value;
  const problem = draft !== null ? problemOf?.(draft) ?? null : null;
  const commit = () => {
    if (draft !== null && draft !== value && !problem) onSave(draft);
    setDraft(null);
  };
  const props = {
    value: shown,
    "aria-label": label,
    placeholder,
    spellCheck: false,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(e.target.value),
    onBlur: commit,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setDraft(null);
        (e.target as HTMLElement).blur();
      } else if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        (e.target as HTMLElement).blur();
      }
    },
    className: `w-full rounded border bg-transparent outline-none placeholder:text-sol-text-dim focus:bg-sol-bg ${problem ? "border-sol-red/70" : "border-transparent hover:border-sol-border focus:border-sol-yellow"} ${className}`,
  };
  return (
    <div className="min-w-0">
      {multiline ? <textarea rows={Math.min(6, Math.max(1, shown.split("\n").length))} {...props} className={`${props.className} [field-sizing:content]`} /> : <input {...props} />}
      <FieldProblem issue={problem} className="" />
    </div>
  );
}

/** A list's query failed for good: say so, with the way to ask again. */
function NotLoaded({ retry, as: Tag = "div" }: { retry: () => void; as?: "div" | "li" }) {
  return (
    <Tag className="flex items-center gap-2 py-1 text-[12px]" data-vault-not-loaded>
      <span className="text-sol-red">Not loaded</span>
      <button type="button" onClick={retry} className="rounded px-1.5 py-0.5 text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text">
        Retry
      </button>
    </Tag>
  );
}

/** In a line's time slot while what it says waits on the server. */
function Saving() {
  return (
    <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-meta text-sol-text-dim" data-vault-saving>
      <Loader2 size={11} className="animate-spin motion-reduce:animate-none" />
      saving
    </span>
  );
}

/** Placeholder rows in a list's shape, so its height holds while it loads. */
function LoadingRows({ as: Tag = "div" }: { as?: "div" | "li" }) {
  return (
    <>
      {[0, 1, 2].map((i) => (
        <Tag key={i} aria-hidden className="flex h-5 items-center gap-2 py-1" data-vault-loading>
          <span className="size-1.5 shrink-0 rounded-full bg-sol-border" />
          <span className="h-2 w-[40%] rounded bg-sol-border/50" />
        </Tag>
      ))}
    </>
  );
}

function Activity({ row }: { row: SecretMeta }) {
  const { rows: data, error, retry } = useSecretHistory("events", row._id, !isStub(row));
  const me = useInboxStore((s) => s.currentUser?.name ?? "You");
  const askFirstLock = useAskFirstLock(row._id);
  // A staged line lacks the fields only a recorded event has (purpose, session, decision), which read as unset.
  const events = (data === undefined ? [] : withPendingAskFirst(data, askFirstLock, me)) as SecretEvent[];
  return (
    <section className="border-t border-sol-border/50 px-4 pb-4 pt-3" data-vault-activity>
      {/* The count is the one number Activity's lines do not give; its first line is the latest use and its session. */}
      <h3 className="mb-1.5 text-[12px] font-medium text-sol-text-muted">
        Activity{" "}
        {/* A locked row carries no use counts (an admin reads its lines below): no count rather than a wrong one. */}
        {!row.locked && (
          <span className="font-normal tabular-nums text-sol-text-dim" data-vault-use>
            · {!row.use_count && !row.last_used_at ? "never used" : `${row.use_count ?? 0} ${row.use_count === 1 ? "read" : "reads"}`}
          </span>
        )}
      </h3>
      {error && data === undefined ? (
        <NotLoaded retry={retry} />
      ) : data === undefined && !isStub(row) ? (
        <LoadingRows />
      ) : !events.length ? (
        <div className="text-[12px] text-sol-text-dim">Nothing yet</div>
      ) : (
        <ol className="flex flex-col">
          {events.map((e) => {
            // A read's purpose, or an access change's one line of what changed.
            const purpose = e.kind === "read" ? e.purpose : (e as any).detail as string | undefined;
            const decision = e.kind === "approval_requested" ? e.decision_short_id : undefined;
            const detail = !!(purpose || e.conversation_id || decision);
            // The why and the session get a line of their own, so actor, verb and time read whole above them.
            return (
              <li key={e._id} className="flex min-w-0 flex-col py-1 text-[12px]" data-vault-event={e.kind} data-vault-event-pending={isStaged(e) || undefined}>
                <div className="flex min-w-0 items-center gap-2">
                  <span className="size-1.5 shrink-0 rounded-full" style={{ background: EVENT_TONE[e.kind] ? `var(--sol-${EVENT_TONE[e.kind]})` : "var(--sol-text-dim)" }} />
                  <span className="min-w-0 truncate text-sol-text">{e.actor_name ?? "Someone"}</span>
                  <span className="shrink-0 text-sol-text-muted">{EVENT_VERB[e.kind] ?? e.kind}</span>
                  {isStaged(e) ? <Saving /> : <span className="ml-auto shrink-0 tabular-nums text-sol-text-dim" title={formatFullTimestamp(e.at)}>{formatRelativeTime(e.at)}</span>}
                </div>
                {detail ? (
                  <div className="flex min-w-0 items-center gap-2 pl-3.5 text-meta text-sol-text-dim" data-vault-event-detail>
                    {purpose ? <span className="min-w-0 truncate">{purpose}</span> : null}
                    {e.conversation_id ? (
                      <span className="min-w-0 truncate">
                        <EntityIdPill id={e.conversation_id} type="session" label={e.session_title ?? e.session_short_id} wide />
                      </span>
                    ) : null}
                    {decision ? (
                      <span className="min-w-0 truncate">
                        <EntityIdPill id={decision} type="decision" wide />
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/** Values a rotate replaced, kept 7 days: when, by whom, which (fingerprint), how long left, and Restore. */
function Versions({ row, team }: { row: SecretMeta; team: LedgerTeam }) {
  const [open, setOpen] = useState(false);
  const [restoring, setRestoring] = useState<SecretVersionMeta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const swapValue = useSwapValue();
  const saving = useSwapPending(row._id);
  const now = useCoarseNow(60_000);
  const { rows: data, error: loadError, retry } = useSecretHistory("versions", row._id, open);
  const versions = data ?? [];
  const count = row.version_count ?? 0;
  return (
    <>
      <Row label="Previous">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="-ml-1 inline-flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-sol-text-muted hover:text-sol-text"
          data-vault-versions
        >
          <ChevronRight size={12} className={`transition-transform duration-[120ms] ease-out ${open ? "rotate-90" : ""}`} />
          <span className="tabular-nums text-sol-text">{count}</span> kept
        </button>
      </Row>
      {open && (
        <ol className="mb-1 ml-[calc(6.5rem+0.75rem)] flex flex-col" data-vault-version-list>
          {loadError && data === undefined ? (
            <NotLoaded retry={retry} as="li" />
          ) : data === undefined ? (
            <LoadingRows as="li" />
          ) : !versions.length ? (
            <li className="py-1 text-[12px] text-sol-text-dim">None left</li>
          ) : (
            versions.map((v) => (
              <li key={v._id} className="flex flex-col gap-0.5 py-1" data-vault-version={v._id}>
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-sol-text">{v.fingerprint ?? "Earlier value"}</span>
                  {isStaged(v) ? (
                    <Saving />
                  ) : (
                    // One swap at a time: a second press while one is saving would undo the first.
                    <button type="button" onClick={() => (setError(null), setRestoring(v))} disabled={saving} className={`h-6 shrink-0 rounded-md border border-sol-border px-2 text-meta text-sol-text-muted hover:text-sol-text disabled:cursor-default disabled:opacity-40 disabled:hover:text-sol-text-muted ${modernButton({ variant: "outline", size: "xs" })}`} data-vault-restore>
                      Restore
                    </button>
                  )}
                </span>
                {/* The name gives way; when it was replaced and when it goes stay whole. */}
                <span className="flex min-w-0 gap-1 whitespace-nowrap text-meta text-sol-text-dim">
                  <span className="shrink-0" title={formatFullTimestamp(v.rotated_at)}>replaced {formatRelativeTime(v.rotated_at, now)}</span>
                  <span className="min-w-0 truncate">by {v.rotated_by_name ?? "someone"}</span>
                  <span className="shrink-0" title={formatFullTimestamp(v.expires_at)}>· gone {formatIn(v.expires_at, now)}</span>
                </span>
              </li>
            ))
          )}
          {error ? <li className="py-1 text-meta text-sol-red">{error}</li> : null}
        </ol>
      )}
      {restoring && (
        <SwitchReview
          ledger={restoreLedger(row, restoring, team)}
          onClose={() => setRestoring(null)}
          onConfirm={() => {
            const version = restoring;
            setRestoring(null);
            void swapValue(row, { kind: "restored", version }).then(setError);
          }}
        />
      )}
    </>
  );
}

/** Ask first: on is one press; off removes a guard, so it goes through the confirm, and then a passkey when the secret has it on. */
export function AskFirst({ row, team }: { row: SecretMeta; team: LedgerTeam }) {
  const { setAskFirst } = useVaultActions();
  const saving = !!useAskFirstLock(row._id);
  const [reviewing, setReviewing] = useState(false);
  const on = !!row.ask_first;
  // An agent's tab may turn the guard on, never off.
  const agentTab = useAgentDrivenTab();
  const held = on && agentTab ? PERSON_ONLY.askFirstOff : undefined;
  return (
    <Row label="Ask first">
      <span className="flex items-center gap-2 pt-0.5" title={held ?? (on && row.touch_id ? "Turn off with a passkey" : undefined)}>
        <Switch checked={on} onCheckedChange={(next) => (next ? setAskFirst(row._id, true) : setReviewing(true))} disabled={isStub(row) || !!held} aria-label="Ask first" aria-busy={saving || undefined} />
        <span className={`whitespace-nowrap text-[12px] ${on ? "text-sol-cyan" : "text-sol-text-dim"}`} data-vault-ask-first={on ? "on" : "off"}>
          {on ? "On · per session" : "Off"}
        </span>
        {on && !held && row.touch_id && <Fingerprint size={12} className="shrink-0 text-sol-text-dim" aria-label="Turning it off asks for a passkey" data-vault-ask-first-gated />}
        {held && <Lock size={12} className="shrink-0 text-sol-text-dim" aria-label={held} data-vault-held />}
        {saving && <Loader2 size={12} className="shrink-0 animate-spin text-sol-text-dim motion-reduce:animate-none" aria-label="Saving" data-vault-ask-first-saving />}
      </span>
      {reviewing && (
        <SwitchReview
          ledger={askFirstOffLedger(row, team)}
          onClose={() => setReviewing(false)}
          onConfirm={() => {
            setReviewing(false);
            setAskFirst(row._id, false);
          }}
        />
      )}
    </Row>
  );
}

/** Passkey: on is one press; off removes a guard, so it goes through the confirm and then a passkey itself. */
export function TouchId({ row, team }: { row: SecretMeta; team: LedgerTeam }) {
  const { setTouchId } = useVaultActions();
  const saving = !!useAskFirstLock(row._id, "touch_id");
  const [reviewing, setReviewing] = useState(false);
  const on = !!row.touch_id;
  const agentTab = useAgentDrivenTab();
  const held = on && agentTab ? PERSON_ONLY.askFirstOff : undefined;
  return (
    <Row label="Passkey">
      <span className="flex items-center gap-2 pt-0.5" title={held ?? (on ? "Turn off with a passkey" : undefined)}>
        <Switch checked={on} onCheckedChange={(next) => (next ? setTouchId(row._id, true) : setReviewing(true))} disabled={isStub(row) || !!held} aria-label="Passkey" aria-busy={saving || undefined} />
        <span className={`whitespace-nowrap text-[12px] ${on ? "text-sol-cyan" : "text-sol-text-dim"}`} data-vault-touch-id={on ? "on" : "off"}>
          {on ? (row.ask_first ? "Reveal · approve" : "Reveal") : "Off"}
        </span>
        {held && <Lock size={12} className="shrink-0 text-sol-text-dim" aria-label={held} data-vault-held />}
        {saving && <Loader2 size={12} className="shrink-0 animate-spin text-sol-text-dim motion-reduce:animate-none" aria-label="Saving" />}
      </span>
      {reviewing && (
        <SwitchReview
          ledger={touchIdOffLedger(row, team)}
          onClose={() => setReviewing(false)}
          onConfirm={() => {
            setReviewing(false);
            setTouchId(row._id, false);
          }}
        />
      )}
    </Row>
  );
}

/** The value fields for a ready secret, per kind; `replace` goes on the field that holds the value. */
export function VaultFields({ row, replace, inline }: { row: SecretMeta; replace?: Replace; inline?: boolean }) {
  const gated = !!row.touch_id;
  const { payload, seed, load, error, loading } = useReveal(row._id, row.value_updated_at, gated, inline);
  // An agent's tab never fetches a guarded value: a person reveals and copies it.
  const agentTab = useAgentDrivenTab();
  const held = (gated || row.ask_first) && agentTab ? PERSON_ONLY.reveal : undefined;
  const field = <T,>(pick: (p: T) => string | undefined) => async () => {
    const p = await load();
    return p ? pick(p as T) : undefined;
  };
  const p = payload as any;
  let body: ReactNode;
  if (row.kind === "key") {
    body = <MaskedField label="Value" value={p?.value} load={field<KeyPayload>((x) => x.value)} hint={row.fingerprint} replace={replace} held={held} gated={gated} />;
  } else if (row.kind === "login") {
    const login = p as LoginPayload | null;
    // A replace edits the login's lines together, so its editor takes all their rows.
    body = replace?.editor ?? (
      <>
        <MaskedField label="Username" value={login ? login.username ?? "" : undefined} load={field<LoginPayload>((x) => x.username)} plain={!inline} held={held} gated={gated} />
        <MaskedField label="Password" value={login?.password} load={field<LoginPayload>((x) => x.password)} replace={replace} held={held} gated={gated} />
        {/* has_otp is stored with the value; a login saved before it existed says nothing, so it keeps the row until a fetch tells. */}
        {row.has_otp !== false && seed !== null && <TotpCode manual={inline} seed={seed} fetchSeed={field<LoginPayload>((x) => x.totp_seed)} fetching={loading} held={held} gated={gated} />}
      </>
    );
  } else if (row.kind === "file") {
    const file = p as FilePayload | null;
    body = <MaskedField label={file?.filename ?? "Content"} value={file?.content} load={field<FilePayload>((x) => x.content)} multiline replace={replace} held={held} gated={gated} />;
  } else {
    const s = p as SigninPayload | null;
    const exp = row.signin_expires_at;
    const expired = exp !== undefined && exp < Date.now();
    const expiring = exp !== undefined && !expired && isExpiring(exp, Date.now());
    // Expired or about to be, capturing again is the one thing to do, so it sits on the line that says so, in its color.
    const recapture = replace && !replace.editor && (expired || expiring);
    const capturedAt = row.value_updated_at ?? row.created_at;
    const replaceCaptured = replace && !replace.editor && !recapture && <ReplaceButton onClick={replace.start} saving={replace.saving} />;
    // Where and as whom it was captured is in the value, so showing it is a read, behind the same eye as any field.
    const showCaptured = !s && !replace?.editor && <RevealButton label="Show captured details" onClick={() => void load()} disabled={loading} held={held} gated={gated} data-vault-reveal />;
    body = (
      <>
        <Row
          label="Expires"
          actions={
            recapture ? (
              <button type="button" onClick={replace.start} disabled={replace.saving} className={`h-7 whitespace-nowrap rounded-md border px-2.5 text-[12px] disabled:opacity-50 ${expired ? "border-sol-red/50 text-sol-red hover:bg-sol-red/10" : "border-sol-orange/50 text-sol-orange hover:bg-sol-orange/10"} ${modernButton({ variant: "soft", tone: expired ? "red" : "orange", size: "sm" })}`} data-vault-recapture>
                Capture again
              </button>
            ) : undefined
          }
        >
          <span className="text-[12.5px]" style={{ color: exp === undefined ? "var(--sol-text-muted)" : expired ? "var(--sol-red)" : expiring ? "var(--sol-orange)" : "var(--sol-text)" }} title={exp ? formatFullTimestamp(exp) : undefined}>
            {exp === undefined ? "When the browser closes" : expired ? `Expired ${formatRelativeTime(exp)}` : expiring ? formatIn(exp, Date.now()) : formatFullTimestamp(exp)}
          </span>
        </Row>
        <Row
          label="Captured"
          align={replace?.editor ? "input" : undefined}
          actions={replaceCaptured || showCaptured ? <>{replaceCaptured}{showCaptured}</> : undefined}
        >
          {replace?.editor ? (
            replace.editor
          ) : s ? (
            <span className="text-[12.5px] text-sol-text">
              {s.captured_from === "chrome" ? "From Chrome" : "From the agent browser"}
              {s.account_hint ? ` · ${s.account_hint}` : ""}
              <span className="text-sol-text-dim"> · {s.cookies.length} cookies</span>
            </span>
          ) : (
            <span className="text-[12.5px] text-sol-text" title={formatFullTimestamp(capturedAt)}>
              {formatRelativeTime(capturedAt)}
            </span>
          )}
        </Row>
      </>
    );
  }
  return (
    <>
      {body}
      {error ? <div className="py-1 text-meta text-sol-red">{error}</div> : null}
    </>
  );
}

/** The secret's short id, dim; a press copies it, and it goes green, or red when the clipboard refused. */
function ShortIdButton({ id }: { id: string | undefined }) {
  const { state, copy } = useCopy();
  if (!id) return <span className="font-mono text-meta text-sol-text-dim">saving</span>;
  return (
    <button
      type="button"
      onClick={() => void copy(() => id)}
      title={state === "copied" ? "Copied" : state === "failed" ? "Not copied" : "Copy id"}
      className={`rounded px-1 py-0.5 font-mono text-meta transition-colors ${state === "copied" ? "text-sol-green" : state === "failed" ? "text-sol-red" : "text-sol-text-dim hover:bg-sol-bg-alt hover:text-sol-text"}`}
      data-vault-short-id
    >
      {id}
    </button>
  );
}

/** `over` when it covers the list (a narrow page): a back row on top takes the close button's place. */
export function SecretDetail(props: { row: SecretMeta; rows: SecretMeta[]; team: { id: string; name: string } | null; over?: boolean; onClose: () => void }) {
  // A secret the viewer cannot use shows who has it and a way to ask. A team admin also gets its Access (the
  // override, so no secret is left with nobody to manage it) and its activity; never its value or details.
  // An admin of the secret's own team, whatever team is active.
  const admin = useInboxStore((s) => isAdminOfTeam(s, props.row.workspace.startsWith("team:") ? props.row.workspace.slice(5) : null));
  if (!props.row.locked) return <OpenDetail {...props} />;
  return (
    <LockedDetail row={props.row} over={props.over} onClose={props.onClose}>
      {admin ? (
        <>
          <AccessSection row={props.row} />
          <Activity row={props.row} />
        </>
      ) : null}
    </LockedDetail>
  );
}

function OpenDetail({ row, rows, team, over, onClose }: { row: SecretMeta; rows: SecretMeta[]; team: { id: string; name: string } | null; over?: boolean; onClose: () => void }) {
  const t = useT();
  const { updateMeta, remove } = useVaultActions();
  const people = useInboxStore((s) => peopleOf(teamMembersOf(s)).length);
  const now = useCoarseNow(60_000);
  const health = secretHealth(row, now);
  const [rotating, setRotating] = useState(false);
  const swapping = useSwapPending(row._id);
  const [deleting, setDeleting] = useState(false);
  const isTeam = row.workspace.startsWith("team:");
  const taken = useMemo(() => namesIn(rows, row.workspace, row._id), [rows, row.workspace, row._id]);
  // Who may use it but not manage it reads the panel: its value, its use, who has it.
  const manages = (row.role ?? "manage") === "manage";
  const edit = (fields: SecretMetaEdit) => manages && !isStub(row) && updateMeta(row._id, fields);
  const implied = envVars({ ...row, env: [] });
  const ledgerTeam = isTeam ? { name: team && row.team_id === team.id ? team.name : "another team", people } : null;

  return (
    <aside className="flex h-full min-h-0 flex-col border-l border-sol-border/50 bg-sol-bg" data-vault-detail={row.short_id || row._id}>
      {over && (
        <button type="button" onClick={onClose} className="flex h-9 shrink-0 items-center gap-1 border-b border-sol-border/50 px-2.5 text-[12.5px] text-sol-text-muted hover:text-sol-text" data-vault-detail-back>
          <ChevronLeft size={15} />
          {t("All secrets")}
        </button>
      )}
      <header className="flex items-start gap-3 border-b border-sol-border/50 px-4 pb-3 pt-3.5">
        <KindGlyph kind={row.kind} size={16} />
        <div className="min-w-0 flex-1">
          {manages ? (
            <InlineText
              value={row.name}
              label="Name"
              placeholder="name"
              problemOf={(v) => (v === row.name ? null : nameIssue(v.trim(), taken))}
              onSave={(name) => edit({ name: name.trim() })}
              className="-ml-1 px-1 font-mono text-[15px] font-semibold text-sol-text"
            />
          ) : (
            <div className="truncate font-mono text-[15px] font-semibold text-sol-text">{row.name}</div>
          )}
          {/* One line: the short kind label, the scope, the health. The team name gives way first. A sign-in's expiry is its own row below, so it is not said here too. */}
          <div className="mt-0.5 flex min-w-0 flex-nowrap items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-meta text-sol-text-muted" data-vault-detail-meta>
            <span className="shrink-0">{KIND[row.kind].short}</span>
            <span className="shrink-0 text-sol-text-dim">·</span>
            <ScopeMark row={row} teamName={ledgerTeam?.name} className="min-w-0 truncate text-meta" />
            {health && !(row.kind === "signin" && (health === "expired" || health === "expiring")) ? (
              <>
                <span className="shrink-0 text-sol-text-dim">·</span>
                <span className="inline-flex shrink-0 items-center gap-1" style={{ color: `var(--sol-${HEALTH[health].tone})` }} data-vault-health={health}>
                  <span className="size-1.5 rounded-full" style={{ background: "currentColor" }} />
                  {HEALTH[health].label}
                </span>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <ShortIdButton id={row.short_id} />
          {row.short_id && <ShareControl label="secret" path={entityRoute("secret", row.short_id)!} />}
          {!over && (
            <button type="button" onClick={onClose} aria-label="Close" className="inline-flex items-center gap-1 rounded p-1 text-sol-text-dim hover:text-sol-text">
              <span className="hidden sm:inline-flex">
                <KeyCap size="xs">esc</KeyCap>
              </span>
              <X size={15} />
            </button>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto" data-private>
        <section className="px-4 py-2">
          {row.status === "requested" ? (
            <div className="py-1">
              <div className="mb-1.5 text-[12px] text-sol-magenta">Requested{row.requested_by_name ? ` by ${row.requested_by_name}` : ""}{row.request_why ? `: ${row.request_why}` : ""}</div>
              <ValueEditor row={row} mode="fulfill" autoFocus />
            </div>
          ) : isStub(row) ? (
            <div className="py-1.5 text-[12px] text-sol-text-dim">Saving…</div>
          ) : (
            <>
              <VaultFields
                row={row}
                replace={
                  row.status === "ready" && manages
                    ? {
                        start: () => setRotating(true),
                        saving: swapping,
                        editor: rotating ? <ValueEditor row={row} mode="rotate" review={rotateLedger(row, ledgerTeam)} autoFocus onDone={() => setRotating(false)} onCancel={() => setRotating(false)} /> : null,
                      }
                    : undefined
                }
              />
            </>
          )}
        </section>

        <section className="border-t border-sol-border/50 px-4 py-2">
          {row.kind !== "signin" && (
            <Row label="Env vars">
              {manages ? (
                <ChipEditor items={row.env ?? []} implied={implied} onChange={(env) => edit({ env })} problemOf={envNameIssue} placeholder={row.env?.length ? "Add" : "Set your own"} />
              ) : (
                <ReadList items={row.env?.length ? row.env : implied} />
              )}
            </Row>
          )}
          {(row.kind === "login" || row.kind === "signin" || !!row.sites?.length) && (
            <Row label="Sites">
              {manages ? <ChipEditor items={row.sites ?? []} onChange={(sites) => edit({ sites })} problemOf={siteProblem} placeholder={row.sites?.length ? "Add" : "Add a site"} /> : <ReadList items={row.sites ?? []} />}
            </Row>
          )}
          {(manages || row.note) && (
            <Row label="Note">
              {manages ? (
                <InlineText value={row.note ?? ""} label="Note" multiline placeholder="What it is for" onSave={(note) => edit({ note })} className="-ml-1 block min-h-0 resize-none px-1 py-0.5 text-[12.5px] leading-[18px] text-sol-text" />
              ) : (
                <p className="whitespace-pre-wrap pt-0.5 text-[12.5px] leading-[18px] text-sol-text">{row.note}</p>
              )}
            </Row>
          )}
          {row.status === "ready" && manages && <AskFirst row={row} team={ledgerTeam} />}
          {row.status === "ready" && manages && <TouchId row={row} team={ledgerTeam} />}
          {(row.version_count ?? 0) > 0 && manages && <Versions row={row} team={ledgerTeam} />}
        </section>

        {isTeam && <AccessSection row={row} onRotate={() => setRotating(true)} />}

        <Activity row={row} />
      </div>

      <footer className="flex items-center justify-end gap-2 border-t border-sol-border/50 px-4 py-2.5">
        {row.status === "requested" ? (
          <DeclineRequest row={row} onDeclined={onClose} className={FOOTER_ACT} />
        ) : (
          <button type="button" onClick={() => setDeleting(true)} disabled={isStub(row) || !manages} className={`${FOOTER_ACT} disabled:opacity-40`} data-vault-delete>
            Delete
          </button>
        )}
      </footer>
      {deleting && (
        <SwitchReview
          ledger={deleteLedger(row, ledgerTeam)}
          onClose={() => setDeleting(false)}
          onConfirm={() => {
            setDeleting(false);
            remove(row._id);
            onClose();
          }}
        />
      )}
    </aside>
  );
}
