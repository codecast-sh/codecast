/**
 * The imsg this CLI release runs (ct-106059). imsg is not inside the CLI or
 * the computer helper; the release builds one signed imsg, uploads it to R2
 * at a key named by its sha256, and bakes that sha256 and size into every
 * binary (`--define CODECAST_IMSG_PIN`, scripts/build-with-native.ts). So
 * whoever can write the bucket still cannot choose what runs with the
 * helper's Full Disk Access: a download that does not hash to the pin is
 * refused, and one that does must still carry codecast's signature
 * (IMSG_REQUIREMENT, the same requirement the helper checks before a spawn).
 */

import { RELEASE_BASE_URL } from "../releaseTrust.js";

declare const CODECAST_IMSG_PIN: string | undefined;

export interface ImsgPin {
  /** The imsg build's own version, for logs. */
  version: string;
  sha256: string;
  size: number;
}

/** Codecast's Developer ID, imsg's signing identifier (main.swift's ImsgBinary.requirement). */
export const IMSG_REQUIREMENT = 'anchor apple generic and identifier "sh.codecast.imsg" and certificate leaf[subject.OU] = "WRG9THCK9Q"';

export function parseImsgPin(raw: string | undefined): ImsgPin | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (typeof p?.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(p.sha256)) return null;
    if (!Number.isSafeInteger(p.size) || p.size <= 0) return null;
    return { version: typeof p.version === "string" ? p.version : "", sha256: p.sha256, size: p.size };
  } catch {
    return null;
  }
}

/**
 * The pin baked into this build. A source run has none, and only then may
 * `CODECAST_IMSG_PIN` in the environment stand in (local development); a
 * released binary always reads its own.
 */
export function builtImsgPin(env: NodeJS.ProcessEnv = process.env): ImsgPin | null {
  const baked = typeof CODECAST_IMSG_PIN === "string" ? CODECAST_IMSG_PIN : undefined;
  return parseImsgPin(baked !== undefined ? baked : env.CODECAST_IMSG_PIN);
}

/** Content-addressed, so a key is written once and never changes. */
export const imsgDownloadUrl = (pin: ImsgPin, base = RELEASE_BASE_URL): string => `${base}/imsg/${pin.sha256}/imsg`;
