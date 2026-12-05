// Addresses the way Messages stores them: an E.164 phone or a lowercase
// email.

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Returns an E.164 number or null. Ten digits are read as a US number. */
export function normalizePhone(raw: string): string | null {
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  if (trimmed.startsWith("+") && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  return null;
}

export function normalizeEmail(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  return EMAIL.test(v) ? v : null;
}

/** What a person typed, in the form Messages stores, or null when it is neither kind. */
export function canonicalAddress(raw: string): string | null {
  return normalizeEmail(raw) ?? normalizePhone(raw);
}
