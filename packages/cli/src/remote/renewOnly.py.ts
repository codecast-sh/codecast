/**
 * The host side of a sign-in push to a machine kept for its records
 * (contracts/machineCopies "renewals"): a python3 program run
 * as `umask 077; python3 -B -c <script>` with { kind, body } as JSON on stdin.
 * It shares the agent auth receiver's helpers and lock, and has its own main:
 * the receiver's steps that add or delete are never reached from here.
 *
 *   kind "claude": body is the Claude login, for ~/.claude/.credentials.json
 *   kind "keys":   body is the provider key store, for ~/.codecast/provider-keys.json
 *   kind "agents": body is the AgentAuthBundle
 *
 * What a laptop sends here is already narrowed to the logins Claude and Codex
 * run on (recordsLogins.ts). With `asksBedrock` in the bundle the laptop also
 * holds an AWS login: `wants:aws` is printed when Claude or Codex runs through
 * Amazon Bedrock on this machine, and only then does the laptop send it.
 *
 * Every file replaced is noted in ~/.codecast/login-renewals.jsonl: the time,
 * the file and the device that sent it (`from`), never a value.
 *
 * The rule: a sign-in that is there and differs gets its new value. A missing
 * one is not created, one the laptop no longer has stays, and a path that is
 * not a plain file under plain folders is left alone (`error:`). Everything is
 * read and compared first, so when all is equal nothing is written at all, not
 * even the lock. Otherwise ~/.codecast/mirror.lock is taken and the comparison
 * made again under it. A file keeps its mode.
 *
 * For the bundle: only files the stamp records THIS device as having pushed
 * are renewed (`kept:<path>:host-owned`), so the stamp stays true unwritten; a
 * newer codex login stays (`kept:codex:host-fresher`); the ~/.aws pair is
 * renewed whole or not at all, and only while the machine's AWS profile
 * setting is the bundle's (aws_same_setting, `kept:~/.aws:other-profiles`);
 * settings.json gets new values for the keys the mirror manifest lists and its
 * env still has. Trust entries, the manifest, the stamp, the profile setting
 * and the codex account snapshots are not touched.
 *
 * Last line: the receiver's, `applied files=<n> kept=<a,b> deleted=0 env=<k1,k2> trust=0`.
 */

import { AGENT_AUTH_RECEIVER } from "./agentAuthReceiver.py.js";

const RECEIVER_MAIN = "\ndef main():\n";
const HELPERS = AGENT_AUTH_RECEIVER.slice(0, AGENT_AUTH_RECEIVER.indexOf(RECEIVER_MAIN));

