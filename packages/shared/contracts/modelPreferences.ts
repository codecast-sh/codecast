// A person's own take on a client's model list (users.model_preferences): the
// models they star to come first, the ones they hide, and the order they drag
// the rest into. PURE isomorphic code: the Convex server validates a write with
// it, the web and the phone paint a list with it, and one function
// (applyModelPreference) decides what the list looks like, so the two apps
// cannot drift apart. The rails that call it live in ./modelRail.

/** Where a person put the models of one client. Every list holds picker option
 *  keys (a catalog key, or a dynamic `provider/model` id). A key the client no
 *  longer offers stays here and shows nothing; it takes effect again if the
 *  model comes back. */
export interface ClientModelPreference {
  /** Shown first, in `order` where it names them, else in catalog order. */
  starred?: string[];
  /** Left out of the list, still found by search and still shown on a session already on it. */
  hidden?: string[];
  /** The order the person dragged the list into. Models it does not name keep
   *  their catalog order after the ones it does. */
  order?: string[];
}

/** Per client id (registry ids, `claude`, `codex`, `opencode`, ...). */
export type ModelPreferences = Record<string, ClientModelPreference>;

/** Ids per list. A dynamic inventory runs to hundreds of ids, a person's
 *  choices to a handful. */
export const MAX_MODEL_PREFERENCE_IDS = 200;
/** The longest model key anywhere (isDynamicModelKey caps a key at 120). */
export const MAX_MODEL_PREFERENCE_ID_LENGTH = 120;

// The charset every model key shares (a subset of the daemon's launch-arg
// allowlist plus `:` for cloud keys and `@` for date pins). No `//`: a URL, or
// an empty path segment, has no business being a model key.
const MODEL_PREFERENCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]*$/;

/** Whether `id` can be stored in a preference list. "default" is the rail's own
 *  first row, never starred, hidden or moved. */
export function isModelPreferenceId(id: unknown): id is string {
  return (
    typeof id === "string"
    && id !== "default"
    && id.length <= MAX_MODEL_PREFERENCE_ID_LENGTH
    && MODEL_PREFERENCE_ID_RE.test(id)
    && !id.includes("//")
    && !id.split("/").some((s) => /^\.+$/.test(s))
  );
}

const LISTS = ["starred", "hidden", "order"] as const;

/**
 * The preference a write may store, or an Error naming what is wrong: a list
 * over its bound, an id that is no model key, a repeated id, a model both
 * starred and hidden, an unknown field. An empty preference comes back as
 * `undefined` (nothing to store).
 */
export function validateClientModelPreference(input: unknown): ClientModelPreference | undefined {
  if (input === null || input === undefined) return undefined;
  if (typeof input !== "object" || Array.isArray(input)) throw new Error("Model preference must be an object");
  const raw = input as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (!(LISTS as readonly string[]).includes(k)) throw new Error(`Unknown model preference field: ${k}`);
  }
  const out: ClientModelPreference = {};
  for (const name of LISTS) {
    const list = raw[name];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new Error(`Model preference ${name} must be a list`);
    if (list.length > MAX_MODEL_PREFERENCE_IDS) throw new Error(`Model preference ${name} holds more than ${MAX_MODEL_PREFERENCE_IDS} ids`);
    const seen = new Set<string>();
    for (const id of list) {
      if (!isModelPreferenceId(id)) throw new Error(`Model preference ${name} holds an id that is no model key`);
      if (seen.has(id)) throw new Error(`Model preference ${name} repeats an id`);
      seen.add(id);
    }
    if (list.length > 0) out[name] = [...list] as string[];
  }
  if (out.starred && out.hidden) {
    const hidden = new Set(out.hidden);
    if (out.starred.some((id) => hidden.has(id))) throw new Error("A model cannot be both starred and hidden");
  }
  return out.starred || out.hidden || out.order ? out : undefined;
}

/**
 * The one rule that turns a client's models into what a picker lists.
 *
 * - `default` (the rail's own first row) stays first and is never hidden.
 * - A hidden model leaves `listed` and lands in `hidden`, unless its key is in
 *   `keep` (the model a session is on, the pinned default): that one stays
 *   listed, so a picker never loses the row that says what is running.
 * - The rest sort starred first, then by the person's `order`, then in the
 *   catalog's own order. So a model that appears later (no star, no place in
 *   `order`) lands after everything the person arranged, in catalog order, and
 *   a star or order entry for a model that is gone changes nothing.
 */
