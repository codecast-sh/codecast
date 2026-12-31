/**
 * The host side of the agent auth push: a python3 program run on the remote
 * as `umask 077; python3 -B -c <script>` with the AgentAuthBundle JSON on stdin
 * (remote/agentAuth.ts). python3 is the runtime ensureRemoteClaudeReady
 * already relies on, on Linux and the Scaleway Macs; `-c` rather than a
 * heredoc because the heredoc would take the stdin the bundle needs.
 *
 * What it does, in order, and only under ~/.codecast/mirror.lock (the same
 * O_EXCL pid+token protocol as cloud/mirror/lock.ts withMirrorLock and the
 * host git script, since settings.json and config.toml have other writers):
 *   1. identity: the bundle's user_id must match `user_id` in the host's
 *      ~/.codecast/config.json (the identity the daemon runs as); when that
 *      file has none, the ~/.codecast/agent-auth-origin.json stamp decides.
 *      A mismatch prints `refused:other-user` and exits 3 before any write.
 *   2. files: written atomically at 0600 into 0700 dirs; a symlinked path
 *      component or a non-regular existing target is refused. The host's
 *      ~/.codex/auth.json keeps a newer refresh of the same account. When
 *      both account IDs are known and differ, the sender switched accounts
 *      and the two refresh times have no bearing on the switch.
 *      A file that exists and that the stamp (step 6) does not record THIS
 *      device as having pushed is the host's own and is KEPT too
 *      (`kept:<path>:host-owned`), the rule step 3 applies to deletes. When
 *      another of the user's laptops pushed it, it says so (`kept:<path>:
 *      other-mac` and a line `on-record:<path>:<device>`), and Codex's login is
 *      then replaced after all when it is a newer one of the same account and
 *      person (newer_login): two laptops of one user would otherwise block
 *      each other for good. This device is on record for it from then on.
 *      The two ~/.aws files go by the host's AWS profile setting when it has
 *      one: `awsPin` in the bundle ({ profiles, set_at }, set_at in server
 *      time) against ~/.codecast/aws-profiles.json, the newest change this
 *      host took. A bundle with an older setting, or with none while the host
 *      has profiles of its own, writes neither (`kept:<path>:host-profile`),
 *      so a second laptop cannot put the whole folder back. A bundle with the
 *      newest one replaces a copy another laptop pushed, both files or neither.
 *   3. absent: a file gone from the laptop for good (remote/loginsGone.ts
 *      decides that) is unlinked only when the
 *      stamp (step 6) says THIS device pushed it: a second laptop of the
 *      same user, or a login made on the host itself, is never deleted by a
 *      laptop that lacks the file. Whenever codex auth is written or
 *      removed, the host's codex profile snapshots (~/.codecast/codex-
 *      accounts, codex-accounts.json, codex-usage-accounts.json) go — the
 *      host never meters accounts. While the host's never-touch list
 *      (~/.codecast/host-trees.json, workspace/treePolicy.ts) holds a path,
 *      neither deletes it (`kept:<path>:held`), and a login that stays keeps
 *      its owner in the stamp, so it goes as before once the hold is lifted.
 *      held() restates heldReason's rule as run/runnerHold.ts does: a list
 *      it cannot read, or does not fully know, holds everything.
 *   4. env: when the bundle has a `claudeEnv` key, its keys are merged into
 *      ~/.claude/settings.json's env (read-merge-write, indent preserved),
 *      keys the manifest ~/.codecast/mirrored-claude-env.json listed before
 *      and the bundle's `envGone` names are removed, everything else stays
 *      (a listed key the laptop misses for now stays listed), the file goes 0600 once it carries a mirrored key.
 *   5. trust: `[projects."<path>"] trust_level = "trusted"` is appended to
 *      ~/.codex/config.toml for each codexTrustPaths entry that lacks one.
 *   6. stamp: bundles that carry files/absent/claudeEnv write
 *      ~/.codecast/agent-auth-origin.json — user_id, the last pushing
 *      device, and `files`: path → the device that last wrote it (entries
 *      of other devices survive a push that does not carry their file); a
 *      trust-only bundle does not.
 * On a held path a push may renew what this device pushed and add what is not
 * there, and takes nothing away. Besides the deletes of step 3: an AWS pair
 * another laptop pushed, or one under another profile setting, stays; no env
 * key is removed, and one with another value is renewed only when the manifest
 * lists it (renewOnly.py.ts's rule), else it stays (`kept:<KEY>:env-held`). A
 * manifest that cannot be read lists nothing.
 * Last line: `applied files=<n> kept=<a,b> deleted=<n> env=<k1,k2> trust=<n>`;
 * a failure that escapes a step still prints every `error:` line collected
 * plus `error:receiver:<why>` before exiting 1, so the laptop can say why.
 */

