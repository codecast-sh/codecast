#!/bin/bash
# Three questions about the key service in AWS, which change nothing:
#
#   scripts/vault-kms-check.sh who --profile <aws profile> --account <12 digits> --host <instance id of the backend> [--allowed <name,name>]
#       Who else could reach the keys: every user and role that may rewrite a
#       key's policy, make itself an access key or a right, copy the backend's
#       disk or run a command there. Fails when one not in --allowed can.
#   scripts/vault-kms-check.sh elsewhere <the setup script's file>
#       Whether the credential works from here, a computer that is not the
#       backend: each key has to refuse it. Sets off the `refused` alarm.
#   scripts/vault-kms-check.sh alarm --profile <aws profile> --account <12 digits>
#       Whether that alarm was sent in the last hour, to an address whose
#       owner confirmed it. AWS counts events late: allow 15 minutes.
#
# docs/architecture/vault.md "Moving to the key service" says when.
set -euo pipefail
NAME=codecast-vault REGION=us-east-1 PROFILE="" ACCOUNT="" HOST="" ALLOWED="" FILE=""
usage() { sed -n '2,17p' "$0" >&2; exit 2; }
VERB="${1:-}"; [ $# -eq 0 ] || shift
if [ "$VERB" = elsewhere ]; then FILE="${1:-}"; [ $# -eq 0 ] || shift; fi
while [ $# -gt 0 ]; do
    case "$1" in
        --profile) PROFILE="${2:-}" ;;
        --account) ACCOUNT="${2:-}" ;;
        --host) HOST="${2:-}" ;;
        --allowed) ALLOWED="${2:-}" ;;
        --region) REGION="${2:-}" ;;
        *) usage ;;
    esac
    [ $# -ge 2 ] || usage; shift 2
done
cloud() { aws --profile "$PROFILE" --region "$REGION" --output "$@"; }
signed_in() {
    [ -n "$PROFILE" ] && [[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || usage
    local here; here=$(cloud text sts get-caller-identity --query Account)
    [ "$here" = "$ACCOUNT" ] || { echo "profile $PROFILE is account $here, not $ACCOUNT" >&2; exit 1; }
}

case "$VERB" in
who)
    signed_in
    [[ "$HOST" =~ ^i-[0-9a-f]+$ ]] || usage
    # The keys once they are made; before that, ones nobody has been given a right to by name.
    KEYS=$(cloud text kms list-aliases --query "Aliases[?AliasName=='alias/$NAME'||AliasName=='alias/codecast-sign-in'||AliasName=='alias/codecast-github-app'].TargetKeyId" | tr '\t' '\n' | grep -v '^None$' || true)
    RESOURCES=()
    for k in ${KEYS:-00000000-0000-0000-0000-000000000000}; do RESOURCES+=("arn:aws:kms:$REGION:$ACCOUNT:key/$k"); done
    for v in $(cloud text ec2 describe-instances --instance-ids "$HOST" --query "Reservations[].Instances[].BlockDeviceMappings[].Ebs.VolumeId"); do RESOURCES+=("arn:aws:ec2:$REGION:$ACCOUNT:volume/$v"); done
    [ "${#RESOURCES[@]}" -gt 1 ] || { echo "the disks of $HOST could not be read" >&2; exit 1; }
    RESOURCES+=("arn:aws:ec2:$REGION:$ACCOUNT:instance/$HOST" "arn:aws:iam::$ACCOUNT:user/$NAME" "arn:aws:ssm:$REGION::document/AWS-RunShellScript" "arn:aws:cloudtrail:$REGION:$ACCOUNT:trail/$NAME")
    PEOPLE=$({ cloud text iam list-users --query "Users[].Arn"; cloud text iam list-roles --query "Roles[?!starts_with(Path,'/aws-service-role/')].Arn"; } | tr '\t' '\n' | grep '^arn:')
    BAD=0 SEEN=0
    for p in $PEOPLE; do
        SEEN=$((SEEN + 1))
        # The one's own address too: a right to give itself more is enough.
        CAN=$(cloud json iam simulate-principal-policy --policy-source-arn "$p" --resource-arns "${RESOURCES[@]}" "$p" --action-names \
            kms:PutKeyPolicy kms:CreateGrant kms:ScheduleKeyDeletion iam:CreateAccessKey iam:PutUserPolicy iam:AttachUserPolicy iam:PutRolePolicy iam:AttachRolePolicy iam:UpdateAssumeRolePolicy \
            ec2:CreateSnapshot ec2:ModifyInstanceAttribute ssm:SendCommand ssm:StartSession ec2-instance-connect:SendSSHPublicKey cloudtrail:StopLogging 2>/dev/null | node -e '
            const rows = JSON.parse(require("fs").readFileSync(0, "utf8")).EvaluationResults;
            if (!rows?.length) process.exit(1);
            const said = new Map();
            for (const r of rows) for (const d of [r, ...(r.ResourceSpecificResults ?? [])]) {
                const decision = d.EvalDecision ?? d.EvalResourceDecision;
                if (decision === "allowed") said.set(r.EvalActionName, r.EvalActionName);
                // Decided by something the simulation was not told, such as a tag: not a no.
                else if (d.MissingContextValues?.length && !said.has(r.EvalActionName)) said.set(r.EvalActionName, `${r.EvalActionName} (depends on ${d.MissingContextValues.join(", ")})`);
            }
            console.log([...said.values()].join(", "));') || CAN="could not be asked"
        [ -n "$CAN" ] || continue
        case ",$ALLOWED," in *",${p##*/},"*) echo "allowed  ${p##*:}: $CAN" ;; *) echo "OPEN     ${p##*:}: $CAN"; BAD=$((BAD + 1)) ;; esac
    done
    echo "$SEEN users and roles asked, $BAD open. Not asked: the account's root user, a policy of the whole organization, and who may take on a role that is allowed."
    [ "$BAD" = 0 ]
    ;;
elsewhere)
    [ -n "$FILE" ] || usage
    HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    node --input-type=module -e 'const [m, f] = process.argv.slice(1); const { keyServiceFile } = await import(m); keyServiceFile(f, (why) => { console.error(`vault-kms-check: ${why}`); process.exit(2); });' "$HERE/key-service-file.mjs" "$FILE" || exit 2
    . "$FILE" # checked: only NAME='value' lines of the key service's own names
    unset AWS_PROFILE AWS_SESSION_TOKEN
    export AWS_ACCESS_KEY_ID="$VAULT_KMS_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$VAULT_KMS_SECRET_ACCESS_KEY" AWS_REGION
    OPEN=0
    try() { # name, the key's address, the call
        local said; AWS_REGION=$(echo "$2" | cut -d: -f4)
        if said=$(aws kms "${@:3}" --key-id "$2" 2>&1 >/dev/null); then echo "$1: ACCEPTED from here"; OPEN=1
        elif [[ "$said" == *"(AccessDeniedException)"* ]]; then echo "$1: refused"
        else echo "$1: no answer that says so: ${said:0:200}"; OPEN=1; fi
    }
    try "the Vault's key" "$VAULT_KMS_KEY_ARN" generate-data-key --key-spec AES_256 --encryption-context app=codecast,workspace=check,purpose=value
    for key in "sign-in:$SIGN_IN_KMS_KEY_ARN" "GitHub App:$GITHUB_APP_KMS_KEY_ARN"; do
        try "the ${key%%:*} key" "${key#*:}" sign --message "$(printf check | base64)" --message-type RAW --signing-algorithm RSASSA_PKCS1_V1_5_SHA_256
    done
    [ "$OPEN" = 0 ] || { echo "Go no further: the address does not decide, or this is the backend's own." >&2; exit 1; }
    ;;
alarm)
    signed_in
    TOPIC="arn:aws:sns:$REGION:$ACCOUNT:$NAME"
    CONFIRMED=$(cloud text sns list-subscriptions-by-topic --topic-arn "$TOPIC" --query "Subscriptions[?Protocol=='email'&&starts_with(SubscriptionArn,'arn:')]|length(@)")
    [ "$CONFIRMED" != 0 ] || { echo "nobody has confirmed AWS's mail, so the alarms reach nobody" >&2; exit 1; }
    SENT=$(cloud text cloudwatch describe-alarm-history --alarm-name "$NAME-refused" --history-item-type Action --start-date "$(node -p 'new Date(Date.now() - 3600000).toISOString()')" --query "AlarmHistoryItems[?contains(HistorySummary,'Successfully executed action')]|length(@)")
    [ "$SENT" != 0 ] || { echo "the refused alarm was not sent in the last hour: ask again until 15 minutes have passed" >&2; exit 1; }
    echo "the refused alarm was sent, to $CONFIRMED confirmed address(es)"
    ;;
*) usage ;;
esac
