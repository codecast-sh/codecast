#!/bin/bash
# Sets up the key service in AWS: a KMS key for the Vault, a KMS key that signs
# sign-in tokens, one that holds the GitHub App's private key, one user that may
# only make and unwrap data keys with the first and sign with the others, from
# the backend's address, and the alarms.
# docs/architecture/vault.md "Moving to the key service" says when to run it.
#
#   scripts/vault-kms-setup.sh --profile <aws profile> --account <12 digits> --ip <backend address> --alarm-email <address> --env-file <new file> [--github-app-key <file.pem>] [--apply]
#
# Without --apply it reads who it would run as and prints the policies, and
# creates nothing. With it, each thing that exists already is kept as it is, so
# a run that stopped half way can be repeated. The user's access key goes from
# AWS straight into --env-file (mode 600, for `convex env set --from-file`) and
# is never printed. GitHub makes the App's key and hands it out as a file, so that
# one is imported: scripts/github-app-key.mjs wraps it here for KMS alone. Without
# --github-app-key there is no third key. Undo: "Undoing it" in the same document.
set -euo pipefail

NAME=codecast-vault
SIGN_NAME=codecast-sign-in
APP_NAME=codecast-github-app
REGION=us-east-1
PROFILE="" ACCOUNT="" IP="" EMAIL="" ENV_FILE="" APP_PEM="" APPLY=no
# Unwraps in five minutes that set off the volume alarm. A guess until a week of
# real use is on the graph: then set it to about three times the busiest five minutes.
VOLUME=20000
# The same for sign-ins and refreshes, a guess too: each open window refreshes when it connects again.
SIGNING=20000
usage() { sed -n '2,16p' "$0" >&2; exit 2; }
while [ $# -gt 0 ]; do
    case "$1" in
        --profile) PROFILE="${2:-}"; shift 2 ;;
        --account) ACCOUNT="${2:-}"; shift 2 ;;
        --ip) IP="${2:-}"; shift 2 ;;
        --alarm-email) EMAIL="${2:-}"; shift 2 ;;
        --env-file) ENV_FILE="${2:-}"; shift 2 ;;
        --github-app-key) APP_PEM="${2:-}"; [ -n "$APP_PEM" ] || usage; shift 2 ;;
        --region) REGION="${2:-}"; shift 2 ;;
        --volume) VOLUME="${2:-}"; shift 2 ;;
        --signing) SIGNING="${2:-}"; shift 2 ;;
        --apply) APPLY=yes; shift ;;
        *) usage ;;
    esac