export const RENEW_RECEIVER = `${HELPERS}
class Refused(Exception):
    pass

class Plan:
    # What differs: groups of (path, new bytes), each group replaced whole or not at all.
    def __init__(self):
        self.groups = []
        self.kept = []
        self.env = []
        self.errors = []

    def attempt(self, name, step):
        try:
            step()
        except Exception as e:
            self.errors.append("%s:%s" % (name, e))

def there(rel):
    # The file's place and bytes, None for one that is not there. Raises on a path that is not a plain file.
    dest = home_path(rel)
    check_components(dest)
    return dest, read_bytes(dest)

def on_bedrock():
    # Whether Claude or Codex runs through Amazon Bedrock here, by their own settings files.
    try:
        with open(home_path("~/.codex/config.toml"), encoding="utf-8") as f:
            top = re.split(r"(?m)^\\s*\\[", f.read(), maxsplit=1)[0]
        if re.search(r"(?m)^\\s*model_provider\\s*=\\s*[\\x22\\x27]amazon-bedrock[\\x22\\x27]", top):
            return True
    except (OSError, ValueError):
        pass
    settings = read_json(home_path("~/.claude/settings.json"))
    env = settings.get("env") if isinstance(settings, dict) else None
    return isinstance(env, dict) and str(env.get("CLAUDE_CODE_USE_BEDROCK", "")).lower() in ("1", "true", "yes", "on")

def note_renewals(dests, sender):
    # One line per file replaced. A log that is a link or no plain file is not written through.
    dest = os.path.join(CODECAST, "login-renewals.jsonl")
    check_components(dest)
    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    lines = "".join(json.dumps({"at": at, "login": "~/" + os.path.relpath(d, HOME), "from": sender}) + "\\n" for d in dests)
    fd = os.open(dest, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(lines)

def plan_claude(plan, body):
    def step():
        if not isinstance(body, str) or not body:
            raise ValueError("no content")
        dest, now = there("~/.claude/.credentials.json")
        if now is None:
            plan.kept.append("claude:not-there")
        elif now != body.encode("utf-8"):
            plan.groups.append([(dest, body.encode("utf-8"))])
    plan.attempt("~/.claude/.credentials.json", step)

def json_object(data):
    v = json.loads(data.decode("utf-8"))
    if not isinstance(v, dict):
        raise ValueError("not a JSON object")
    return v

def json_like(text, value):
    # value as the file text is written: its indent, its last newline.
    m = re.match(r"^\\{\\r?\\n( +)\\"", text)
    body = json.dumps(value, indent=len(m.group(1)) if m else None if "\\n" not in text.strip() else 4, ensure_ascii=False)
    return (body + ("\\n" if text.endswith("\\n") else "")).encode("utf-8")

def renew_values(held, new, names):
    # The names both have with another value, set in place: none added, none removed, the order kept.
    changed = [k for k in held if k in names and isinstance(new.get(k), str) and new[k] and held[k] != new[k]]
    for k in changed:
        held[k] = new[k]
    return changed

def plan_keys(plan, body):
    def step():
        new = json.loads(body)
        if not isinstance(new, dict):
            raise ValueError("no provider keys")
        dest, now = there("~/.codecast/provider-keys.json")
        if now is None:
            plan.kept.append("keys:not-there")
            return
        held = json_object(now)
        changed = renew_values(held, new, new)
        if changed:
            plan.groups.append([(dest, json_like(now.decode("utf-8"), held))])
            plan.env.extend(changed)
    plan.attempt("~/.codecast/provider-keys.json", step)

def stamp_owners():
    stamp = read_json(os.path.join(CODECAST, "agent-auth-origin.json"))
    stamp = stamp if isinstance(stamp, dict) else {}
    files = stamp.get("files")
    if isinstance(files, list):
        files = {rel: stamp.get("device_id") for rel in files if isinstance(rel, str)}
    return stamp, files if isinstance(files, dict) else {}

def aws_same_setting(mine):
    # The one place that decides about a machine with another AWS profile setting: its pair and the setting stay.
    here = host_pin()
    return (here["profiles"] if here else None) == (mine["profiles"] if mine else None)

def plan_agents(plan, bundle):
    origin = bundle["origin"]
    user_id, device_id = origin.get("user_id"), origin.get("device_id")
    if not isinstance(user_id, str) or not user_id:
        raise ValueError("no user_id")
    cfg = read_json(os.path.join(CODECAST, "config.json"))
    stamp, owners = stamp_owners()
    holder = (cfg.get("user_id") if isinstance(cfg, dict) else None) or stamp.get("user_id")
    if holder and holder != user_id:
        raise Refused()

    def content(f):
        data = f["content"]
        return base64.b64decode(data, validate=True) if f.get("encoding") == "base64" else data.encode("utf-8")

    def mine(rel):
        return bool(device_id) and owners.get(rel) == device_id

    def renew(f):
        rel = f["path"]
        dest, now = there(rel)
        new = content(f)
        if now is None or now == new:
            return
        if not mine(rel):
            plan.kept.append("%s:host-owned" % rel)
            return
        if rel == "~/.codex/auth.json":
            try:
                at = iso_ms(json_object(now).get("last_refresh"))
            except ValueError:
                at = None
            pushed = f.get("last_refresh")
            if at is not None and isinstance(pushed, (int, float)) and at > pushed:
                plan.kept.append("codex:host-fresher")
                return
        plan.groups.append([(dest, new)])

    def renew_aws(pair):
        if not aws_same_setting(pin_of(bundle.get("awsPin"))):
            plan.kept.append("~/.aws:other-profiles")
            return
        found = [(f["path"], content(f)) + there(f["path"]) for f in pair]
        differs = [(dest, new) for _, new, dest, now in found if now != new]
        if not any(now is not None and now != new for _, new, _, now in found):
            return
        if any(now is None or not mine(rel) for rel, _, _, now in found):
            plan.kept.extend("%s:%s" % (rel, "host-owned" if now is not None and not mine(rel) else "pair-incomplete") for rel, _, _, now in found if now is None or not mine(rel))
            return
        plan.groups.append(differs)

    files = [f for f in bundle.get("files") or [] if isinstance(f, dict)]
    pair = [f for f in files if f.get("path") in AWS_FILES]
    for f in files:
        if f not in pair:
            plan.attempt(f.get("path"), lambda: renew(f))
    if pair:
        plan.attempt("~/.aws", lambda: renew_aws(pair))

    def renew_env():
        listed = read_json(os.path.join(CODECAST, "mirrored-claude-env.json"))
        if isinstance(listed, dict):
            listed = listed.get("keys", list(listed))
        dest, now = there("~/.claude/settings.json")
        if now is None or not isinstance(listed, list):
            return
        settings = json_object(now)
        env = settings.get("env")
        changed = renew_values(env, bundle["claudeEnv"], listed) if isinstance(env, dict) else []
        if changed:
            plan.groups.append([(dest, json_like(now.decode("utf-8"), settings))])
            plan.env.extend(changed)
    if isinstance(bundle.get("claudeEnv"), dict):
        plan.attempt("settings.json", renew_env)

PLANS = {"claude": plan_claude, "keys": plan_keys, "agents": plan_agents}

def compare(kind, body):
    plan = Plan()
    PLANS[kind](plan, body)
    return plan

def replace_group(group):
    # Every new file is complete beside its old one before the first is renamed; a failure after that puts the old bytes back.
    staged = []
    done = []
    try:
        for i, (dest, data) in enumerate(group):
            tmp = os.path.join(os.path.dirname(dest), ".cast-auth-%d-%d" % (os.getpid(), i))
            mode = os.stat(dest).st_mode & 0o777
            before = read_bytes(dest)
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            staged.append((tmp, dest, before, mode))
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, mode)
        try:
            for tmp, dest, before, mode in staged:
                os.replace(tmp, dest)
                done.append((dest, before, mode))
        except Exception:
            for dest, before, mode in done:
                write_atomic(dest, before, mode)
            raise
    finally:
        for tmp, _, _, _ in staged:
            try:
                os.unlink(tmp)
            except OSError:
                pass

def renew_main():
    # A transfer cut short is not JSON, so nothing of it is used.
    try:
        payload = json.loads(sys.stdin.read())
        kind, body = payload["kind"], payload["body"]
        sender = payload.get("from") if isinstance(payload.get("from"), str) else None
    except Exception:
        out("error:payload:invalid json")
        return 1
    written = 0
    done = []
    token = None
    try:
        plan = compare(kind, body)
        if plan.groups:
            # With no ~/.codecast there is nothing the lock protects, and it is not created for it.
            if os.path.isdir(CODECAST):
                token = acquire_lock()
                plan = compare(kind, body)
            for group in plan.groups:
                try:
                    replace_group(group)
                    written += len(group)
                    done.extend(dest for dest, _ in group)
                except Exception as e:
                    plan.errors.append("%s:%s" % ("+".join("~/" + os.path.relpath(dest, HOME) for dest, _ in group), e))
            if done:
                try:
                    note_renewals(done, sender)
                except Exception as e:
                    plan.errors.append("login-renewals:%s" % e)
    except Refused:
        out("refused:other-user")
        return 3
    except Exception as e:
        out("error:renew:%s" % str(e).replace("\\n", " "))
        return 1
    finally:
        if token:
            release_lock(token)
    if kind == "agents" and body.get("asksBedrock") and on_bedrock():
        out("wants:aws")
    for e in plan.errors:
        out("error:" + str(e).replace("\\n", " "))
    out("applied files=%d kept=%s deleted=0 env=%s trust=0" % (written, ",".join(plan.kept), ",".join(plan.env)))
    return 0

sys.exit(renew_main())
`;
