// Credentials as they are stored while VAULT_KEY_SOURCE is unset: what every
// row written before the sealed format (lib/sealed.ts) holds, so a suite that
// seeds one also proves such rows still read.
import type { SecretPayload } from "@codecast/shared/contracts/secrets";
import { decryptRefreshToken, encryptRefreshToken } from "./googleOAuth";
import { decryptSecret, encryptSecret } from "./lib/secretCrypto";
import { TOKEN_CONNECTION_HKDF_INFO } from "./tokenConnectors";
import { WHISK_TOKEN_HKDF_INFO } from "./whisk";

export const connectionEnc = (plain: string, key: string) => encryptRefreshToken(plain, key, TOKEN_CONNECTION_HKDF_INFO);
export const connectionDec = (enc: string, key: string) => decryptRefreshToken(enc, key, TOKEN_CONNECTION_HKDF_INFO);
export const whiskEnc = (token: string, secret: string) => encryptRefreshToken(token, secret, WHISK_TOKEN_HKDF_INFO);
export const whiskDec = (enc: string, secret: string) => decryptRefreshToken(enc, secret, WHISK_TOKEN_HKDF_INFO);
/** A Vault value under CONNECTION_SECRETS_KEY; that format names no row. */
export const vaultEnc = (payload: SecretPayload, workspace: string) => encryptSecret(null, payload, workspace, "");
export const vaultDec = (enc: string, workspace: string) => decryptSecret(enc, workspace, "");
