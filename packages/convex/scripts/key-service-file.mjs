// The file scripts/vault-kms-setup.sh writes, with the recovery key's public
// half added: exactly the settings the key service needs, each once.
import { privateFile } from "./prod-call.mjs";

const key = /^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/([0-9a-f-]{36})$/;
const SETTINGS = {
  VAULT_KMS_KEY_ARN: key,
  SIGN_IN_KMS_KEY_ARN: key,
  GITHUB_APP_KMS_KEY_ARN: key,
  SIGN_IN_JWKS: /^\{"keys":\[\{.+\}\]\}$/,
  VAULT_KMS_ACCESS_KEY_ID: /^[A-Z0-9]{16,128}$/,
  VAULT_KMS_SECRET_ACCESS_KEY: /^[A-Za-z0-9/+=]{40}$/,
  VAULT_RECOVERY_PUBLIC_KEY: /^[A-Za-z0-9+/]{300,}=*$/, // the public half on one line, without its BEGIN and END
};
export const KEY_SERVICE_SETTINGS = Object.keys(SETTINGS);

/** The file's settings by name. `stop` ends the process with the reason, which never holds a value. */
export function keyServiceFile(file, stop) {
  const held = {};
  for (const [i, line] of privateFile(file, 8192, stop).split("\n").entries()) {
    if (line === "") continue;
    const [, name, value] = /^([A-Z_]+)='([^'\r]+)'$/.exec(line) ?? stop(`line ${i + 1} is not NAME='value'`);
    if (!Object.hasOwn(SETTINGS, name)) stop(`line ${i + 1} sets something else than the key service`);
    if (name in held) stop(`${name} is there twice`);
    if (!SETTINGS[name].test(value)) stop(`${name} does not look like one`);
    held[name] = value;
  }
  const missing = KEY_SERVICE_SETTINGS.filter((name) => !(name in held));
  if (missing.length) stop(`${missing.join(", ")} missing`);
  let kids = [];
  try {
    kids = JSON.parse(held.SIGN_IN_JWKS).keys.map((k) => k.kid);
  } catch {}
  // A public key of any other pair could sign people in without the key service.
  if (kids.length !== 1 || kids[0] !== key.exec(held.SIGN_IN_KMS_KEY_ARN)[1]) stop("SIGN_IN_JWKS does not hold the signing key alone");
  return held;
}
