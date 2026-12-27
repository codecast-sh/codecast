import { LABELED_SECRET_SHAPES, SECRET_SHAPES } from "@codecast/shared/contracts/secretShapes";

// The server's last pass over text from any client (messages, titles). Vendor
// tokens, private key blocks and labeled secrets are secretShapes', the list
// the CLI's transcript redaction and the composer read, so the three agree on
// every vendor token. On top sit broader nets only the server casts: any
// credential-named assignment of 8+ characters, an api_key label, a Bearer
// token without a digit, and public key blocks.
const MARKER = "[REDACTED_API_KEY]";

const NETS = [
  /api[_-]?key[=:]\s*["']?[a-zA-Z0-9_-]{20,}["']?/gi,
  /Bearer\s+[a-zA-Z0-9._-]{20,}/g,
  /-----BEGIN\s+(?:RSA\s+)?(?:PRIVATE|PUBLIC)\s+KEY-----[\s\S]*?-----END\s+(?:RSA\s+)?(?:PRIVATE|PUBLIC)\s+KEY-----/g,
];

// Any credential-named key followed by 8+ characters. A right hand side that
// is already a redaction marker (the CLI's `[redacted:known:NAME]`, or this
// function's own output) is not a secret: matching it would replace a labeled
// marker with an unlabeled one.
const CREDENTIAL_ASSIGNMENT =
  /(?:^|[^a-zA-Z])[a-zA-Z_]*(?:_SECRET|_TOKEN|_KEY|_PASSWORD|_CREDENTIAL|API_KEY|SECRET_KEY)[a-zA-Z_]*([=:])\s*(["']?)(?!\[redacted:|\[REDACTED)([^\s"']{8,})["']?/gi;

// Nor is code: an object key or destructuring rename (`:`) whose unquoted
// value is a member chain or a `_`/`$` name, closed by `,` `;` `)` or `}`, as
// in `const { GITHUB_TOKEN: _production, ...env } = process.env` or
// `{ API_KEY: process.env.API_KEY }`. A bare word, or anything after `=`
// (shell and env files, where an unquoted value is a literal), stays a secret.
const CODE_REFERENCE = /^(?:[_$][A-Za-z_$]*|[A-Za-z_$][A-Za-z_$]*(?:\??\.[A-Za-z_$][A-Za-z_$]*)+)$/;

function isCodeReference(separator: string, rhs: string, after: string): boolean {
  if (separator !== ":") return false;
  const closed = /[,;)}]+$/.exec(rhs);
  const name = closed ? rhs.slice(0, closed.index) : rhs;
  return CODE_REFERENCE.test(name) && (!!closed || /^\s*[,;)}]/.test(after));
}

// The key a decision's readers open its closed page with (lib/artifactGates READER_HOLDER), wherever a thread quotes it.
// It ends by itself; here it goes from what is kept, since a thread can be public.
const READER_KEY = /\bm=reader-\w+(?:-\d+)+\.[0-9a-f]{24}/g;

export function redactSecrets(content: string): string {
  let result = content.replace(READER_KEY, `m=${MARKER}`);
  for (const { re } of SECRET_SHAPES) {
    re.lastIndex = 0;
    result = result.replace(re, MARKER);
  }
  // A labeled shape keeps its label (group 1); only the value goes.
  for (const { re } of LABELED_SECRET_SHAPES) {
    re.lastIndex = 0;
    result = result.replace(re, (_m, label) => `${label}${MARKER}`);
  }
  for (const re of NETS) {
    re.lastIndex = 0;
    result = result.replace(re, MARKER);
  }
  CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  return result.replace(CREDENTIAL_ASSIGNMENT, (match: string, separator: string, quote: string, rhs: string, at: number, text: string) =>
    !quote && isCodeReference(separator, rhs, text.slice(at + match.length)) ? match : MARKER);
}