export function applyModelPreference<T extends { key: string }>(
  models: readonly T[],
  pref: ClientModelPreference | null | undefined,
  keep: readonly string[] = [],
): { listed: T[]; hidden: T[] } {
  if (!pref) return { listed: [...models], hidden: [] };
  const hiddenKeys = new Set(pref.hidden ?? []);
  const kept = new Set(keep);
  const starred = new Set(pref.starred ?? []);
  const place = new Map((pref.order ?? []).map((key, i) => [key, i] as const));
  const hidden: T[] = [];
  const rows: { m: T; i: number }[] = [];
  models.forEach((m, i) => {
    if (m.key !== "default" && hiddenKeys.has(m.key) && !kept.has(m.key)) hidden.push(m);
    else rows.push({ m, i });
  });
  const rank = (r: { m: T; i: number }): [number, number, number] =>
    r.m.key === "default" ? [-1, 0, 0] : [starred.has(r.m.key) ? 0 : 1, place.get(r.m.key) ?? Infinity, r.i];
  rows.sort((a, b) => {
    const [a0, a1, a2] = rank(a);
    const [b0, b1, b2] = rank(b);
    return a0 - b0 || (a1 === b1 ? 0 : a1 < b1 ? -1 : 1) || a2 - b2;
  });
  return { listed: rows.map((r) => r.m), hidden };
}

const without = (list: readonly string[] | undefined, key: string) => (list ?? []).filter((k) => k !== key);

/** The preference with `undefined` for an empty list, so an emptied preference stores nothing. */
function compact(pref: ClientModelPreference): ClientModelPreference | undefined {
  const out: ClientModelPreference = {};
  for (const name of LISTS) if (pref[name]?.length) out[name] = pref[name];
  return out.starred || out.hidden || out.order ? out : undefined;
}

/**
 * One change to a client's preference, as the client sends it and the server
 * applies it to what it stores. An operation says what the person did, never
 * what the list is now, so a device that was offline cannot erase what another
 * one set meanwhile, and every operation is safe to repeat (starring a starred
 * model, showing a shown one and moving a model before where it already sits
 * change nothing). There is no toggle: a replayed toggle flips its result.
 *
 * A move carries the keys the person saw (`shown`, the picker's order without
 * "default"), because only the client knows the catalog order. It names where
 * the model went twice: `before`, the row it now sits above (null: last), and
 * `after`, the row of its own group (starred or not) it now sits below, null
 * when it leads its group. `after` wins when it is a key, since a model dropped
 * at the end of its group has a `before` on the other side of the star line,
 * and "right before" that row stores a place the list does not show. A model
 * that leads its group has the first row of that group as `before`. An older
 * client sends `before` alone and gets the old rule.
 */
export type ModelPreferenceOp =
  | { op: "star" | "unstar" | "hide" | "show"; key: string }
  | { op: "move"; key: string; before: string | null; shown: string[]; after?: string | null };

const OP_NAMES = ["star", "unstar", "hide", "show", "move"] as const;

/** The operation as the server may apply it, or an Error naming what is wrong. */
export function validateModelPreferenceOp(input: unknown): ModelPreferenceOp {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Model preference operation must be an object");
  const raw = input as Record<string, unknown>;
  if (!(OP_NAMES as readonly unknown[]).includes(raw.op)) throw new Error("Unknown model preference operation");
  if (!isModelPreferenceId(raw.key)) throw new Error("Model preference operation names no model key");
  if (raw.op !== "move") {
    for (const k of Object.keys(raw)) if (k !== "op" && k !== "key") throw new Error(`Unknown model preference operation field: ${k}`);
    return { op: raw.op as "star", key: raw.key };
  }
  for (const k of Object.keys(raw)) if (!["op", "key", "before", "shown", "after"].includes(k)) throw new Error(`Unknown model preference operation field: ${k}`);
  if (raw.after !== undefined && raw.after !== null && !isModelPreferenceId(raw.after)) throw new Error("Model preference move names no model key to go after");
  if (raw.before !== null && !isModelPreferenceId(raw.before)) throw new Error("Model preference move names no model key to go before");
  const shown = raw.shown;
  if (!Array.isArray(shown) || shown.length > MAX_MODEL_PREFERENCE_IDS) throw new Error(`Model preference move shows more than ${MAX_MODEL_PREFERENCE_IDS} ids`);
  if (!shown.every(isModelPreferenceId) || new Set(shown).size !== shown.length) throw new Error("Model preference move shows ids that are no model keys, or repeats one");
  if (!shown.includes(raw.key) || (raw.before !== null && !shown.includes(raw.before)) || (typeof raw.after === "string" && (raw.after === raw.key || !shown.includes(raw.after)))) throw new Error("Model preference move names a model it did not show");
  return { op: "move", key: raw.key, before: raw.before as string | null, shown: [...shown], ...(raw.after !== undefined ? { after: raw.after as string | null } : {}) };
}

/** Where `key` goes in the stored order: the shown keys the order lacks join it
 *  beside their shown neighbour, so a newer stored order is kept and the shown
 *  list never replaces it. */
function orderWith(stored: readonly string[], shown: readonly string[]): string[] {
  const order = [...stored];
  shown.forEach((k, i) => {
    if (order.includes(k)) return;
    const prev = i > 0 ? shown[i - 1] : undefined;
    const next = shown.slice(i + 1).find((s) => order.includes(s));
    if (prev !== undefined) order.splice(order.indexOf(prev) + 1, 0, k);
    else if (next !== undefined) order.splice(order.indexOf(next), 0, k);
    else order.push(k);
  });
  return order;
}

