// The forms a value takes inside other text. A leaf of its own: the CLI reads it
// at boot, and valueDigest.ts only with a digest feed.

/** An encoded form shorter than this is not looked for. */
export const ENCODED_FORM_MIN = 8;

/** A text as JSON carries it inside a string: as written, escaped once, escaped twice (a tool call's input syncs stringified). */
export function jsonForms(value: string): string[] {
  const forms = [value];
  for (let i = 0; i < 2; i++) {
    const escaped = JSON.stringify(forms[forms.length - 1]).slice(1, -1);
    if (escaped === forms[forms.length - 1]) break;
    forms.push(escaped);
  }
  return forms;
}

/** A value percent-encoded, in upper and lower hex, as a URL carries it. */
export function percentForms(value: string): string[] {
  const uri = encodeURIComponent(value);
  return [uri, uri.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase())].filter((form) => form !== value && form.length >= ENCODED_FORM_MIN);
}
