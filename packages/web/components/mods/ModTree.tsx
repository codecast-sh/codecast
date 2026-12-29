// Draws a mod's element tree with codecast's own components (contract:
// shared/contracts/mods.ts, author types: shared/mods/authoring.d.ts). The tree
// is plain data from the sandbox; a handler in it is a { $fn } id, and pressing
// the control sends that id back to the mod's runtime. Nothing the mod sends is
// ever HTML except the Canvas element, which goes through the same sanitizer as
// a cast-canvas block.

import { createContext, memo, useContext, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { DynamicIcon } from "./ModIcon";
import { Button as UIButton } from "../ui/button";
import { Switch } from "../ui/switch";
import { EntityIdPill } from "../EntityIdPill";
import { ModObjectPill } from "./ModObjectPill";
import { isObjectRef } from "../../lib/mods/objects";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { RemoteMediaGate } from "../tools/MarkdownImages";
import { CodeBlock } from "../CodeBlock";
import { ShadowCanvas, type CanvasEvent } from "../HtmlSnippet";
import { sanitizeCanvasHtml } from "../../lib/canvasSanitize";
import { isTrustedAbsoluteImageSrc } from "../../lib/trustedImageOrigins";
import { KeyCap } from "../KeyboardShortcutsHelp";
import { hydrateCharts } from "../../lib/castChart";
import { formatRelativeTime } from "../../lib/conversationFormat";
import { MOD_ELEMENTS, fetchAllows, type ModNode } from "@codecast/shared/contracts/mods";
import { isAppPath } from "../../lib/mods/host";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useMountEffect } from "../../hooks/useMountEffect";

type Fn = { $fn: string };
type Invoke = (fn: string, args: unknown[]) => void;
type Navigate = (path: string) => void;

type FetchGrant = string[] | "*" | undefined;

const Ctx = createContext<{ invoke: Invoke; navigate: Navigate; fetch: FetchGrant }>({ invoke: () => {}, navigate: () => {}, fetch: undefined });

/** A picture's address can carry data out as well as a request can, so one loads by itself only
 *  from codecast's own storage or an origin the mod was granted to fetch from. */
function pictureLoads(src: string, grant: FetchGrant): boolean {
  return isTrustedAbsoluteImageSrc(src) || (URL.canParse(src) && fetchAllows(grant, new URL(src).origin));
}

const KNOWN = new Set<string>([...MOD_ELEMENTS, "Fragment"]);

const TONES: Record<string, string> = {
  default: "var(--sol-text)", muted: "var(--sol-text-muted)", dim: "var(--sol-text-dim)",
  blue: "var(--sol-blue)", green: "var(--sol-green)", yellow: "var(--sol-yellow)", red: "var(--sol-red)",
  magenta: "var(--sol-magenta)", cyan: "var(--sol-cyan)", orange: "var(--sol-orange)", violet: "var(--sol-violet)",
};
const tone = (t: unknown) => (typeof t === "string" ? TONES[t] : undefined);
const soft = (t: unknown, pct = 12) => (tone(t) ? `color-mix(in srgb, ${tone(t)} ${pct}%, transparent)` : undefined);
const surfaceBg = (bg: unknown) => (bg === "card" ? "var(--sol-card)" : bg === "alt" ? "var(--sol-bg-alt)" : bg === "none" ? "transparent" : soft(bg));
/** The hairline every quiet surface in codecast draws (a canvas block, a panel). */
const HAIRLINE = "color-mix(in srgb, var(--sol-border) 40%, transparent)";
const space = (n: unknown) => (typeof n === "number" ? `${n * 4}px` : undefined);
const dim = (v: unknown) => (typeof v === "number" ? `${v}px` : typeof v === "string" ? v : undefined);
const isFn = (v: unknown): v is Fn => !!v && typeof v === "object" && typeof (v as Fn).$fn === "string";
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

const JUSTIFY: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", between: "space-between", around: "space-around" };
const ALIGN: Record<string, string> = { start: "flex-start", center: "center", end: "flex-end", stretch: "stretch", baseline: "baseline" };
const TEXT_SIZE: Record<string, string> = { xs: "11px", sm: "12px", md: "13px", lg: "15px", xl: "18px", "2xl": "24px" };
const WEIGHT: Record<string, number> = { normal: 400, medium: 500, semibold: 600, bold: 700 };

function useHandler(v: unknown): ((...args: unknown[]) => void) | undefined {
  const { invoke } = useContext(Ctx);
  return isFn(v) ? (...args: unknown[]) => invoke(v.$fn, args) : undefined;
}

