// The shell a host runs to take a Claude login pushed over ssh.

export function shq(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Remote shell that replaces `<dir>/<file>` with stdin (0600 via umask) by
 * renaming a finished temp file over it. A plain `cat > file` empties the file
 * the moment the shell opens it and refills it only when stdin arrives over
 * ssh, and a process reading it in between sees nothing: a line host's Build
 * hand read the credential in that gap on 2026-11-07 and stopped on "Not
 * logged in". A failed or cut-off transfer leaves the old file in place.
 */
export function replaceFromStdin(dir: string, file: string): string {
  return `umask 077; mkdir -p ${dir}; t=$(mktemp ${dir}/.cast-push.XXXXXX) && cat > "$t" && mv -f "$t" ${dir}/${file} || { rm -f "$t"; exit 1; }`;
}

/** Remote shell that puts stdin in the host's Claude login file. When that
 *  changes the login, the host's own daemon log says when and which machine
 *  pushed it: a session there that changes account is read on the host. */
export function credentialPushScript(from: string): string {
  const sum = "$(cksum < ~/.claude/.credentials.json 2>/dev/null)";
  const line = shq(`this machine's saved Claude login was replaced by a push from ${from.replace(/[\x00-\x1f\x7f]+/g, " ")}`);
  return `was=${sum}; ${replaceFromStdin("~/.claude", ".credentials.json")}; [ "$was" = "${sum}" ] || [ ! -d ~/.codecast ] || printf '[%s] [REMOTE-AUTH] %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" ${line} >> ~/.codecast/daemon.log || true`;
}
