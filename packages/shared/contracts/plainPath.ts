// Which line of a stored Vault file is an ordinary path, and so no redaction target by itself (secrets.ts filePieces).

import { isCredentialName } from "./secretRules";

/** A .netrc entry starts `machine <host>` or `default`. Only such a text gets NETRC_SECRET_RE: in prose it reads "a password manager" as the password `manager`. */
export const NETRC_ENTRY_RE = /^\s*(?:machine\s+\S+|default)(?:\s|$)/m;

/** Words that name a credential, in a path or in the text around it. Wider than isCredentialName, since a hit only keeps a line hidden. */
const CREDENTIAL_WORD_RE = /pass|pwd|phrase|mnemonic|seed|recovery|login|(?:^|[^a-z])(?:keys?|pins?|backups?)(?![a-z])/i;
const mentionsCredential = (text: string) => isCredentialName(text) || CREDENTIAL_WORD_RE.test(text);
/** Folder names and file extensions with no vowel in them. */
const VOWELLESS_PATH_WORDS = new Set(["src", "ts", "tsx", "js", "jsx", "mjs", "md", "mdx", "py", "sh", "css", "scss", "html", "sql", "txt", "yml", "svg", "png"]);
const isPathWord = (w: string) => VOWELLESS_PATH_WORDS.has(w) || (w.length <= 16 && /[aeiouy]/.test(w) && !/[^aeiouy]{4}/.test(w));

/**
 * A relative file path made of ordinary words (`services/backend`), which a
 * team's transcripts hold everywhere. Anything that could be a credential
 * instead is no plain path and stays a redaction target: a capital, a digit
 * or any sign but `/ - _ .` (keys, hashes, base64, urls with a password),
 * more than three words in one segment (a hyphenated passphrase), letters
 * no word has, a host first (`example.com/reset/…`), or a word that names a
 * credential. Words joined by slashes read the same as a path, so a
 * passphrase or a `user/password` pair written that way does pass.
 */
export function isPlainPath(line: string): boolean {
  if (!/^[a-z]+(?:[-_][a-z]+){0,2}(?:\/[a-z]+(?:[-_.][a-z]+){0,2}){1,7}$/.test(line) || mentionsCredential(line)) return false;
  const words = line.split(/[/_.-]/);
  return words.every(isPathWord) && words.some((w) => w.length >= 5);
}

/** Whether a line of the file that is no path itself names a credential: then a line that reads as a path may be its value. */
export const namesCredential = (content: string) =>
  NETRC_ENTRY_RE.test(content) || content.split(/\r?\n/).some((line) => !/^[\w.@/-]+\/[\w.@/-]+$/.test(line.trim()) && mentionsCredential(line));