// A mod's own `style`: the properties that shape a surface (edges, radius,
// spacing, sizes, type, opacity), with every colour drawn from the theme. A
// colour is a --sol-* token, a color-mix of them, or transparent/currentColor,
// so a mod restyles freely and still follows light, dark and every theme. A
// declaration that breaks the rule is dropped, not the whole style.
const STYLE_PROPS = new Set([
  "border", "borderTop", "borderRight", "borderBottom", "borderLeft", "borderColor", "borderWidth", "borderStyle",
  "borderRadius", "outline", "background", "backgroundColor", "color", "opacity", "boxShadow",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "paddingInline", "paddingBlock",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft", "marginInline", "marginBlock", "gap", "rowGap", "columnGap",
  "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "flex", "flexBasis", "flexGrow", "flexShrink", "alignSelf",
  "justifySelf", "gridColumn", "gridRow", "gridTemplateColumns", "overflow", "textAlign", "whiteSpace", "wordBreak",
  "fontSize", "fontWeight", "fontStyle", "fontFamily", "lineHeight", "letterSpacing", "textTransform", "textDecoration", "fontVariantNumeric",
]);
// Words a value may hold besides lengths, numbers and theme variables.
const STYLE_WORDS = new Set([
  "transparent", "currentcolor", "inherit", "initial", "none", "auto", "solid", "dashed", "dotted", "double", "in", "srgb", "oklab",
  "color-mix", "calc", "min", "max", "clamp", "repeat", "minmax", "auto-fit", "auto-fill", "fr", "span", "fit-content", "max-content", "min-content",
  "hidden", "visible", "scroll", "clip", "left", "right", "center", "start", "end", "justify", "nowrap", "normal", "pre", "pre-wrap", "pre-line",
  "break-word", "break-all", "keep-all", "italic", "bold", "bolder", "lighter", "uppercase", "lowercase", "capitalize", "underline", "line-through",
  "tabular-nums", "stretch", "baseline", "inset", "var",
]);
export function modStyle(raw: unknown): CSSProperties {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string | number> = {};
  for (const [key, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!STYLE_PROPS.has(key)) continue;
    if (typeof v === "number" && Number.isFinite(v)) { out[key] = v; continue; }
    if (typeof v !== "string" || v.length > 200) continue;
    const words = v.toLowerCase()
      .replace(/var\(--(sol|font)-[a-z0-9-]+\)/g, " ")
      .replace(/-?\d*\.?\d+(px|em|rem|%|fr|ch|deg|vh|vw)?/g, " ")
      .split(/[\s,()/]+/)
      .filter(Boolean);
    if (words.every((w) => STYLE_WORDS.has(w))) out[key] = v;
  }
  return out as CSSProperties;
}

function layoutStyle(p: Record<string, any>, direction: "row" | "column"): CSSProperties {
  return {
    display: "flex",
    flexDirection: direction,
    gap: space(p.gap),
    padding: space(p.pad),
    paddingInline: space(p.padX),
    paddingBlock: space(p.padY),
    alignItems: ALIGN[p.align] ?? (direction === "row" ? "center" : undefined),
    justifyContent: JUSTIFY[p.justify],
    flexWrap: p.wrap ? "wrap" : undefined,
    flexGrow: p.grow ? 1 : undefined,
    minWidth: 0,
    width: dim(p.width),
    height: dim(p.height),
    maxWidth: dim(p.maxWidth),
    overflow: p.scroll ? "auto" : undefined,
    border: p.border ? `1px solid ${HAIRLINE}` : undefined,
    borderRadius: p.rounded || p.border ? 8 : undefined,
    background: surfaceBg(p.bg),
    color: tone(p.tone),
    cursor: isFn(p.onPress) ? "pointer" : undefined,
    ...modStyle(p.style),
  };
}

function Layout({ p, c, direction }: { p: Record<string, any>; c: ModNode[]; direction: "row" | "column" }) {
  const onPress = useHandler(p.onPress);
  return (
    <div style={layoutStyle(p, direction)} onClick={onPress ? () => onPress() : undefined} title={p.tip ? str(p.tip) : undefined}>
      <Children c={c} />
    </div>
  );
}

function Children({ c }: { c?: ModNode[] }) {
  if (!c?.length) return null;
  return <>{c.map((n, i) => <Node key={keyOf(n, i)} n={n} />)}</>;
}

function keyOf(n: ModNode, i: number): string {
  if (n && typeof n === "object" && n.p && (typeof n.p.key === "string" || typeof n.p.key === "number")) return String(n.p.key);
  return String(i);
}

