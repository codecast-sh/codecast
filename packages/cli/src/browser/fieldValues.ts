/**
 * What the page's form fields hold, and which of it must stay out of output.
 *
 * Every verb that prints page content (snapshot, diff, get, read, eval, a
 * failure block) and every screenshot goes through here, because a value typed
 * into a card form otherwise lands in the transcript. One read covers every
 * document of the tab: the top page, frames in its renderer, and cross-origin
 * frames at any depth through their own sessions (oopif.ts). A payment form is
 * nearly always such a frame, and script in the top page cannot see into it.
 *
 * A field is sensitive by what it declares: a password input, an autocomplete
 * token for a password, one-time code or card detail, or a name or id made of
 * those words. Inside a payment provider's frame every field is.
 *
 * It fails closed. A frame that could not be read leaves its values unknown,
 * and redaction.ts hides a field value it cannot account for.
 *
 * The script runs in an isolated world, whose DOM prototypes the page cannot
 * patch.
 */

import { readRecording, type Recording } from "./observe.js";
import { hideChoice } from "./dropdownChoice.js";
import { HALF_TYPED } from "./dateParts.js";
import { fmt } from "../colors.js";
import { screenshot, type ShotOptions } from "./actions.js";
import type { CdpClient } from "./cdp.js";
import type { PageSession } from "./instance.js";
import { tabFrames, type TabFrame } from "./oopif.js";
import { connectToTab, type PageCtx } from "./pageEval.js";
import { SENSITIVE_FIELD_SOURCE } from "./sensitiveField.js";
import { FIELD_VALUE_MAX, hideUrlFields, mergeFieldValues, NO_FIELDS, sweepFieldValues, UNREAD_FIELDS, type FieldValues } from "./redaction.js";

/** Every form field of one document, open shadow roots included. */
const FIELDS_SOURCE = `
  const skip = ["checkbox", "radio", "submit", "button", "hidden", "file", "image", "reset", "range", "color"];
  const fields = () => {
    const out = [], roots = [document];
    for (let i = 0; i < roots.length && i < 500; i++) {
      for (const el of roots[i].querySelectorAll("*")) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (/^(input|textarea|select)$/i.test(el.tagName) ? !skip.includes(String(el.type).toLowerCase()) : el.isContentEditable || /^(textbox|searchbox|combobox|spinbutton)$/.test(el.getAttribute("role") || "")) out.push(el);
      }
    }
    return out;
  };`;

const READ_SOURCE = `(() => {${SENSITIVE_FIELD_SOURCE}${FIELDS_SOURCE}
  const secret = [], choices = [], framed = [], open = [], dates = { open: [], hidden: [] };
  const payment = paymentFrame();
  let present = payment;
  for (const el of fields()) {
    const native = /^(input|textarea|select)$/i.test(el.tagName);
    const declared = native && sensitive(el);
    if (declared) present = true;
    if (el.tagName === "SELECT" && el.value && (declared || payment)) {
      const name = (o) => String(o.label || o.text).trim().slice(0, 300);
      const value = (o) => String(o.value).slice(0, 300), all = [...el.options].slice(0, 500);
      choices.push({ names: [el.name, el.id].map(String).filter(Boolean), chosen: [...el.selectedOptions].flatMap((o) => [name(o), value(o)]).filter(Boolean), options: all.map(name), values: all.map(value) });
      continue;
    }
    if (native && /^(date|time|month|week|datetime-local)$/.test(el.type)) {
      const held = el.value || (el.validity.badInput ? ${JSON.stringify(HALF_TYPED)} : "");
      if (held) dates[declared || payment ? "hidden" : "open"].push(held);
    }
    const texts = !native ? [el.innerText, el.getAttribute("aria-valuetext"), el.getAttribute("aria-valuenow")]
      : el.tagName === "SELECT" ? [...el.selectedOptions].map((o) => o.label || o.text) : [el.value];
    // A select on its placeholder ("Month") holds nothing.
    const to = el.tagName === "SELECT" && !el.value ? open : declared ? secret : native && payment ? framed : open;
    for (const t of texts) if (t) to.push(String(t).slice(0, ${FIELD_VALUE_MAX}));
  }
  return { secret, choices, framed, open, dates, present };
})()`;