done
[ -n "$PROFILE" ] && [ -n "$ENV_FILE" ] || usage
[[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || { echo "--account takes the 12 digit account the key goes in" >&2; exit 2; }
[[ "$IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "--ip takes one IPv4 address" >&2; exit 2; }
[[ "$EMAIL" == *@*.* ]] || { echo "--alarm-email takes an address" >&2; exit 2; }
[[ "$VOLUME$SIGNING" =~ ^[0-9]+$ ]] || { echo "--volume and --signing take a number" >&2; exit 2; }
[ ! -e "$ENV_FILE" ] || { echo "$ENV_FILE exists: name a new file" >&2; exit 2; }
if git -C "$(dirname "$ENV_FILE")" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "--env-file is inside a checkout, where a commit could publish it" >&2; exit 2
fi

APP_KEY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/github-app-key.mjs"
APP_PRINT=""
if [ -n "$APP_PEM" ]; then APP_PRINT=$(node "$APP_KEY" fingerprint "$APP_PEM") || exit 2; fi

cloud() { aws --profile "$PROFILE" --region "$REGION" --output text "$@"; }
here=$(cloud sts get-caller-identity --query Account)
[ "$here" = "$ACCOUNT" ] || { echo "profile $PROFILE is account $here, not $ACCOUNT" >&2; exit 1; }

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
USER_ARN="arn:aws:iam::$ACCOUNT:user/$NAME"
TRAIL="$NAME" LOGS="/$NAME/cloudtrail" BUCKET="$NAME-trail-$ACCOUNT" TOPIC_ARN="arn:aws:sns:$REGION:$ACCOUNT:$NAME"
TRAIL_ARN="arn:aws:cloudtrail:$REGION:$ACCOUNT:trail/$TRAIL"

# Each key's own policy is the whole grant: the user has no IAM policy, and the
# account's administrators can manage the key but not use it. An administrator
# can still rewrite this policy, which sets off an alarm.
cat > "$work/key.json" <<EOF
{ "Version": "2012-10-17", "Statement": [
  { "Sid": "ManageNotUse", "Effect": "Allow", "Principal": { "AWS": "arn:aws:iam::$ACCOUNT:root" }, "Resource": "*",
    "Action": ["kms:Describe*", "kms:Get*", "kms:List*", "kms:PutKeyPolicy", "kms:EnableKey", "kms:DisableKey", "kms:EnableKeyRotation", "kms:RotateKeyOnDemand",
      "kms:UpdateKeyDescription", "kms:CreateAlias", "kms:UpdateAlias", "kms:DeleteAlias", "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion"] },
  { "Sid": "BackendDataKeys", "Effect": "Allow", "Principal": { "AWS": "$USER_ARN" }, "Resource": "*",
    "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
    "Condition": {
      "IpAddress": { "aws:SourceIp": "$IP/32" },
      "Bool": { "aws:SecureTransport": "true" },
      "StringEquals": { "kms:EncryptionContext:app": "codecast", "kms:EncryptionContext:purpose": ["value", "digest"] },
      "Null": { "kms:EncryptionContext:workspace": "false" },
      "ForAllValues:StringEquals": { "kms:EncryptionContextKeys": ["app", "workspace", "purpose"] } } }
] }
EOF
# The same for the signing key. Signing takes no encryption context, so who may
# ask, from where and for which kind of signature is all a policy can say.
cat > "$work/sign.json" <<EOF
{ "Version": "2012-10-17", "Statement": [
  { "Sid": "ManageNotUse", "Effect": "Allow", "Principal": { "AWS": "arn:aws:iam::$ACCOUNT:root" }, "Resource": "*",
    "Action": ["kms:Describe*", "kms:Get*", "kms:List*", "kms:PutKeyPolicy", "kms:EnableKey", "kms:DisableKey",
      "kms:UpdateKeyDescription", "kms:CreateAlias", "kms:UpdateAlias", "kms:DeleteAlias", "kms:TagResource", "kms:UntagResource", "kms:ScheduleKeyDeletion", "kms:CancelKeyDeletion"] },
  { "Sid": "BackendSignIns", "Effect": "Allow", "Principal": { "AWS": "$USER_ARN" }, "Resource": "*",
    "Action": "kms:Sign",
    "Condition": {
      "IpAddress": { "aws:SourceIp": "$IP/32" },
      "Bool": { "aws:SecureTransport": "true" },
      "StringEquals": { "kms:SigningAlgorithm": "RSASSA_PKCS1_V1_5_SHA_256", "kms:MessageType": "RAW" } } }
] }
EOF
# The App's key has the same policy. Its administrators may also import it: KMS
# takes no other key's material for it once it has been imported.
sed 's/"kms:CancelKeyDeletion"\]/"kms:CancelKeyDeletion", "kms:GetParametersForImport", "kms:ImportKeyMaterial", "kms:DeleteImportedKeyMaterial"]/; s/"BackendSignIns"/"BackendGitHubApp"/' "$work/sign.json" > "$work/app.json"
cat > "$work/bucket.json" <<EOF
{ "Version": "2012-10-17", "Statement": [
  { "Effect": "Allow", "Principal": { "Service": "cloudtrail.amazonaws.com" }, "Action": "s3:GetBucketAcl", "Resource": "arn:aws:s3:::$BUCKET", "Condition": { "StringEquals": { "aws:SourceArn": "$TRAIL_ARN" } } },
  { "Effect": "Allow", "Principal": { "Service": "cloudtrail.amazonaws.com" }, "Action": "s3:PutObject", "Resource": "arn:aws:s3:::$BUCKET/AWSLogs/$ACCOUNT/*", "Condition": { "StringEquals": { "s3:x-amz-acl": "bucket-owner-full-control", "aws:SourceArn": "$TRAIL_ARN" } } }
] }
EOF
cat > "$work/assume.json" <<EOF
{ "Version": "2012-10-17", "Statement": [ { "Effect": "Allow", "Principal": { "Service": "cloudtrail.amazonaws.com" }, "Action": "sts:AssumeRole" } ] }
EOF
cat > "$work/logs.json" <<EOF
{ "Version": "2012-10-17", "Statement": [ { "Effect": "Allow", "Action": ["logs:CreateLogStream", "logs:PutLogEvents"], "Resource": "arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOGS:*" } ] }
EOF

if [ "$APPLY" = no ]; then
    echo "Account $ACCOUNT, region $REGION. Nothing was created. The Vault key's policy:"
    cat "$work/key.json"
    echo "The signing key's policy:"
    cat "$work/sign.json"
    if [ -n "$APP_PEM" ]; then
        echo "The GitHub App key's policy:"
        cat "$work/app.json"
        echo "The key in $APP_PEM would be imported. GitHub shows this fingerprint beside it: SHA256:$APP_PRINT"
    fi
    echo "Also: user $NAME with one access key, trail $TRAIL to bucket $BUCKET and log group $LOGS, topic $NAME to the address given, and five alarms: refused, elsewhere, changed, volume (over $VOLUME unwraps in 5 minutes), signing (over $SIGNING tokens in 5 minutes)."
    exit 0
fi

echo "user"
cloud iam get-user --user-name "$NAME" >/dev/null 2>&1 || { cloud iam create-user --user-name "$NAME" >/dev/null; cloud iam wait user-exists --user-name "$NAME"; sleep 15; }

key() { # alias, description, policy file, more options: the key's id, made unless the alias exists
    local id
    id=$(cloud kms list-aliases --query "Aliases[?AliasName=='alias/$1'].TargetKeyId | [0]")
    if [ "$id" = None ]; then
        id=$(cloud kms create-key --description "$2" --policy "file://$3" "${@:4}" --query KeyMetadata.KeyId)
        cloud kms create-alias --alias-name "alias/$1" --target-key-id "$id"
    fi
    echo "$id"
}
echo "keys"
KEY_ID=$(key "$NAME" "Codecast Vault master key" "$work/key.json")
SIGN_ID=$(key "$SIGN_NAME" "Codecast sign-in tokens" "$work/sign.json" --key-spec RSA_2048 --key-usage SIGN_VERIFY)
# AWS replaces the key's material each year under the same id: nothing stored changes.
cloud kms enable-key-rotation --key-id "$KEY_ID"
KEY_ARN="arn:aws:kms:$REGION:$ACCOUNT:key/$KEY_ID"
SIGN_ARN="arn:aws:kms:$REGION:$ACCOUNT:key/$SIGN_ID"
# The signing key's public half, as the key set the backend publishes.
JWKS=$(cloud kms get-public-key --key-id "$SIGN_ID" --query PublicKey | node -e '
    const der = Buffer.from(require("fs").readFileSync(0, "utf8").trim(), "base64");
    const jwk = require("crypto").createPublicKey({ key: der, format: "der", type: "spki" }).export({ format: "jwk" });
    console.log(JSON.stringify({ keys: [{ kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", use: "sig", kid: process.argv[1] }] }));' "$SIGN_ID")

APP_ARN=""
if [ -n "$APP_PEM" ]; then
    APP_ID=$(key "$APP_NAME" "Codecast GitHub App" "$work/app.json" --key-spec RSA_2048 --key-usage SIGN_VERIFY --origin EXTERNAL)
    if [ "$(cloud kms describe-key --key-id "$APP_ID" --query KeyMetadata.KeyState)" = PendingImport ]; then
        cloud kms get-parameters-for-import --key-id "$APP_ID" --wrapping-algorithm RSA_AES_KEY_WRAP_SHA_256 --wrapping-key-spec RSA_4096 --query "[PublicKey,ImportToken]" > "$work/import"
        cut -f1 "$work/import" > "$work/wrapping-key"
        cut -f2 "$work/import" | node -e 'process.stdout.write(Buffer.from(require("fs").readFileSync(0, "utf8").trim(), "base64"))' > "$work/token"
        node "$APP_KEY" wrap "$APP_PEM" "$work/wrapping-key" "$work/material"
        cloud kms import-key-material --key-id "$APP_ID" --encrypted-key-material "fileb://$work/material" --import-token "fileb://$work/token" --expiration-model KEY_MATERIAL_DOES_NOT_EXPIRE >/dev/null
    fi
    cloud kms get-public-key --key-id "$APP_ID" --query PublicKey > "$work/app-public"
    [ "$(node "$APP_KEY" fingerprint-public "$work/app-public")" = "$APP_PRINT" ] || { echo "alias/$APP_NAME holds another key than $APP_PEM: see \"Replacing the GitHub App's key\" in the document" >&2; exit 1; }
    APP_ARN="arn:aws:kms:$REGION:$ACCOUNT:key/$APP_ID"
    echo "The GitHub App's key is in KMS as $APP_ARN, fingerprint SHA256:$APP_PRINT."
fi

echo "trail"
if ! cloud s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
    if [ "$REGION" = us-east-1 ]; then cloud s3api create-bucket --bucket "$BUCKET" >/dev/null
    else cloud s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null; fi
fi
cloud s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
cloud s3api put-bucket-policy --bucket "$BUCKET" --policy "file://$work/bucket.json"
cloud logs create-log-group --log-group-name "$LOGS" 2>/dev/null || true
cloud logs put-retention-policy --log-group-name "$LOGS" --retention-in-days 90
cloud iam get-role --role-name "$NAME-trail" >/dev/null 2>&1 || { cloud iam create-role --role-name "$NAME-trail" --assume-role-policy-document "file://$work/assume.json" >/dev/null; sleep 15; }
cloud iam put-role-policy --role-name "$NAME-trail" --policy-name logs --policy-document "file://$work/logs.json"
cloud cloudtrail get-trail --name "$TRAIL" >/dev/null 2>&1 || cloud cloudtrail create-trail --name "$TRAIL" --s3-bucket-name "$BUCKET" --is-multi-region-trail --enable-log-file-validation \
    --cloud-watch-logs-log-group-arn "arn:aws:logs:$REGION:$ACCOUNT:log-group:$LOGS:*" --cloud-watch-logs-role-arn "arn:aws:iam::$ACCOUNT:role/$NAME-trail" >/dev/null
cloud cloudtrail start-logging --name "$TRAIL"

echo "alarms"
cloud sns create-topic --name "$NAME" >/dev/null
cloud sns list-subscriptions-by-topic --topic-arn "$TOPIC_ARN" --query "Subscriptions[].Endpoint" | tr '\t' '\n' | grep -qxF "$EMAIL" ||
    cloud sns subscribe --topic-arn "$TOPIC_ARN" --protocol email --notification-endpoint "$EMAIL" >/dev/null
alarm() { # name, threshold, filter pattern
    cloud logs put-metric-filter --log-group-name "$LOGS" --filter-name "$1" --filter-pattern "$3" \
        --metric-transformations "metricName=$1,metricNamespace=$NAME,metricValue=1,defaultValue=0"
    cloud cloudwatch put-metric-alarm --alarm-name "$NAME-$1" --namespace "$NAME" --metric-name "$1" --statistic Sum --period 300 --evaluation-periods 1 \
        --threshold "$2" --comparison-operator GreaterThanThreshold --treat-missing-data notBreaching --alarm-actions "$TOPIC_ARN"
}
# The user's key tried from another address, on another key, or for anything else.
alarm refused 0 "{ (\$.userIdentity.arn = \"$USER_ARN\") && (\$.errorCode = \"*AccessDenied*\") }"
# Anyone else unwrapping or signing with these keys.
alarm elsewhere 0 "{ (\$.eventSource = \"kms.amazonaws.com\") && (\$.eventName = \"Decrypt\" || \$.eventName = \"Sign\") && (\$.resources[0].ARN = \"$KEY_ARN\" || \$.resources[0].ARN = \"$SIGN_ARN\"${APP_ARN:+ || \$.resources[0].ARN = \"$APP_ARN\"}) && (\$.userIdentity.arn != \"$USER_ARN\") }"
# A key's policy or life, the user's access keys, or the trail itself changed.
alarm changed 0 "{ (\$.eventName = \"PutKeyPolicy\") || (\$.eventName = \"DisableKey\") || (\$.eventName = \"ScheduleKeyDeletion\") || (\$.eventName = \"ImportKeyMaterial\") || (\$.eventName = \"DeleteImportedKeyMaterial\") || (\$.eventName = \"CreateGrant\" && \$.eventSource = \"kms.amazonaws.com\") || (\$.eventName = \"CreateAccessKey\" && \$.requestParameters.userName = \"$NAME\") || (\$.eventName = \"StopLogging\") || (\$.eventName = \"DeleteTrail\") || (\$.eventName = \"UpdateTrail\") }"
alarm signing "$SIGNING" "{ (\$.eventName = \"Sign\") && (\$.userIdentity.arn = \"$USER_ARN\") }"
alarm volume "$VOLUME" "{ (\$.eventName = \"Decrypt\") && (\$.userIdentity.arn = \"$USER_ARN\") }"

echo "access key"
HELD=$(cloud iam list-access-keys --user-name "$NAME" --query "length(AccessKeyMetadata)")
if [ "$HELD" != 0 ]; then
    echo "The user already has an access key, so none was made and $ENV_FILE was not written. To replace it, follow \"Replacing the access key\" in the document."
else
    (umask 077; printf "VAULT_KMS_KEY_ARN='%s'\nSIGN_IN_KMS_KEY_ARN='%s'\nSIGN_IN_JWKS='%s'\n" "$KEY_ARN" "$SIGN_ARN" "$JWKS" > "$ENV_FILE"
     cloud iam create-access-key --user-name "$NAME" --query "AccessKey.[AccessKeyId,SecretAccessKey]" |
        while IFS=$'\t' read -r id secret; do printf "VAULT_KMS_ACCESS_KEY_ID='%s'\nVAULT_KMS_SECRET_ACCESS_KEY='%s'\n" "$id" "$secret"; done >> "$ENV_FILE")
    [ -z "$APP_ARN" ] || printf "GITHUB_APP_KMS_KEY_ARN='%s'\n" "$APP_ARN" >> "$ENV_FILE"
    [ "$(grep -c "='..*'$" "$ENV_FILE")" = "$([ -n "$APP_ARN" ] && echo 6 || echo 5)" ] || { echo "$ENV_FILE is incomplete: delete the user's access key and run this again" >&2; exit 1; }
    echo "Wrote the keys' addresses, the public signing key and the access key to $ENV_FILE. Delete it once it is set."
fi
echo "Done. Confirm the subscription AWS just mailed to $EMAIL, or the alarms reach nobody."