/**
 * A Card. As the whole of a framed surface (a fence) it is the frame's panel:
 * the frame draws the border and carries its title and actions in its header,
 * so the card keeps only its subtitle and body.
 */
function Card({ p, c, panel }: { p: Record<string, any>; c: ModNode[]; panel?: boolean }) {
  const accent = tone(p.tone);
  const onPress = useHandler(p.onPress);
  const title = panel ? null : p.title;
  const actions = panel ? null : p.actions;
  const hasHead = title || p.subtitle || actions;
  return (
    <section
      onClick={onPress ? () => onPress() : undefined}
      className={panel ? "min-w-0" : "rounded-lg border min-w-0"}
      // Quiet by default, the way a canvas block sits in a message: the
      // alternate surface and a hairline, tinted when the card has a tone.
      style={panel ? { cursor: onPress ? "pointer" : undefined } : {
        borderColor: accent ? `color-mix(in srgb, ${accent} 30%, transparent)` : HAIRLINE,
        background: p.bg !== undefined ? surfaceBg(p.bg) : accent ? `color-mix(in srgb, ${accent} 6%, var(--sol-bg-alt))` : "var(--sol-bg-alt)",
        cursor: onPress ? "pointer" : undefined,
        width: dim(p.width),
        ...modStyle(p.style),
      }}
    >
      {hasHead ? (
        <header className="flex items-center gap-2 px-3.5 pt-3 pb-1">
          <div className="min-w-0 flex-1">
            {title ? <div className="text-[13px] font-semibold text-sol-text truncate">{str(title)}</div> : null}
            {p.subtitle ? <div className="text-meta text-sol-text-dim truncate">{str(p.subtitle)}</div> : null}
          </div>
          {actions ? <Node n={actions as ModNode} /> : null}
        </header>
      ) : null}
      {/* Only a card with a header narrows its body's top: an undefined
          paddingTop would still clear the shorthand's top side. */}
      <div style={{ ...layoutStyle({ gap: 2, ...p, pad: p.pad ?? 3.5 }, "column"), border: undefined, background: undefined, color: undefined, cursor: undefined, width: undefined, ...(hasHead ? { paddingTop: space(1.5) } : {}) }}>
        <Children c={c} />
      </div>
    </section>
  );
}

