import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Database } from "bun:sqlite";
import { canonicalAddress } from "./addresses";

// Names for addresses, from the Contacts archive on this Mac. Every source
// (iCloud, Google, Exchange) keeps its own AddressBook-v22.abcddb under one
// folder; each is read once, read only, and the addresses are normalized
// the same way Messages stores them so a lookup is an exact match.
// Full Disk Access covers this folder as it covers Messages.

export const addressBookDir = () =>
  process.env.IMSG_ADDRESSBOOK_DIR || path.join(os.homedir(), "Library", "Application Support", "AddressBook");

export interface Contact {
  name: string;
  first: string | null;
  last: string | null;
  organization: string | null;
  addresses: string[];
}

let cache: { dir: string; byAddress: Map<string, Contact>; all: Contact[] } | null = null;

function databases(): string[] {
  const out: string[] = [];
  const top = path.join(addressBookDir(), "AddressBook-v22.abcddb");
  if (fs.existsSync(top)) out.push(top);
  const sources = path.join(addressBookDir(), "Sources");
  try {
    for (const dir of fs.readdirSync(sources)) {
      const file = path.join(sources, dir, "AddressBook-v22.abcddb");
      if (fs.existsSync(file)) out.push(file);
    }
  } catch {
    // no sources folder: fine
  }
  return out;
}

function load(): { byAddress: Map<string, Contact>; all: Contact[] } {
  if (cache?.dir === addressBookDir()) return cache;
  const byAddress = new Map<string, Contact>();
  const all: Contact[] = [];
  for (const file of databases()) {
    let database: Database;
    try {
      database = new Database(`file:${file}?immutable=1`, { readonly: true });
    } catch {
      continue;
    }
    try {
      const people = database
        .query<{ Z_PK: number; ZFIRSTNAME: string | null; ZLASTNAME: string | null; ZORGANIZATION: string | null; ZNICKNAME: string | null }, []>(
          "select Z_PK, ZFIRSTNAME, ZLASTNAME, ZORGANIZATION, ZNICKNAME from ZABCDRECORD where ZCONTACTINDEX is not null or ZFIRSTNAME is not null or ZLASTNAME is not null or ZORGANIZATION is not null",
        )
        .all();
      const phones = database.query<{ ZOWNER: number; ZFULLNUMBER: string | null }, []>("select ZOWNER, ZFULLNUMBER from ZABCDPHONENUMBER").all();
      const emails = database.query<{ ZOWNER: number; ZADDRESS: string | null }, []>("select ZOWNER, ZADDRESS from ZABCDEMAILADDRESS").all();
      const addresses = new Map<number, string[]>();
      for (const p of phones) {
        const a = p.ZFULLNUMBER ? canonicalAddress(p.ZFULLNUMBER) : null;
        if (a) addresses.set(p.ZOWNER, [...(addresses.get(p.ZOWNER) ?? []), a]);
      }
      for (const e of emails) {
        const a = e.ZADDRESS ? canonicalAddress(e.ZADDRESS) : null;
        if (a) addresses.set(e.ZOWNER, [...(addresses.get(e.ZOWNER) ?? []), a]);
      }
      for (const person of people) {
        const list = addresses.get(person.Z_PK) ?? [];
        const first = person.ZFIRSTNAME?.trim() || null;
        const last = person.ZLASTNAME?.trim() || null;
        const organization = person.ZORGANIZATION?.trim() || null;
        const name = [first, last].filter(Boolean).join(" ") || organization || person.ZNICKNAME?.trim() || "";
        if (!name || list.length === 0) continue;
        const contact: Contact = { name, first, last, organization, addresses: [...new Set(list)] };
        all.push(contact);
        for (const a of contact.addresses) if (!byAddress.has(a)) byAddress.set(a, contact);
      }
    } finally {
      database.close();
    }
  }
  cache = { dir: addressBookDir(), byAddress, all };
  return cache;
}

export function contactsAvailable(): boolean {
  return databases().length > 0 && (() => {
    try {
      fs.accessSync(databases()[0]!, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  })();
}

/** The contact an address belongs to, or null. */
export function contactFor(address: string | null | undefined): Contact | null {
  if (!address) return null;
  try {
    return load().byAddress.get(address) ?? load().byAddress.get(canonicalAddress(address) ?? "") ?? null;
  } catch {
    return null;
  }
}

/** A person's name for an address, falling back to the address itself. */
export function nameFor(address: string | null | undefined): string {
  if (!address) return "?";
  return contactFor(address)?.name ?? address;
}

/** Contacts whose name contains every word typed, shortest full name first. */
export function findContacts(text: string): Contact[] {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  let all: Contact[];
  try {
    all = load().all;
  } catch {
    return [];
  }
  const hits = all.filter((c) => {
    const hay = `${c.name} ${c.organization ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  const exact = hits.filter((c) => c.name.toLowerCase() === text.toLowerCase());
  return (exact.length > 0 ? exact : hits).sort((a, b) => a.name.length - b.name.length);
}
