// Which email addresses name an employer, and whether a user has proven they
// hold theirs. A leaf on purpose: teams.ts (create) and teamDiscovery.ts
// (find, request) both read it, and teamDiscovery imports from teams.ts.
import type { Doc } from "../_generated/dataModel";
import { providerProvesEmail } from "./accountAccess";

// Consumer mailbox providers: an address here says nothing about an employer.
const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "proton.me", "protonmail.com", "pm.me", "passmail.com", "gmx.com", "gmx.de", "web.de",
  "mail.com", "zoho.com", "yandex.com", "yandex.ru", "qq.com", "163.com", "126.com",
  "naver.com", "hanmail.net", "privaterelay.appleid.com", "fastmail.com", "hey.com",
  "outlook.in", "rediffmail.com", "tutanota.com", "duck.com",
]);
/** The company domain of an address, or null for free mail and malformed input. */
export function workDomain(email: string | undefined | null): string | null {
  const m = String(email ?? "").trim().toLowerCase().match(/^[^\s@]+@([a-z0-9.-]+\.[a-z]{2,})$/);
  if (!m) return null;
  return FREE_MAIL.has(m[1]) ? null : m[1];
}

/** True when the user has proven they hold their account email. */
export async function emailProven(ctx: any, user: Doc<"users">): Promise<boolean> {
  return user.emailVerificationTime != null || providerProvesEmail(ctx, user);
}
