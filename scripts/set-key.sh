#!/bin/sh
# Sets one KEY=value line in the ngram-intercom env file without the value
# appearing in shell history, process lists or terminal output.
# Usage (as root): ngram-set-key INTERCOM_TOKEN
set -eu
ENV_FILE=${NGRAM_ENV_FILE:-/etc/ngram-intercom/ngram.env}
key=${1:-}
case "$key" in
  INTERCOM_TOKEN|ANTHROPIC_API_KEY|HASH_SECRET|INTERCOM_APP_ID|INTERCOM_REGION|SMTP_URL) ;;
  *) echo "usage: ngram-set-key INTERCOM_TOKEN|ANTHROPIC_API_KEY|HASH_SECRET|INTERCOM_APP_ID|INTERCOM_REGION" >&2; exit 2 ;;
esac
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE" >&2; exit 1; }
printf 'Paste value for %s (input hidden), then press Enter: ' "$key" >&2
stty -echo 2>/dev/null || true
IFS= read -r value
stty echo 2>/dev/null || true
printf '\n' >&2
value=$(printf '%s' "$value" | tr -d '\r\n\t ')
[ -n "$value" ] || { echo "empty value, nothing changed" >&2; exit 1; }
tmp=$(mktemp "$ENV_FILE.XXXXXX")
grep -v "^$key=" "$ENV_FILE" > "$tmp" || true
printf '%s=%s\n' "$key" "$value" >> "$tmp"
chown --reference="$ENV_FILE" "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$ENV_FILE"
echo "$key saved (${#value} characters) in $ENV_FILE" >&2
