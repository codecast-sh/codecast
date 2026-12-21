// Opens a .p12 (PKCS#12) client identity into the PEM certificate chain and
// PKCS#8 key that Bun's fetch and WebSocket take.
//
// Bun's fetch and WebSocket read `tls.cert` and `tls.key` and silently ignore
// `tls.pfx` (verified on bun 1.4.4: a request with only a pfx goes out with no
// certificate), while node:https and tls.createSecureContext do take one. So the
// .p12 is opened here, in memory, and nothing decrypted is written anywhere.
// Both the modern (PBES2, AES, SHA-256 MAC) and the legacy (3DES, RC2, SHA-1
// MAC) forms open, RSA and EC keys alike.
//
// Loaded only when an identity is a .p12 (clientCertNet.ts requires it then),
// so node-forge is off every other path. Neither the passphrase nor a key is
// ever put in an error: a failure says what was wrong, not what was typed.

// No type package: the few calls below are the whole surface used.
const forge: any = require("node-forge");

/** A refusal whose message is safe to print. */
export class P12Error extends Error {}

export interface OpenedP12 {
  /** The leaf certificate first, then any chain the file holds, as PEM. */
  cert: string;
  /** The private key as unencrypted PKCS#8 PEM. */
  key: string;
}

function bagsOf(p12: any, type: string): any[] {
  return p12.getBags({ bagType: type })?.[type] ?? [];
}

const localKeyId = (bag: any): string | null => {
  const id = bag?.attributes?.localKeyId?.[0];
  return typeof id === "string" ? forge.util.bytesToHex(id) : null;
};

export function openPkcs12(file: Buffer, passphrase: string | undefined): OpenedP12 {
  let p12: any;
  try {
    const asn1 = forge.asn1.fromDer(forge.util.createBuffer(file.toString("binary")));
    try {
      p12 = forge.pkcs12.pkcs12FromAsn1(asn1, passphrase ?? "");
    } catch (err) {
      // A file made with no password at all is opened with none, not with "".
      if (passphrase) throw err;
      p12 = forge.pkcs12.pkcs12FromAsn1(asn1);
    }
  } catch (err) {
    const msg = String((err as Error)?.message ?? "");
    if (/MAC|password|decrypt/i.test(msg)) throw new P12Error("the .p12 could not be opened: the passphrase is wrong, or the file is damaged");
    throw new P12Error("that file is not a readable .p12");
  }

  const keyBag = [...bagsOf(p12, forge.pki.oids.pkcs8ShroudedKeyBag), ...bagsOf(p12, forge.pki.oids.keyBag)][0];
  // forge cannot parse a certificate with an EC public key (its `cert` is null) but keeps the structure in `asn1`.
  const certBags = bagsOf(p12, forge.pki.oids.certBag).filter((b: any) => b.cert || b.asn1);
  if (!keyBag) throw new P12Error("the .p12 holds no private key");
  if (certBags.length === 0) throw new P12Error("the .p12 holds no certificate");

  // The leaf is the certificate that shares the key's local id; a file without ids has it first.
  const id = localKeyId(keyBag);
  const leaf = (id && certBags.find((b: any) => localKeyId(b) === id)) || certBags[0];
  const ordered = [leaf, ...certBags.filter((b: any) => b !== leaf)];

  // An RSA key is parsed by forge; any other (EC) comes back as its PKCS#8 structure.
  const info = keyBag.key ? forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(keyBag.key)) : keyBag.asn1;
  if (!info) throw new P12Error("the .p12 holds a private key this build cannot read");
  return {
    cert: ordered.map((b: any) => (b.cert ? forge.pki.certificateToPem(b.cert) : forge.pem.encode({ type: "CERTIFICATE", body: forge.asn1.toDer(b.asn1).getBytes() }))).join(""),
    key: forge.pki.privateKeyInfoToPem(info),
  };
}
