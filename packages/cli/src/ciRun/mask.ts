// Every secret a CI run is handed, in every form a log could carry it, replaced by *** in everything that leaves the
// host: job logs, notes, failing entries, runner.log and verdict.json (ported from Union's own-ci.ts, ct-102083).

/** A secret's parts that can appear on their own: a URL's password, user:password, userinfo@host, the URL without its query. */
function secretParts(v: string): string[] {
  // A log is masked a line at a time, so a multi-line secret (a PEM key, a JSON credential) is also masked by its lines.
  const parts = [v, ...v.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 8)];
  try {
    const u = new URL(v);
    if (u.password) {
      const pw = decodeURIComponent(u.password);
      parts.push(u.password, pw, `${u.username}:${u.password}`, `${decodeURIComponent(u.username)}:${pw}`, `${u.username}:${u.password}@${u.host}`);
      const bare = new URL(v);
      bare.search = "";
      bare.hash = "";
      parts.push(bare.toString(), `${u.protocol}//${u.username}:${u.password}@${u.host}${u.pathname}`);
    }
  } catch {}
  return parts;
}

/**
 * Each secret and its parts, as written, URL- and form-encoded, JSON-escaped, in hex, and in base64 and base64url at
 * each of the three alignments a longer string could put them, longest first. Public values and very short ones are
 * left alone (masking a region would break the readout's matches; masking "abc" would eat the log).
 */
export function maskForms(secrets: Record<string, string>, isPublic: (name: string) => boolean = () => false): string[] {
  const forms = new Set<string>();
  for (const [k, value] of Object.entries(secrets)) {
    if (isPublic(k) || !value) continue;
    for (const v of secretParts(value)) {
      if (v.length < 6) continue;
      forms.add(v);
      forms.add(encodeURIComponent(v));
      forms.add(encodeURIComponent(v).replace(/%20/g, "+"));
      forms.add(JSON.stringify(v).slice(1, -1));
      forms.add(Buffer.from(v).toString("hex"));
      for (let pad = 0; pad < 3; pad++) {
        const b64 = Buffer.from("\0".repeat(pad) + v).toString("base64");
        // Drop the characters the padding bytes and the ragged end touch: what is left appears in any encoding of v.
        const core = b64.slice(Math.ceil((pad * 4) / 3) + (pad ? 1 : 0), b64.length - 4);
        if (core.length >= 8) {
          forms.add(core);
          forms.add(core.replace(/\+/g, "-").replace(/\//g, "_"));
        }
      }
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

/** Masked text: every form replaced by ***. */
export function mask(text: string, forms: string[]): string {
  let t = text;
  for (const m of forms) if (t.includes(m)) t = t.split(m).join("***");
  return t;
}

/** A holder of the run's masks, grown as the run mints tokens and roles. */
export class Masker {
  private secrets: Record<string, string> = {};
  private forms: string[] = [];
  constructor(private isPublic: (name: string) => boolean = () => false) {}
  add(name: string, value: string) {
    this.secrets[name] = value;
    this.forms = maskForms(this.secrets, this.isPublic);
  }
  addAll(values: Record<string, string>) {
    Object.assign(this.secrets, values);
    this.forms = maskForms(this.secrets, this.isPublic);
  }
  apply = (text: string) => mask(text, this.forms);
}
