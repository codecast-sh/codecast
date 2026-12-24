/** The fields of a form that differ from the values it held when it loaded (or was last saved). A form that sends all of its
 *  fields writes back what it showed at load: a name the server changed while the form was open (hiding an address replaces
 *  one, and turning it off puts it back) is erased by the next save of a different field. */
export function changedFields<K extends string>(form: Record<K, string>, loaded: Record<K, string>): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of Object.keys(form) as K[]) if (form[key] !== loaded[key]) out[key] = form[key];
  return out;
}

/** What the profile form saves: its fields that differ from what it loaded with, and the name only when it differs from the
 *  row as it is now (an untouched name field follows the row, so a rewrite by the server is never sent back). */
export function profileChanges(form: Record<string, string>, loaded: Record<string, string>, name: string, rowName: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(changedFields(form, loaded))) if (value !== undefined) out[key] = value;
  if (name !== rowName) out.name = name;
  return out;
}
