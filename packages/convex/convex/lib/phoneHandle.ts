// Phone handles as codecast stores them (E.164, or a lowercased email for an
// iMessage handle). A leaf with no imports, so the Linq webhook, the pairing
// mutation and both apps' Settings > Phone normalize a typed number the same
// way: the draft a pairing press writes is the handle the server stores.

/** A phone number as E.164 (US numbers without a country code get +1); an iMessage email stays an email. Null when it is neither. */
export function normalizeHandle(raw: string | undefined | null): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (s.includes("@")) return s.toLowerCase();
  const digits = s.replace(/\D/g, "");
  if (s.startsWith("+")) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

/** A stored handle as a person reads it: +1 (415) 555-0100 for a North American number, else as stored. */
export function formatHandle(handle: string | null | undefined): string {
  if (!handle) return "";
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(handle);
  return m ? `+1 (${m[1]}) ${m[2]}-${m[3]}` : handle;
}