/** How long one frame may take to answer; a frame that does not is unread. */
const FRAME_TIMEOUT_MS = 4000;

type Tab = { conn: CdpClient; sessionId: string };

/** Run `expression` in an isolated world of every document of the tab. `missed` when any gave no answer. */
async function inEveryFrame<T>(tab: Tab, expression: string): Promise<{ values: T[]; missed: boolean }> {
  const run = async (f: TabFrame<{ id: string }>): Promise<T> => {
    const { executionContextId } = await tab.conn.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld", { frameId: f.frame.id, worldName: "cast-fields" }, f.sessionId, FRAME_TIMEOUT_MS,
    );
    const res = await tab.conn.send<{ result: { value?: T }; exceptionDetails?: unknown }>(
      "Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true }, f.sessionId, FRAME_TIMEOUT_MS,
    );
    if (res.exceptionDetails || res.result.value === undefined) throw new Error("the frame gave no answer");
    return res.result.value;
  };
  for (let attempt = 0; ; attempt++) {
    const { frames, missed } = await tabFrames(tab);
    const got = await Promise.allSettled(frames.map(run));
    const failed = missed || got.some((g) => g.status === "rejected");
    // A frame that navigated or left while being read: list them again, once.
    if (failed && attempt === 0) continue;
    return { values: got.flatMap((g) => (g.status === "fulfilled" ? [g.value] : [])), missed: failed };
  }
}

/** What every field of the tab holds now. Never throws: a tab that cannot be read is all unknown. */
export async function readFieldValues(tab: Tab): Promise<FieldValues> {
  try {
    const { values, missed } = await inEveryFrame<Omit<FieldValues, "unread">>(tab, READ_SOURCE);
    return values.reduce<FieldValues>((all, v) => mergeFieldValues(all, { ...v, unread: false }), { ...NO_FIELDS, unread: missed });
  } catch {
    return UNREAD_FIELDS;
  }
}

/** An answer the agent asked the page for, which can be a field's value or a dropdown's choice and nothing else. */
export const withoutSecrets = (said: string, fields: FieldValues): string => hideChoice(sweepFieldValues(said, fields), fields);

/** An `eval`'s answer as text, without the page's sensitive values. A number or a boolean is an answer, not a field's text. */
export async function answerText(page: Tab, value: unknown, indent?: number): Promise<string> {
  const said = typeof value === "string" ? value : JSON.stringify(value, null, indent);
  return typeof value === "string" || (value && typeof value === "object") ? withoutSecrets(said, await readFieldValues(page)) : said;
}

/** What the page logged, threw, asked and requested, without its sensitive values. */
export async function recordingForReading(page: PageSession, recorded?: Recording): Promise<Recording> {
  const [rec, fields] = await Promise.all([recorded ?? readRecording(page), readFieldValues(page)]);
  const clean = (t: string) => hideUrlFields(sweepFieldValues(t, fields));
  return {
    ...rec,
    console: rec.console.map((e) => ({ ...e, text: clean(e.text) })),
    errors: rec.errors.map((e) => ({ ...e, text: clean(e.text), stack: e.stack && clean(e.stack) })),
    dialogs: (rec.dialogs ?? []).map((d) => ({ ...d, message: clean(d.message) })),
    network: rec.network.map((r) => ({ ...r, url: clean(r.url), ...(r.error ? { error: clean(r.error) } : {}) })),
  };
}