function Text({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const lines = typeof p.lines === "number" ? p.lines : undefined;
  return (
    <span
      title={p.tip ? str(p.tip) : undefined}
      className={p.mono ? "font-mono" : undefined}
      style={{
        color: tone(p.tone),
        fontSize: TEXT_SIZE[p.size] ?? undefined,
        fontWeight: WEIGHT[p.weight],
        fontStyle: p.italic ? "italic" : undefined,
        textAlign: p.align,
        flexGrow: p.grow ? 1 : undefined,
        minWidth: 0,
        ...(p.truncate ? { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", display: "block" } : {}),
        ...(lines ? { display: "-webkit-box", WebkitLineClamp: lines, WebkitBoxOrient: "vertical", overflow: "hidden" } : {}),
        ...modStyle(p.style),
      }}
    >
      <Children c={c} />
    </span>
  );
}

function Heading({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const size = p.level === 1 ? "20px" : p.level === 3 ? "13px" : "16px";
  return <div style={{ fontSize: size, fontWeight: 650, color: tone(p.tone) ?? "var(--sol-text)", letterSpacing: "-0.01em", ...modStyle(p.style) }}><Children c={c} /></div>;
}

function ModButton({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const onPress = useHandler(p.onPress);
  const [busy, setBusy] = useState(false);
  // The press's busy beat ends on a timer; an unmounted button cancels it.
  const busyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useMountEffect(() => () => { if (busyTimer.current) clearTimeout(busyTimer.current); });
  // Quiet unless asked: a mod's controls sit beside text the way a canvas
  // block's header controls do. Only primary and danger fill.
  const variant = p.variant === "primary" ? "default" : p.variant === "danger" ? "destructive" : "ghost";
  const quiet = p.variant !== "primary" && p.variant !== "danger" && p.variant !== "ghost";
  return (
    <UIButton
      variant={variant as any}
      size={p.size === "md" ? "default" : "sm"}
      className={quiet ? "border border-[color-mix(in_srgb,var(--sol-border)_40%,transparent)] text-sol-text-muted hover:text-sol-text" : undefined}
      disabled={!!p.disabled || busy}
      title={p.tip ? str(p.tip) : undefined}
      onClick={async (ev) => {
        ev.stopPropagation();
        if (!onPress) return;
        setBusy(true);
        try { onPress(); } finally { busyTimer.current = setTimeout(() => setBusy(false), 250); }
      }}
    >
      {p.icon ? <DynamicIcon name={p.icon as any} /> : null}
      {p.label ? str(p.label) : <Children c={c} />}
    </UIButton>
  );
}

/** A field the mod controls: local while typing, its value prop wins whenever the mod sends a new one. */
function Field({ p, multiline }: { p: Record<string, any>; multiline?: boolean }) {
  const [value, setValue] = useState(str(p.value));
  // While the person types, the mod's echoes of earlier keystrokes would
  // overwrite newer ones: its value wins only when the field is not in use.
  const focused = useRef(false);
  useWatchEffect(() => { if (!focused.current) setValue(str(p.value)); }, [p.value]);
  const onChange = useHandler(p.onChange);
  const onSubmit = useHandler(p.onSubmit);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const change = (v: string) => {
    setValue(v);
    if (!onChange) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => onChange(v), 180);
  };
  const cls = `w-full rounded-md border border-sol-border bg-sol-bg px-2.5 py-1.5 text-[13px] text-sol-text outline-none focus:border-sol-blue ${p.mono ? "font-mono" : ""}`;
  if (multiline) {
    return (
      <textarea
        className={cls}
        rows={typeof p.rows === "number" ? p.rows : 4}
        value={value}
        placeholder={str(p.placeholder)}
        onChange={(e) => change(e.target.value)}
        onFocus={() => { focused.current = true; }}
        onBlur={() => { focused.current = false; }}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && onSubmit) { e.preventDefault(); onSubmit(value); } }}
      />
    );
  }
  return (
    <input
      className={cls}
      style={{ width: dim(p.width) }}
      value={value}
      autoFocus={!!p.autoFocus}
      placeholder={str(p.placeholder)}
      onChange={(e) => change(e.target.value)}
      onFocus={() => { focused.current = true; }}
      onBlur={() => { focused.current = false; }}
      onKeyDown={(e) => { if (e.key === "Enter" && onSubmit) { e.preventDefault(); onSubmit(value); } }}
    />
  );
}

function Select({ p }: { p: Record<string, any> }) {
  const onChange = useHandler(p.onChange);
  const options = (Array.isArray(p.options) ? p.options : []).map((o: any) => (typeof o === "string" ? { value: o, label: o } : { value: str(o?.value), label: str(o?.label ?? o?.value) }));
  return (
    <select
      className="rounded-md border border-sol-border bg-sol-bg px-2 py-1.5 text-[13px] text-sol-text outline-none focus:border-sol-blue"
      value={str(p.value)}
      onChange={(e) => onChange?.(e.target.value)}
    >
      {p.placeholder ? <option value="" disabled>{str(p.placeholder)}</option> : null}
      {options.map((o: { value: string; label: string }) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
}

function Toggle({ p }: { p: Record<string, any> }) {
  const onChange = useHandler(p.onChange);
  const [on, setOn] = useState(!!p.value);
  useWatchEffect(() => setOn(!!p.value), [p.value]);
  return (
    <label className="inline-flex items-center gap-2 text-[13px] text-sol-text cursor-pointer">
      <Switch checked={on} onCheckedChange={(v: boolean) => { setOn(v); onChange?.(v); }} />
      {p.label ? str(p.label) : null}
    </label>
  );
}

function Badge({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const t = tone(p.tone) ?? "var(--sol-text-muted)";
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-[1px] text-meta font-medium whitespace-nowrap"
      style={{ color: t, background: `color-mix(in srgb, ${t} 14%, transparent)` }}
    >
      {p.dot ? <span className="inline-block size-1.5 rounded-full" style={{ background: t }} /> : null}
      <Children c={c} />
    </span>
  );
}

/** A reference pill sized for UI, not prose: the pill sizes itself to 1em of whatever surrounds it. */
function Ref({ id, label }: { id: string; label?: string }) {
  if (!id) return null;
  if (isObjectRef(id)) return <span className="inline-flex min-w-0 text-[13px] leading-snug"><ModObjectPill shortId={id} /></span>;
  return <span className="inline-flex min-w-0 text-[13px] leading-snug"><EntityIdPill shortId={id} label={label} fallback={<span className="font-mono text-[12px] text-sol-text-muted">{label ?? id}</span>} /></span>;
}

function TimeText({ at, format }: { at: unknown; format?: string }) {
  const ms = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const text = format === "time" ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : format === "date" ? d.toLocaleDateString([], { month: "short", day: "numeric" })
    : format === "datetime" ? d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : formatRelativeTime(ms);
  return <time dateTime={d.toISOString()} title={d.toLocaleString()} className="text-sol-text-dim tabular-nums">{text}</time>;
}

function Cell({ value, as }: { value: unknown; as?: string }) {
  if (value === undefined || value === null || value === "") return <span className="text-sol-text-dim">—</span>;
  switch (as) {
    case "ref": return <Ref id={str(value)} />;
    case "time": return <TimeText at={value} />;
    case "badge": return <Badge p={{}} c={[str(value)]} />;
    case "number": return <span className="tabular-nums">{typeof value === "number" ? value.toLocaleString() : str(value)}</span>;
    case "mono": return <span className="block max-w-[420px] truncate font-mono text-[12px]" title={str(value)}>{str(value)}</span>;
    case "markdown": return <MarkdownRenderer content={str(value)} />;
    default:
      if (value && typeof value === "object" && "t" in (value as object)) return <Node n={value as ModNode} />;
      {
        // A table cell sizes to its content, so the cap sits on the text itself; that is what lets it end in "…".
        const text = typeof value === "object" ? JSON.stringify(value) : str(value);
        return <span className="block max-w-[420px] truncate" title={text}>{text}</span>;
      }
  }
}

function Table({ p }: { p: Record<string, any> }) {
  const onRowPress = useHandler(p.onRowPress);
  const columns: { key: string; label?: string; width?: number | string; align?: string; as?: string }[] = (Array.isArray(p.columns) ? p.columns : []).filter((c: any) => c && typeof c.key === "string");
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const rows: Record<string, unknown>[] = useMemo(() => {
    const list = (Array.isArray(p.rows) ? p.rows : []).filter((r: unknown) => r && typeof r === "object");
    if (sort) list.sort((a, b) => ((a[sort.key] as any) > (b[sort.key] as any) ? 1 : (a[sort.key] as any) < (b[sort.key] as any) ? -1 : 0) * sort.dir);
    return list;
  }, [p.rows, sort]);
  if (!rows.length) return <div className="py-4 text-center text-[12.5px] text-sol-text-dim">{str(p.empty ?? "Nothing here")}</div>;
  const pad = p.dense ? "py-1" : "py-1.5";
  return (
    <div style={{ maxHeight: dim(p.maxHeight), overflow: p.maxHeight ? "auto" : undefined }} className="min-w-0 overflow-x-auto">
      <table className="w-full text-[12.5px] border-collapse">
        <thead>
          <tr className="text-sol-text-dim text-mark uppercase tracking-wide">
            {columns.map((col) => (
              <th
                key={col.key}
                className={`${pad} px-2 font-medium border-b border-sol-border ${p.sortable !== false ? "cursor-pointer select-none hover:text-sol-text" : ""}`}
                style={{ textAlign: (col.align as any) ?? "left", width: dim(col.width) }}
                onClick={() => p.sortable !== false && setSort((s) => (s?.key === col.key ? { key: col.key, dir: (s.dir * -1) as 1 | -1 } : { key: col.key, dir: 1 }))}
              >
                {col.label ?? col.key}{sort?.key === col.key ? (sort.dir === 1 ? " ↑" : " ↓") : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr
              key={str(row._id ?? row.id ?? i)}
              onClick={onRowPress ? () => onRowPress(row) : undefined}
              className={`border-b border-[color-mix(in_srgb,var(--sol-border)_55%,transparent)] last:border-0 ${onRowPress ? "cursor-pointer hover:bg-[color-mix(in_srgb,var(--sol-blue)_6%,transparent)]" : ""}`}
            >
              {columns.map((col) => (
                <td key={col.key} className={`${pad} px-2 text-sol-text align-middle max-w-[420px]`} style={{ textAlign: (col.align as any) ?? "left" }}>
                  <Cell value={row[col.key]} as={col.as} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Tabs({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const tabs = (c ?? []).filter((n): n is Exclude<ModNode, string | number | null> => !!n && typeof n === "object" && n.t === "Tab");
  const [local, setLocal] = useState<string | undefined>(undefined);
  const onChange = useHandler(p.onChange);
  const active = str(p.value ?? local ?? tabs[0]?.p?.id);
  return (
    <div className="min-w-0">
      <div className="flex gap-1 border-b border-sol-border mb-3 overflow-x-auto">
        {tabs.map((t) => {
          const id = str(t.p?.id);
          const on = id === active;
          return (
            <button
              key={id}
              onClick={() => { setLocal(id); onChange?.(id); }}
              className={`px-3 py-1.5 -mb-px text-[12.5px] border-b-2 whitespace-nowrap transition-colors ${on ? "border-sol-blue text-sol-text" : "border-transparent text-sol-text-muted hover:text-sol-text"}`}
            >
              {str(t.p?.label ?? id)}
              {typeof t.p?.count === "number" ? <span className="ml-1.5 text-meta text-sol-text-dim tabular-nums">{t.p.count as number}</span> : null}
            </button>
          );
        })}
      </div>
      {tabs.filter((t) => str(t.p?.id) === active).map((t) => <div key={str(t.p?.id)} style={layoutStyle({ gap: 3 }, "column")}><Children c={t.c} /></div>)}
    </div>
  );
}

function Chart({ p }: { p: Record<string, any> }) {
  const ref = useRef<HTMLDivElement>(null);
  const spec = useMemo(() => JSON.stringify(p.spec ?? {}), [p.spec]);
  useWatchEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.innerHTML = "";
    const inner = document.createElement("div");
    inner.className = "cast-chart";
    inner.setAttribute("data-spec", spec);
    el.appendChild(inner);
    void hydrateCharts(el, el.clientWidth || 600);
  }, [spec]);
  return <div ref={ref} className="min-w-0 text-sol-text" style={{ minHeight: dim(p.height) ?? 120 }} />;
}

function Sparkline({ p }: { p: Record<string, any> }) {
  const values: number[] = Array.isArray(p.values) ? p.values.filter((v: unknown) => typeof v === "number") : [];
  const w = typeof p.width === "number" ? p.width : 96, h = typeof p.height === "number" ? p.height : 24;
  if (values.length < 2) return <svg width={w} height={h} />;
  const min = Math.min(...values), max = Math.max(...values), span = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * (w - 2) + 1},${h - 1 - ((v - min) / span) * (h - 2)}`).join(" ");
  const color = tone(p.tone) ?? "var(--sol-blue)";
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ overflow: "visible" }}>
      <polyline points={`1,${h - 1} ${pts} ${w - 1},${h - 1}`} fill={`color-mix(in srgb, ${color} 14%, transparent)`} stroke="none" />
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function Stat({ p }: { p: Record<string, any> }) {
  const t = tone(p.tone);
  return (
    <div className="rounded-lg border border-sol-border px-3.5 py-3 min-w-0" style={{ background: t ? `linear-gradient(160deg, color-mix(in srgb, ${t} 10%, var(--sol-card)), var(--sol-card) 70%)` : "var(--sol-card)" }} title={p.hint ? str(p.hint) : undefined}>
      <div className="text-mark uppercase tracking-wide text-sol-text-dim truncate">{str(p.label)}</div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="text-[24px] font-semibold tabular-nums leading-none" style={{ color: t ?? "var(--sol-text)" }}>{typeof p.value === "number" ? p.value.toLocaleString() : str(p.value)}</span>
        {p.delta ? <span className="text-meta text-sol-text-muted tabular-nums">{str(p.delta)}</span> : null}
      </div>
    </div>
  );
}

function Item({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const onPress = useHandler(p.onPress);
  return (
    <div
      onClick={onPress ? () => onPress() : undefined}
      className={`flex items-center gap-2.5 px-2 py-1.5 rounded-md min-w-0 ${onPress ? "cursor-pointer hover:bg-[color-mix(in_srgb,var(--sol-blue)_7%,transparent)]" : ""}`}
    >
      {p.icon ? <DynamicIcon name={p.icon as any} size={15} style={{ color: tone(p.tone) ?? "var(--sol-text-dim)", flexShrink: 0 }} /> : null}
      <div className="min-w-0 flex-1">
        {p.title ? <div className="text-[13px] text-sol-text truncate">{str(p.title)}</div> : null}
        {p.subtitle ? <div className="text-meta text-sol-text-dim truncate">{str(p.subtitle)}</div> : null}
        <Children c={c} />
      </div>
      {p.trailing ? <div className="shrink-0"><Node n={p.trailing as ModNode} /></div> : null}
    </div>
  );
}

function ModLink({ p, c }: { p: Record<string, any>; c: ModNode[] }) {
  const { navigate } = useContext(Ctx);
  const href = str(p.href);
  const internal = isAppPath(href);
  const external = /^https?:\/\//.test(href);
  if (!internal && !external) return <Children c={c} />;
  return (
    <a
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noopener noreferrer" : undefined}
      onClick={internal ? (e) => { e.preventDefault(); navigate(href); } : undefined}
      style={{ color: tone(p.tone) ?? "var(--sol-blue)" }}
      className="no-underline hover:underline decoration-current/40 underline-offset-2"
    >
      <Children c={c} />
    </a>
  );
}

function Avatar({ p }: { p: Record<string, any> }) {
  const { fetch } = useContext(Ctx);
  const size = typeof p.size === "number" ? p.size : 22;
  const src = str(p.src);
  // Profile photo URLs expire (LinkedIn's do within weeks): one that no longer
  // loads falls back to the initials rather than a broken image.
  const [failed, setFailed] = useState<string | null>(null);
  const initials = str(p.name).split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  if (/^https:\/\//.test(src) && failed !== src && pictureLoads(src, fetch)) return <img src={src} alt={str(p.name)} width={size} height={size} onError={() => setFailed(src)} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  return <span className="inline-flex shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--sol-text)_9%,transparent)] text-sol-text-muted font-medium" style={{ width: size, height: size, fontSize: size * 0.42 }}>{initials || "?"}</span>;
}

/** A picture from an origin the mod was not granted waits for the reader's click, as one in a message does. */
function Picture({ p }: { p: Record<string, any> }) {
  const { fetch } = useContext(Ctx);
  const src = str(p.src);
  const [allowed, setAllowed] = useState<string | null>(null);
  if (!/^(https:|data:image\/)/.test(src)) return null;
  if (allowed !== src && !pictureLoads(src, fetch)) return <RemoteMediaGate src={src} kind="image" onLoad={() => setAllowed(src)} />;
  return <img src={src} alt={str(p.alt)} style={{ width: dim(p.width), height: dim(p.height), borderRadius: p.rounded ? 8 : undefined, maxWidth: "100%" }} />;
}

/**
 * The mod's own HTML, sanitized and themed like a cast-canvas block, inside
 * the surface rather than in a frame of its own. An element marked
 * `data-press="name"` calls `on.name` with its other data-* values; an input
 * or select marked `data-change="name"` calls it with its value too.
 */
function ModCanvas({ p }: { p: Record<string, any> }) {
  const { invoke } = useContext(Ctx);
  const html = useMemo(() => sanitizeCanvasHtml(str(p.html)), [p.html]);
  const on = (p.on ?? {}) as Record<string, unknown>;
  const onEvent = (e: CanvasEvent) => {
    const handler = on[e.name];
    if (isFn(handler)) invoke(handler.$fn, [e.kind === "change" ? { value: e.value, ...e.data } : e.data]);
  };
  return <div style={{ minHeight: dim(p.height) }}><ShadowCanvas html={html} onEvent={onEvent} /></div>;
}

function Unknown({ t }: { t: string }) {
  return <span className="rounded bg-[color-mix(in_srgb,var(--sol-red)_12%,transparent)] px-1.5 py-0.5 font-mono text-meta text-sol-red">unknown element {"<"}{t}{">"}</span>;
}

const Node = memo(function Node({ n }: { n: ModNode }): ReactNode {
  if (n === null || n === undefined) return null;
  if (typeof n === "string" || typeof n === "number") return <>{n}</>;
  if (typeof n !== "object" || typeof n.t !== "string") return null;
  const p = (n.p ?? {}) as Record<string, any>;
  const c = n.c ?? [];
  if (!KNOWN.has(n.t)) return <Unknown t={n.t} />;
  switch (n.t) {
    case "Fragment": return <Children c={c} />;
    case "Box": return <Layout p={p} c={c} direction={p.direction === "row" ? "row" : "column"} />;
    case "Row": return <Layout p={p} c={c} direction="row" />;
    case "Column": return <Layout p={p} c={c} direction="column" />;
    case "Grid": {
      const cols = typeof p.columns === "number" ? `repeat(${p.columns}, minmax(0, 1fr))` : typeof p.columns === "string" ? p.columns : `repeat(auto-fit, minmax(${p.min ?? 180}px, 1fr))`;
      return <div style={{ display: "grid", gridTemplateColumns: cols, gap: space(p.gap ?? 3), padding: space(p.pad), minWidth: 0, ...modStyle(p.style) }}><Children c={c} /></div>;
    }
    case "Card": return <Card p={p} c={c} />;
    case "Text": return <Text p={p} c={c} />;
    case "Heading": return <Heading p={p} c={c} />;
    case "Button": return <ModButton p={p} c={c} />;
    case "Input": return <Field p={p} />;
    case "TextArea": return <Field p={p} multiline />;
    case "Select": return <Select p={p} />;
    case "Toggle": return <Toggle p={p} />;
    case "Table": return <Table p={p} />;
    case "Tabs": return <Tabs p={p} c={c} />;
    case "Tab": return <Children c={c} />;
    case "Badge": return <Badge p={p} c={c} />;
    case "Ref": return <Ref id={str(p.id)} label={p.label ? str(p.label) : undefined} />;
    case "Chart": return <Chart p={p} />;
    case "Markdown": return <div className={`min-w-0 ${p.size === "sm" ? "text-[12.5px]" : "text-[13px]"}`}><MarkdownRenderer content={str(p.text)} /></div>;
    case "Canvas": return <ModCanvas p={p} />;
    case "Code": return <div style={{ maxHeight: dim(p.maxHeight), overflow: p.maxHeight ? "auto" : undefined }}><CodeBlock code={str(p.code)} language={p.lang ? str(p.lang) : undefined} /></div>;
    case "Progress": {
      const max = typeof p.max === "number" && p.max > 0 ? p.max : 100;
      const pct = Math.max(0, Math.min(100, ((typeof p.value === "number" ? p.value : 0) / max) * 100));
      return (
        <div className="min-w-0">
          {p.label ? <div className="mb-1 flex justify-between text-meta text-sol-text-muted"><span>{str(p.label)}</span><span className="tabular-nums">{Math.round(pct)}%</span></div> : null}
          <div className="h-1.5 rounded-full bg-sol-bg-alt overflow-hidden"><div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${pct}%`, background: tone(p.tone) ?? "var(--sol-blue)" }} /></div>
        </div>
      );
    }
    case "Divider": return p.label
      ? <div className="flex items-center gap-2 text-mark uppercase tracking-wide text-sol-text-dim"><span className="h-px flex-1 bg-sol-border" />{str(p.label)}<span className="h-px flex-1 bg-sol-border" /></div>
      : <hr className="border-0 h-px bg-sol-border my-1" />;
    case "Spacer": return <div style={{ flexGrow: p.size === undefined ? 1 : undefined, height: space(p.size), width: space(p.size) }} />;
    case "Icon": return <DynamicIcon name={str(p.name) as any} size={typeof p.size === "number" ? p.size : 15} style={{ color: tone(p.tone), flexShrink: 0 }} />;
    case "Link": return <ModLink p={p} c={c} />;
    case "Image": return <Picture p={p} />;
    case "Kbd": return <span className="inline-flex gap-0.5">{str(p.keys).split("+").map((k) => <KeyCap key={k}>{k}</KeyCap>)}</span>;
    case "Stat": return <Stat p={p} />;
    case "Empty": return (
      <div className="flex flex-col items-center justify-center gap-1.5 py-8 text-center">
        {p.icon ? <DynamicIcon name={str(p.icon) as any} size={20} className="text-sol-text-dim" /> : null}
        <div className="text-[13px] text-sol-text-muted">{str(p.title)}</div>
        {p.hint ? <div className="text-[12px] text-sol-text-dim max-w-[340px]">{str(p.hint)}</div> : null}
      </div>
    );
    // A divided list's rows meet at straight rules: an item's rounded hover
    // shape would bend the rule at both ends.
    case "List": return <div className={`flex flex-col min-w-0 ${p.divided ? "divide-y divide-[color-mix(in_srgb,var(--sol-border)_70%,transparent)] [&>*]:rounded-none" : ""}`}><Children c={c} /></div>;
    case "Item": return <Item p={p} c={c} />;
    case "Time": return <TimeText at={p.at} format={p.format} />;
    case "Avatar": return <Avatar p={p} />;
    case "Sparkline": return <Sparkline p={p} />;
    default: return <Unknown t={n.t} />;
  }
});

/** The Card a framed surface's tree is, when it is one: it becomes the frame's panel. */
export function rootCard(tree: ModNode | undefined): { t: string; p?: Record<string, unknown>; c?: ModNode[] } | null {
  return tree && typeof tree === "object" && tree.t === "Card" ? tree : null;
}

export function ModTree({ tree, invoke, navigate, framed, fetch }: { tree: ModNode | undefined; invoke: Invoke; navigate: Navigate; framed?: boolean; /** The mod's fetch grant: the origins its pictures load from without a click. */ fetch?: FetchGrant }) {
  const value = useMemo(() => ({ invoke, navigate, fetch }), [invoke, navigate, fetch]);
  if (tree === undefined) return null;
  const card = framed ? rootCard(tree) : null;
  return (
    <Ctx.Provider value={value}>
      {card ? <Card p={(card.p ?? {}) as Record<string, any>} c={card.c ?? []} panel /> : <Node n={tree} />}
    </Ctx.Provider>
  );
}
