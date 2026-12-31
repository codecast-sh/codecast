// Which file names look like keys or credentials. A leaf of its own so a small command (cast plan review) can ask without loading folderSync's peer and tailnet code.
const SECRET_NAMES = /^(\.env(\..*)?|\.netrc|\.npmrc|\.pypirc|\.pgpass|id_[a-z0-9_]+(\.pub)?|credentials.*|.*\.(pem|key|p12|pfx|keystore|jks))$/i;

/** Files that look like keys or credentials never travel, whatever the folder's .gitignore says. */
export function isSecretFile(name: string): boolean {
  return SECRET_NAMES.test(name);
}
