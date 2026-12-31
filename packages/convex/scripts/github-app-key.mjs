// The GitHub App's private key on its way into AWS KMS, for
// scripts/vault-kms-setup.sh. GitHub hands the key out as a .pem file; KMS takes
// it as PKCS #8, wrapped with a key of its own (RSA_AES_KEY_WRAP_SHA_256). The
// private key is read and wrapped in this process: it is never an argument, never
// printed, and nothing unwrapped is written.
//
//   node scripts/github-app-key.mjs fingerprint <file.pem>               as GitHub shows it beside the key
//   node scripts/github-app-key.mjs fingerprint-public <file>            the same, of a public key in base64
//   node scripts/github-app-key.mjs wrap <file.pem> <wrapping key, base64> <out>
import { constants, createCipheriv, createHash, createPrivateKey, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const stop = (why) => {
  console.error(`github-app-key: ${why}`);
  process.exit(2);
};
const [verb, file, wrappingFile, out] = process.argv.slice(2);
const publicKey = (path) => createPublicKey({ key: Buffer.from(readFileSync(path, "utf-8").trim(), "base64"), format: "der", type: "spki" });
const fingerprint = (key) => createHash("sha256").update(key.export({ format: "der", type: "spki" })).digest("base64");
function privateKey() {
  let key;
  try {
    key = createPrivateKey(readFileSync(file, "utf-8"));
  } catch {
    stop("the file does not hold a private key as GitHub hands it out");
  }
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails.modulusLength !== 2048) stop("the key is not a 2048 bit RSA key, which is what GitHub makes");
  return key;
}

if (verb === "fingerprint" && file) console.log(fingerprint(createPublicKey(privateKey())));
else if (verb === "fingerprint-public" && file) console.log(fingerprint(publicKey(file)));
else if (verb === "wrap" && out) {
  const aes = randomBytes(32);
  const cipher = createCipheriv("id-aes256-wrap-pad", aes, Buffer.from("a65959a6", "hex"));
  const wrapped = Buffer.concat([cipher.update(privateKey().export({ format: "der", type: "pkcs8" })), cipher.final()]);
  const head = publicEncrypt({ key: publicKey(wrappingFile), padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aes);
  writeFileSync(out, Buffer.concat([head, wrapped]), { mode: 0o600 });
} else stop("fingerprint <file.pem> | fingerprint-public <file> | wrap <file.pem> <wrapping key> <out>");
