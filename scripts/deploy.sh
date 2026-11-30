#!/bin/sh
# Deploys the committed HEAD to the VPS: copy, install, build, install units, restart.
# Usage: scripts/deploy.sh [ssh-host]   (default: the host in NGRAM_DEPLOY_HOST)
# Never touches nginx. The site block is installed once by hand (see README, Operations).
set -eu
HOST=${1:-${NGRAM_DEPLOY_HOST:?set NGRAM_DEPLOY_HOST or pass the ssh host}}
git diff --quiet HEAD || { echo "deploy: commit your changes first (deploys HEAD)"; exit 1; }
git archive --format=tar HEAD | ssh -o BatchMode=yes "$HOST" '
set -eu
install -d -o ngram -g ngram -m 755 /opt/ngram-intercom
install -d -o ngram -g ngram -m 750 /var/lib/ngram-intercom
install -d -o ngram -g ngram -m 700 /var/backups/ngram-intercom
tar -x -C /opt/ngram-intercom -f -
chown -R ngram:ngram /opt/ngram-intercom
cd /opt/ngram-intercom
runuser -u ngram -- env HOME=/var/lib/ngram-intercom npm ci --no-audit --no-fund >/dev/null 2>&1
runuser -u ngram -- env HOME=/var/lib/ngram-intercom npm run build >/dev/null
install -m 644 deploy/ngram-intercom.service deploy/ngram-sync.service deploy/ngram-sync.timer deploy/ngram-backup.service deploy/ngram-backup.timer deploy/ngram-brief.service deploy/ngram-brief.timer deploy/ngram-alert@.service deploy/ngram-watch.service deploy/ngram-watch.timer /etc/systemd/system/
install -m 700 scripts/set-key.sh /usr/local/bin/ngram-set-key
systemctl daemon-reload
systemctl enable --now ngram-intercom.service ngram-sync.timer ngram-backup.timer ngram-brief.timer ngram-watch.timer >/dev/null 2>&1
systemctl restart ngram-intercom.service
sleep 2
systemctl is-active ngram-intercom.service
'
