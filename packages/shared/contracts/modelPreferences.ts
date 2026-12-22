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

/** Star or unstar a model. Starring a hidden model shows it again. A full list refuses. */
export function toggleModelStar(pref: ClientModelPreference | undefined, key: string): ClientModelPreference | undefined {
  if (!isModelPreferenceId(key)) return pref;
  if (pref?.starred?.includes(key)) return compact({ ...pref, starred: without(pref.starred, key) });
  if ((pref?.starred?.length ?? 0) >= MAX_MODEL_PREFERENCE_IDS) return pref;
  return compact({ ...pref, starred: [...(pref?.starred ?? []), key], hidden: without(pref?.hidden, key) });
}

/** Hide or show a model. Hiding a starred model drops its star. A full list refuses. */
export function toggleModelHidden(pref: ClientModelPreference | undefined, key: string): ClientModelPreference | undefined {
  if (!isModelPreferenceId(key)) return pref;
  if (pref?.hidden?.includes(key)) return compact({ ...pref, hidden: without(pref.hidden, key) });
  if ((pref?.hidden?.length ?? 0) >= MAX_MODEL_PREFERENCE_IDS) return pref;
  return compact({ ...pref, hidden: [...(pref?.hidden ?? []), key], starred: without(pref?.starred, key) });
}

/**
 * Move one model to sit just before another (`beforeKey` null: last), among
 * the keys a picker shows (`shown`, its listed order without "default"). The
 * shown order becomes the person's `order`; keys the picker does not show
 * (a model that left the inventory, a hidden one) keep their places after it.
 * A model moves among its own kind only: starred rows always sort above the
 * rest, so a move across that line would store an order the list never shows.
 */
export function moveModelInOrder(
  pref: ClientModelPreference | undefined,
  shown: readonly string[],
  key: string,
  beforeKey: string | null,
): ClientModelPreference | undefined {
  if (!shown.includes(key) || key === beforeKey) return pref;
  const starred = new Set(pref?.starred ?? []);
  const kind = shown.filter((k) => starred.has(k) === starred.has(key));
  const end = shown[shown.indexOf(kind[kind.length - 1]) + 1] ?? null;
  if (beforeKey !== end && (beforeKey === null || !kind.includes(beforeKey))) return pref;
  const rest = shown.filter((k) => k !== key);
  const at = beforeKey === null ? -1 : rest.indexOf(beforeKey);
  const next = at < 0 ? [...rest, key] : [...rest.slice(0, at), key, ...rest.slice(at)];
  if (next.every((k, i) => k === shown[i])) return pref;
  const away = (pref?.order ?? []).filter((k) => !next.includes(k));
  return compact({ ...pref, order: [...next, ...away].slice(0, MAX_MODEL_PREFERENCE_IDS) });
}

/** One step up (-1) or down (1) in the shown list: the keyboard path of a drag. */
export function stepModelInOrder(
  pref: ClientModelPreference | undefined,
  shown: readonly string[],
  key: string,
  dir: 1 | -1,
): ClientModelPreference | undefined {
  const at = shown.indexOf(key);
  if (at < 0) return pref;
  if (dir === -1) return at === 0 ? pref : moveModelInOrder(pref, shown, key, shown[at - 1]);
  return at === shown.length - 1 ? pref : moveModelInOrder(pref, shown, key, shown[at + 2] ?? null);
}