/** One connection to the session's tab for the reads around a command. Each read adds to the last, so a value replaced meanwhile stays known. */
export async function openFieldReader(o: PageCtx): Promise<{ read(): Promise<FieldValues>; close(): void }> {
  const at = await connectToTab(o).catch((err: Error) => ({ error: err.message }));
  let seen: FieldValues | null = null;
  return {
    read: async () => {
      const now = "error" in at ? UNREAD_FIELDS : await readFieldValues(at);
      return (seen = seen ? mergeFieldValues(seen, now) : now);
    },
    close: () => {
      if (!("error" in at)) at.conn.close();
    },
  };
}

/** The field values of the session's tab, on a connection of its own. */
export async function sessionFieldValues(o: PageCtx): Promise<FieldValues> {
  const reader = await openFieldReader(o);
  try {
    return await reader.read();
  } finally {
    reader.close();
  }
}

// ── Screenshots ─────────────────────────────────────────────────────────────

/** Draws sensitive fields as dots (a select, whose text that cannot reach, not
 *  at all: a PDF keeps transparent text) and waits for a frame to be drawn. Undone by UNMASK_SOURCE, or by
 *  itself if this process dies first. */
const MASK_SOURCE = `(async () => {${SENSITIVE_FIELD_SOURCE}${FIELDS_SOURCE}
  if (globalThis.__castUnmask) globalThis.__castUnmask();
  const payment = paymentFrame(), undo = [];
  for (const el of fields()) {
    const native = /^(input|textarea|select)$/i.test(el.tagName);
    if (!native || !(payment || sensitive(el))) continue;
    const styled = el.hasAttribute("style");
    for (const [prop, value] of el.tagName === "SELECT" ? [["clip-path", "inset(100%)"]] : [["-webkit-text-security", "disc"]]) {
      const was = el.style.getPropertyValue(prop), how = el.style.getPropertyPriority(prop);
      el.style.setProperty(prop, value, "important");
      undo.push(() => {
        if (was) el.style.setProperty(prop, was, how); else el.style.removeProperty(prop);
        if (!styled && !el.getAttribute("style")) el.removeAttribute("style");
      });
    }
  }
  const timer = setTimeout(() => globalThis.__castUnmask && globalThis.__castUnmask(), 30000);
  globalThis.__castUnmask = () => { clearTimeout(timer); globalThis.__castUnmask = null; for (const u of undo) u(); };
  if (undo.length) await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 200))]);
  return undo.length;
})()`;

const UNMASK_SOURCE = `(() => { if (globalThis.__castUnmask) globalThis.__castUnmask(); return true; })()`;

/** Take a picture with every sensitive field drawn as dots. `masked` is false when a frame could not be reached, so its fields may show. */
export async function withFieldsMasked<T>(tab: Tab, shoot: (masked: boolean) => Promise<T>): Promise<T> {
  const masked = await inEveryFrame<number>(tab, MASK_SOURCE).then((r) => !r.missed, () => false);
  try {
    return await shoot(masked);
  } finally {
    await inEveryFrame(tab, UNMASK_SOURCE).catch(() => {});
  }
}

/** A screenshot somebody asked for: masked, or taken anyway with a warning when a frame cannot be reached. */
export function shootMasked(page: PageSession, opts: ShotOptions = {}): Promise<Buffer> {
  return withFieldsMasked(page, (masked) => {
    if (!masked) warnUnmasked();
    return screenshot(page, opts);
  });
}

export function warnUnmasked(): void {
  console.error(`${fmt.warning("!")} ${UNMASKABLE}; look at the picture before sharing it`);
}

/** withFieldsMasked on the session's tab, for a picture the engine takes. */
export async function withSessionFieldsMasked<T>(o: PageCtx, shoot: (masked: boolean) => Promise<T>): Promise<T> {
  const at = await connectToTab(o).catch((err: Error) => ({ error: err.message }));
  if ("error" in at) return shoot(false);
  try {
    return await withFieldsMasked(at, shoot);
  } finally {
    at.conn.close();
  }
}

/** Why an automatic screenshot was not taken: nobody asked for it, so it is skipped rather than risk showing a card. */
export const UNMASKABLE = "a frame of the page could not be reached to hide its payment and password fields";