export const AGENT_AUTH_RECEIVER = `
import json, os, sys, time, re, shutil, calendar, errno, base64

HOME = os.path.expanduser("~")
CODECAST = os.path.join(HOME, ".codecast")
LOCK = os.path.join(CODECAST, "mirror.lock")
LOCK_WAIT = float(os.environ.get("CAST_MIRROR_LOCK_WAIT", "60"))
errors = []

def out(line):
    sys.stdout.write(line + "\\n")

def home_path(rel):
    if not isinstance(rel, str) or not rel.startswith("~/"):
        raise ValueError("not a ~/ path")
    parts = rel[2:].split("/")
    if not parts or any(p in ("", ".", "..") for p in parts):
        raise ValueError("unsafe path")
    return os.path.join(HOME, *parts)

def check_components(dest):
    # Every existing component below HOME must be a real directory; the target,
    # when it exists, a regular file (receiveFile's rule in cloud/transfer.ts).
    rel = os.path.relpath(dest, HOME)
    cur = HOME
    for part in rel.split(os.sep)[:-1]:
        cur = os.path.join(cur, part)
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            return
        if not os.path.isdir(cur) or os.path.islink(cur):
            raise ValueError("unsafe destination directory")
    try:
        st = os.lstat(dest)
    except FileNotFoundError:
        return
    if os.path.islink(dest) or not os.path.isfile(dest):
        raise ValueError("unsafe destination file")

def mkdirs(d):
    rel = os.path.relpath(d, HOME)
    cur = HOME
    for part in rel.split(os.sep):
        if part in ("", "."):
            continue
        cur = os.path.join(cur, part)
        if not os.path.lexists(cur):
            os.mkdir(cur, 0o700)
        elif os.path.islink(cur) or not os.path.isdir(cur):
            raise ValueError("unsafe destination directory")

def write_atomic(dest, data, mode=0o600):
    d = os.path.dirname(dest)
    mkdirs(d)
    check_components(dest)
    tmp = os.path.join(d, ".cast-auth-%d" % os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data if isinstance(data, bytes) else data.encode("utf-8"))
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, dest)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:
        os.chmod(dest, mode)
    except OSError:
        pass

def read_json(p):
    try:
        with open(p) as f:
            return json.load(f)
    except Exception:
        return None

HOLD_LIST = os.path.join(CODECAST, "host-trees.json")

def one_slash(p):
    # path.resolve makes one of the two leading slashes POSIX lets a path keep.
    return "/" + p.lstrip("/") if p.startswith("//") else p

def no_constant(name):
    # JSON has no Infinity or NaN, so heldReason cannot read a list that has them.
    raise ValueError("not JSON: %s" % name)

def hold_list():
    # None: nothing is held. True: everything is. Else the held paths, each with its spellings.
    try:
        with open(HOLD_LIST, encoding="utf-8") as f:
            text = f.read()
    except FileNotFoundError:
        return None
    except Exception:
        return True
    def known(v, keys):
        return isinstance(v, dict) and all(k in keys for k in v)
    def spellings(p):
        full = one_slash(os.path.abspath(p))
        return [full, one_slash(os.path.realpath(full))]
    try:
        raw = json.loads(text, parse_constant=no_constant)
        if not known(raw, ("archive", "hold")):
            return True
        archive = {} if raw.get("archive") is None else raw["archive"]
        hold = {} if raw.get("hold") is None else raw["hold"]
        if not known(archive, ("on", "idle_days")) or not known(hold, ("host", "paths")):
            return True
        if archive.get("on") is not None and not isinstance(archive["on"], bool):
            return True
        days = 1 if archive.get("idle_days") is None else archive["idle_days"]
        # True and False are numbers to python, never to JSON's readers.
        if isinstance(days, bool) or not isinstance(days, (int, float)) or not days >= 1:
            return True
        host = False if hold.get("host") is None else hold["host"]
        if host is not False:
            return True
        paths = [] if hold.get("paths") is None else hold["paths"]
        if not isinstance(paths, list):
            return True
        held = []
        for p in paths:
            entry = {"path": p} if isinstance(p, str) else p
            if not known(entry, ("path", "reason")) or not isinstance(entry.get("path"), str) or ("reason" in entry and not isinstance(entry["reason"], str)):
                return True
            full = re.sub(r"^~(?=/|$)", lambda m: HOME, entry["path"])
            if not os.path.isabs(full):
                return True
            held.append(spellings(full))
        return held
    except Exception:
        return True

def within(p, d):
    return p == d or p.startswith(d if d == "/" else d + "/")

def held(target):
    # Read at each question, as heldReason does: a hold set while the lock was waited for counts.
    listed = hold_list()
    if listed is None:
        return False
    if listed is True:
        return True
    full = one_slash(os.path.abspath(target))
    at = [full, one_slash(os.path.realpath(full))]
    return any(within(t, h) or within(h, t) for spell in listed for h in spell for t in at)

ISO = re.compile(r"^(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d+))?\\s*(Z|[+-]\\d{2}:?\\d{2})?$")

def iso_ms(s):
    if not isinstance(s, str):
        return None
    m = ISO.match(s.strip())
    if not m:
        return None
    y, mo, d, h, mi, se = (int(m.group(i)) for i in range(1, 7))
    frac = m.group(7) or ""
    ms = int((frac + "000")[:3]) if frac else 0
    base = calendar.timegm((y, mo, d, h, mi, se)) * 1000 + ms
    tz = m.group(8)
    if tz and tz != "Z":
        sign = 1 if tz[0] == "+" else -1
        hh = int(tz[1:3]); mm = int(tz[-2:])
        base -= sign * (hh * 60 + mm) * 60 * 1000
    return base

def pid_alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return True

def acquire_lock():
    mkdirs(CODECAST)
    token = "auth-%d-%d" % (os.getpid(), int(time.time() * 1000))
    deadline = time.time() + LOCK_WAIT
    while True:
        try:
            fd = os.open(LOCK, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(json.dumps({"pid": os.getpid(), "token": token, "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}))
            return token
        except FileExistsError:
            pass
        stale = False
        seen = None
        try:
            with open(LOCK) as f:
                seen = f.read()
            holder = json.loads(seen)
            pid = holder.get("pid") if isinstance(holder, dict) else None
            if isinstance(pid, int) and pid > 0 and not pid_alive(pid):
                stale = True
        except Exception:
            try:
                if time.time() - os.stat(LOCK).st_mtime > 5:
                    stale = True
            except OSError:
                continue
        if stale:
            try:
                cur = None
                try:
                    with open(LOCK) as f:
                        cur = f.read()
                except Exception:
                    cur = None
                if seen is None or cur == seen:
                    os.unlink(LOCK)
            except OSError:
                pass
            continue
        if time.time() > deadline:
            raise RuntimeError("mirror lock %s is held" % LOCK)
        time.sleep(0.25)

def release_lock(token):
    try:
        with open(LOCK) as f:
            if json.load(f).get("token") == token:
                os.unlink(LOCK)
    except Exception:
        pass

AWS_FILES = ("~/.aws/credentials", "~/.aws/config")
AWS_PIN = os.path.join(CODECAST, "aws-profiles.json")

def pin_of(v):
    if not isinstance(v, dict) or isinstance(v.get("set_at"), bool) or not isinstance(v.get("set_at"), (int, float)):
        return None
    p = v.get("profiles")
    if p is not None and not (isinstance(p, list) and p and all(isinstance(x, str) for x in p)):
        return None
    return {"profiles": p, "set_at": v["set_at"]}

def host_pin():
    if not os.path.lexists(AWS_PIN):
        return None
    # Unreadable is still a sign the host has a setting: only a push that carries one gets past it.
    return pin_of(read_json(AWS_PIN)) or {"profiles": ["?"], "set_at": -1}

def aws_blocked(mine, host):
    if host is None:
        return False
    if mine is None:
        return host["profiles"] is not None
    return mine["set_at"] < host["set_at"] or (mine["set_at"] == host["set_at"] and mine["profiles"] != host["profiles"])

def read_bytes(p):
    try:
        with open(p, "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None

def put_back(dest, data):
    if data is None:
        if os.path.lexists(dest):
            os.unlink(dest)
    else:
        write_atomic(dest, data, 0o600)

def write_aws(todo, mine):
    # Everything that can fail for want of room or a bad path happens before
    # the first file moves; a failure after that puts every one back. The
    # setting goes down first, so a push cut short never leaves the narrow
    # files open to being replaced by another laptop's whole folder.
    body = json.dumps(mine) + "\\n"
    steps = [(AWS_PIN, body)] + todo
    for dest, _ in steps:
        check_components(dest)
    before = [(dest, read_bytes(dest)) for dest, _ in steps]
    staged = []
    try:
        for i, (dest, data) in enumerate(steps):
            tmp = os.path.join(os.path.dirname(dest), ".cast-auth-%d-%d" % (os.getpid(), i))
            staged.append((tmp, dest))
            write_atomic(tmp, data, 0o600)
        try:
            for tmp, dest in staged:
                os.replace(tmp, dest)
        except Exception:
            for dest, data in before:
                put_back(dest, data)
            raise
    finally:
        for tmp, _ in staged:
            try:
                os.unlink(tmp)
            except OSError:
                pass

def codex_person(login):
    # Whose login it is: the account AND the person, since a team's members share the account id. Compared here, never said.
    tokens = login.get("tokens")
    account = tokens.get("account_id")
    payload = tokens.get("id_token").split(".")[1]
    person = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))).get("sub")
    if not all(isinstance(v, str) and v for v in (account, person)):
        raise ValueError("no account")
    return account, person

CLOCK_SLACK_MS = 60 * 60 * 1000

def newer_login(dest, content):
    # Everything is read from the two logins themselves. A date well ahead of this machine's clock wins nothing: it would never be beaten.
    try:
        here, new = read_json(dest), json.loads(content)
        if codex_person(here) != codex_person(new):
            return False
        at_here, at_new = iso_ms(here.get("last_refresh")), iso_ms(new.get("last_refresh"))
        return at_here is not None and at_new is not None and at_here < at_new <= time.time() * 1000 + CLOCK_SLACK_MS
    except Exception:
        return False

def main():
    raw = sys.stdin.read()
    try:
        bundle = json.loads(raw)
    except Exception:
        out("error:bundle:invalid json")
        return 1
    if not isinstance(bundle, dict) or not isinstance(bundle.get("origin"), dict):
        out("error:bundle:malformed")
        return 1
    origin = bundle["origin"]
    user_id = origin.get("user_id")
    if not isinstance(user_id, str) or not user_id:
        out("error:bundle:no user_id")
        return 1
    files = bundle.get("files") or []
    absent = bundle.get("absent") or []
    trust = bundle.get("codexTrustPaths") or []
    has_env = "claudeEnv" in bundle and isinstance(bundle.get("claudeEnv"), dict)
    stamping = bool(files) or bool(absent) or has_env

    # 1. identity — before anything is written.
    cfg = read_json(os.path.join(CODECAST, "config.json"))
    cfg_user = cfg.get("user_id") if isinstance(cfg, dict) else None
    if isinstance(cfg_user, str) and cfg_user:
        if cfg_user != user_id:
            out("refused:other-user")
            return 3
    else:
        stamp = read_json(os.path.join(CODECAST, "agent-auth-origin.json"))
        stamp_user = stamp.get("user_id") if isinstance(stamp, dict) else None
        if isinstance(stamp_user, str) and stamp_user and stamp_user != user_id:
            out("refused:other-user")
            return 3

    device_id = origin.get("device_id") if isinstance(origin.get("device_id"), str) else None
    # Which device last wrote each path on this host (the stamp's files;
    # an older list-shaped stamp means "all by the stamp's device").
    stamp_path = os.path.join(CODECAST, "agent-auth-origin.json")
    prior_stamp = read_json(stamp_path)
    owners = {}
    if isinstance(prior_stamp, dict):
        pf = prior_stamp.get("files")
        if isinstance(pf, dict):
            owners = {k: v for k, v in pf.items() if isinstance(k, str) and isinstance(v, str)}
        elif isinstance(pf, list) and isinstance(prior_stamp.get("device_id"), str):
            owners = {k: prior_stamp["device_id"] for k in pf if isinstance(k, str)}
        # Another user's record, or one that names none, says nothing about this user's other laptops.
        if prior_stamp.get("user_id") != user_id:
            owners = {k: v for k, v in owners.items() if v == device_id}

    try:
        token = acquire_lock()
    except Exception as e:
        out("error:lock:%s" % e)
        return 1
    written = 0
    kept = []
    on_record = []
    def not_mine(rel):
        other = owners.get(rel)
        if not other or not device_id or other == device_id:
            return "%s:host-owned" % rel
        on_record.append("on-record:%s:%s" % (rel, other.replace("\\n", " ")))
        return "%s:other-mac" % rel
    deleted = 0
    env_keys = []
    trust_added = 0
    codex_touched = False
    try:
        # 2. files. The aws pair first, when a profile setting is in play.
        mine = pin_of(bundle.get("awsPin"))
        blocked = aws_blocked(mine, host_pin())
        if mine is not None or blocked:
            aws = [f for f in files if isinstance(f, dict) and f.get("path") in AWS_FILES]
            files = [f for f in files if not (isinstance(f, dict) and f.get("path") in AWS_FILES)]
            if blocked:
                kept.extend("%s:host-profile" % f["path"] for f in aws)
                absent = [rel for rel in absent if rel not in AWS_FILES]
            else:
                try:
                    aws_held = any(held(p) for p in [AWS_PIN] + [home_path(rel) for rel in AWS_FILES])
                    here = host_pin()
                    set_there = here is not None or any(os.path.lexists(home_path(rel)) for rel in AWS_FILES)
                    # No laptop ever pushed it: the host's own, as below. On a held path another laptop's counts too.
                    own = [f["path"] for f in aws if os.path.lexists(home_path(f["path"])) and (not device_id or (owners.get(f["path"]) != device_id if aws_held else not owners.get(f["path"])))]
                    if aws_held and set_there and (here["profiles"] if here else None) != mine["profiles"]:
                        kept.append("~/.aws:other-profiles")
                    elif own:
                        # The two only change together, so the other one stays as well, and says so.
                        kept.extend(not_mine(f["path"]) if f["path"] in own else "%s:pair-kept" % f["path"] for f in aws)
                    elif aws or mine["profiles"] is None:
                        if not all(isinstance(f.get("content"), str) for f in aws):
                            raise ValueError("content is not a string")
                        write_aws([(home_path(f["path"]), f["content"]) for f in aws], mine)
                        written += len(aws)
                        for f in aws:
                            if device_id:
                                owners[f["path"]] = device_id
                except Exception as e:
                    # By file, as below: the laptop's report looks each one up by its path.
                    errors.extend("%s:%s" % (rel, e) for rel in ([f["path"] for f in aws] or ["~/.aws"]))
        for f in files:
            try:
                rel = f.get("path")
                dest = home_path(rel)
                content = f.get("content")
                if not isinstance(content, str):
                    raise ValueError("content is not a string")
                if f.get("encoding") == "base64":
                    content = base64.b64decode(content, validate=True)
                # A file this device never pushed is the host's own (a login made
                # there, or credentials something else put there): kept, the
                # same rule step 3 applies to deletes.
                if os.path.isfile(dest) and not os.path.islink(dest) and (not device_id or owners.get(rel) != device_id):
                    if not (rel == "~/.codex/auth.json" and device_id and owners.get(rel) and newer_login(dest, content)):
                        kept.append(not_mine(rel))
                        continue
                elif rel == "~/.codex/auth.json":
                    cur = read_json(dest) if os.path.isfile(dest) and not os.path.islink(dest) else None
                    host_ms = iso_ms(cur.get("last_refresh")) if isinstance(cur, dict) else None
                    mine = f.get("last_refresh")
                    if host_ms is not None and isinstance(mine, (int, float)) and host_ms > mine:
                        # Refresh times only order snapshots of the same grant.
                        incoming = json.loads(content)
                        def account_id(blob):
                            tokens = blob.get("tokens") if isinstance(blob, dict) else None
                            value = tokens.get("account_id") if isinstance(tokens, dict) else None
                            return value if isinstance(value, str) else None
                        old, new = account_id(cur), account_id(incoming)
                        def member(blob):
                            try:
                                payload = blob["tokens"]["id_token"].split(".")[1]
                                email = json.loads(base64.urlsafe_b64decode(payload + "===")).get("email")
                                return email if isinstance(email, str) else None
                            except (KeyError, IndexError, TypeError, AttributeError, ValueError):
                                return None
                        before, after = member(cur), member(incoming)
                        different_member = before and after and before != after
                        if held(dest) or not old or not new or (old == new and not different_member):
                            kept.append("codex:host-fresher")
                            continue
                write_atomic(dest, content, 0o600)
                written += 1
                if rel == "~/.codex/auth.json":
                    codex_touched = True
                if device_id:
                    owners[rel] = device_id
            except Exception as e:
                errors.append("%s:%s" % (f.get("path") if isinstance(f, dict) else "?", e))
        # 3. absent — only what this device itself pushed.
        for rel in absent:
            try:
                dest = home_path(rel)
                if not device_id or owners.get(rel) != device_id:
                    continue
                if os.path.lexists(dest):
                    if held(dest):
                        kept.append("%s:held" % rel)
                        continue
                    if os.path.islink(dest) or not os.path.isfile(dest):
                        raise ValueError("not a regular file")
                    os.unlink(dest)
                    deleted += 1
                    if rel == "~/.codex/auth.json":
                        codex_touched = True
                del owners[rel]
            except Exception as e:
                errors.append("%s:%s" % (rel, e))
        if codex_touched:
            for p in ("codex-accounts.json", "codex-usage-accounts.json"):
                try:
                    if held(os.path.join(CODECAST, p)):
                        if os.path.lexists(os.path.join(CODECAST, p)):
                            kept.append("~/.codecast/%s:held" % p)
                        continue
                    os.unlink(os.path.join(CODECAST, p))
                except FileNotFoundError:
                    pass
                except OSError as e:
                    errors.append("%s:%s" % (p, e))
            snaps = os.path.join(CODECAST, "codex-accounts")
            if held(snaps):
                if os.path.lexists(snaps):
                    kept.append("~/.codecast/codex-accounts:held")
            elif os.path.isdir(snaps) and not os.path.islink(snaps):
                shutil.rmtree(snaps, ignore_errors=True)
        # 4. env merge
        if has_env:
            try:
                wanted = {k: v for k, v in bundle["claudeEnv"].items() if isinstance(k, str) and isinstance(v, str)}
                gone = [k for k in (bundle.get("envGone") or []) if isinstance(k, str)]
                settings_path = os.path.join(HOME, ".claude", "settings.json")
                manifest_path = os.path.join(CODECAST, "mirrored-claude-env.json")
                env_held = held(settings_path)
                prior = read_json(manifest_path)
                if isinstance(prior, dict):
                    prior = prior.get("keys", list(prior.keys()))
                prior = [k for k in (prior or []) if isinstance(k, str)] if isinstance(prior, list) else []
                text = None
                exists = os.path.isfile(settings_path) and not os.path.islink(settings_path)
                if exists:
                    try:
                        with open(settings_path) as fh:
                            text = fh.read()
                    except Exception as e:
                        errors.append("settings.json:%s" % e)
                        text = None
                settings = {}
                unparseable = False
                if text is not None:
                    try:
                        settings = json.loads(text)
                        if not isinstance(settings, dict):
                            unparseable = True
                    except Exception:
                        unparseable = True
                if unparseable:
                    out("settings:unparseable")
                elif env_held and exists and (text is None or not isinstance(settings.get("env", {}), dict)):
                    # What is there cannot be merged with, only replaced.
                    kept.append("~/.claude/settings.json:held")
                elif exists or wanted or prior:
                    env = settings.get("env")
                    had_env = isinstance(env, dict)
                    env = dict(env) if had_env else {}
                    # An equal value is not evidence that this device supplied the key.
                    host_keys = set(env).difference(prior) if env_held else set()
                    changed = False
                    stay = [k for k in env if (env[k] != wanted[k] and not (k in prior and wanted[k]) if k in wanted else k in prior and k in gone)] if env_held else []
                    kept.extend("%s:env-held" % k for k in stay)
                    waits = [k for k in prior if k not in wanted and k not in gone and k in env]
                    for k in prior:
                        if k not in wanted and k in gone and k in env and k not in stay:
                            del env[k]
                            changed = True
                    for k, v in wanted.items():
                        if env.get(k) != v and k not in stay:
                            env[k] = v
                            changed = True
                    if env or had_env:
                        settings["env"] = env
                    elif "env" in settings:
                        del settings["env"]
                    mirrored = sorted(k for k in wanted if k in env and k not in stay and k not in host_keys)
                    if changed or not exists:
                        indent = 4
                        if text is not None:
                            m = re.match(r"^\\{\\n( +)\\"", text)
                            if m:
                                indent = len(m.group(1))
                        body = json.dumps(settings, indent=indent, ensure_ascii=False)
                        if text is not None and text.endswith("\\n"):
                            body += "\\n"
                        mode = 0o600 if mirrored else (0o644 if not exists else None)
                        if mode is None:
                            try:
                                mode = os.stat(settings_path).st_mode & 0o777
                            except OSError:
                                mode = 0o644
                        write_atomic(settings_path, body, mode)
                    elif mirrored:
                        try:
                            if os.stat(settings_path).st_mode & 0o777 != 0o600:
                                os.chmod(settings_path, 0o600)
                        except OSError:
                            pass
                    env_keys = mirrored
                    # A mirrored key that stayed is still listed, so it goes once the hold is lifted, or the laptop says it is gone.
                    write_atomic(manifest_path, json.dumps(sorted(mirrored + waits + [k for k in stay if k in prior])) + "\\n", 0o600)
            except Exception as e:
                errors.append("settings.json:%s" % e)
        # 5. trust
        if trust:
            codex_dir = os.path.join(HOME, ".codex")
            toml_path = os.path.join(codex_dir, "config.toml")
            try:
                mkdirs(codex_dir)
                toml = ""
                if os.path.isfile(toml_path) and not os.path.islink(toml_path):
                    with open(toml_path) as fh:
                        toml = fh.read()
                lines = set(l.strip() for l in toml.split("\\n"))
                add = ""
                for p in trust:
                    if not isinstance(p, str) or not p.startswith("/") or "\\n" in p or "\\r" in p or "\\0" in p:
                        errors.append("trust:%r:unsafe path" % (p,))
                        continue
                    header = '[projects."%s"]' % p.replace("\\\\", "\\\\\\\\").replace('"', '\\\\"')
                    if header in lines:
                        continue
                    add += "\\n%s\\ntrust_level = \\"trusted\\"\\n" % header
                    lines.add(header)
                    trust_added += 1
                if add:
                    if toml and not toml.endswith("\\n"):
                        toml += "\\n"
                    write_atomic(toml_path, toml + add, 0o600)
            except Exception as e:
                errors.append("trust:%s" % e)
        # 6. stamp
        if stamping:
            try:
                stamp = {"user_id": user_id, "device_id": device_id, "pushed_at": origin.get("pushed_at"), "files": owners}
                write_atomic(stamp_path, json.dumps(stamp, indent=2, sort_keys=True) + "\\n", 0o600)
            except Exception as e:
                errors.append("stamp:%s" % e)
    except Exception as e:
        errors.append("receiver:%s: %s" % (type(e).__name__, e))
        for err in errors:
            out("error:" + str(err).replace("\\n", " "))
        return 1
    finally:
        release_lock(token)
    for e in errors:
        out("error:" + str(e).replace("\\n", " "))
    for line in on_record:
        out(line)
    out("applied files=%d kept=%s deleted=%d env=%s trust=%d" % (written, ",".join(kept), deleted, ",".join(env_keys), trust_added))
    return 0

sys.exit(main())
`;
