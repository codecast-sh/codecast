/** The fields of a form that differ from the values it held when it loaded (or was last saved). A form that sends all of its
 *  fields writes back what it showed at load: a name the server changed while the form was open (hiding an address replaces
 *  one, and turning it off puts it back) is erased by the next save of a different field. */
export function changedFields<K extends string>(form: Record<K, string>, loaded: Record<K, string>): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const key of Object.keys(form) as K[]) if (form[key] !== loaded[key]) out[key] = form[key];
  return out;
}