/**
 * The preference after one operation, from the preference it starts at. The
 * store's draft and the Convex mutation both call it, so one start gives one
 * result on every device. Throws for a refused operation (a full list, a bad
 * key), never returns the start unchanged for one. An empty result is `undefined`.
 */
export function applyModelPreferenceOp(pref: ClientModelPreference | undefined, input: ModelPreferenceOp): ClientModelPreference | undefined {
  const op = validateModelPreferenceOp(input);
  const { key } = op;
  if (op.op === "star") {
    if (pref?.starred?.includes(key)) return compact({ ...pref, hidden: without(pref.hidden, key) });
    if ((pref?.starred?.length ?? 0) >= MAX_MODEL_PREFERENCE_IDS) throw new Error(`Cannot star more than ${MAX_MODEL_PREFERENCE_IDS} models`);
    return compact({ ...pref, starred: [...(pref?.starred ?? []), key], hidden: without(pref?.hidden, key) });
  }
  if (op.op === "unstar") return compact({ ...pref, starred: without(pref?.starred, key) });
  if (op.op === "hide") {
    if (pref?.hidden?.includes(key)) return compact({ ...pref, starred: without(pref.starred, key) });
    if ((pref?.hidden?.length ?? 0) >= MAX_MODEL_PREFERENCE_IDS) throw new Error(`Cannot hide more than ${MAX_MODEL_PREFERENCE_IDS} models`);
    return compact({ ...pref, hidden: [...(pref?.hidden ?? []), key], starred: without(pref?.starred, key) });
  }
  if (op.op === "show") return compact({ ...pref, hidden: without(pref?.hidden, key) });
  if (op.op !== "move") return pref;
  const order = orderWith(pref?.order ?? [], op.shown).filter((k) => k !== key);
  // Right below the row the person saw above the new place, else right above the one below it.
  const below = typeof op.after === "string" ? order.indexOf(op.after) : -1;
  const at = op.before === null ? -1 : order.indexOf(op.before);
  if (below >= 0) order.splice(below + 1, 0, key);
  else if (at >= 0) order.splice(at, 0, key);
  else {
    // Last among the shown: right after the last shown key that is not this one.
    const lastShown = [...op.shown].reverse().find((k) => k !== key);
    order.splice(lastShown === undefined ? order.length : order.indexOf(lastShown) + 1, 0, key);
  }
  // A full order drops the tail the person is not looking at, never a shown key.
  const shownSet = new Set(op.shown);
  for (let i = order.length - 1; i >= 0 && order.length > MAX_MODEL_PREFERENCE_IDS; i--) if (!shownSet.has(order[i])) order.splice(i, 1);
  return compact({ ...pref, order });
}

/**
 * The operation for dragging `key` before `beforeKey` (null: last) among the
 * keys a picker shows, or undefined when it would change nothing. A model
 * moves among its own kind only: starred rows always sort above the rest, so a
 * move across that line would store an order the list never shows. Checked
 * here, on what the person saw, since the server may know newer stars and then
 * stores the order alone.
 */
export function modelMoveOp(
  pref: ClientModelPreference | undefined,
  shown: readonly string[],
  key: string,
  beforeKey: string | null,
): ModelPreferenceOp | undefined {
  if (!shown.includes(key) || key === beforeKey) return undefined;
  const starred = new Set(pref?.starred ?? []);
  const kind = shown.filter((k) => starred.has(k) === starred.has(key));
  const end = shown[shown.indexOf(kind[kind.length - 1]) + 1] ?? null;
  if (beforeKey !== end && (beforeKey === null || !kind.includes(beforeKey))) return undefined;
  const rest = shown.filter((k) => k !== key);
  const at = beforeKey === null ? -1 : rest.indexOf(beforeKey);
  const next = at < 0 ? [...rest, key] : [...rest.slice(0, at), key, ...rest.slice(at)];
  if (next.every((k, i) => k === shown[i])) return undefined;
  // The row above the new place, when it is of the model's own group: "right below" a row of the other group
  // would put a starred model under the line or an unstarred one above it.
  const above = next[next.indexOf(key) - 1];
  return { op: "move", key, before: beforeKey, shown: [...shown], after: above !== undefined && starred.has(above) === starred.has(key) ? above : null };
}

/** One step up (-1) or down (1) in the shown list: the keyboard path of a drag. */
export function modelStepOp(
  pref: ClientModelPreference | undefined,
  shown: readonly string[],
  key: string,
  dir: 1 | -1,
): ModelPreferenceOp | undefined {
  const at = shown.indexOf(key);
  if (at < 0) return undefined;
  if (dir === -1) return at === 0 ? undefined : modelMoveOp(pref, shown, key, shown[at - 1]);
  return at === shown.length - 1 ? undefined : modelMoveOp(pref, shown, key, shown[at + 2] ?? null);
}
