#!/usr/bin/env bash
# Refresh the CA certificates on a rooted NEEO Brain (see docs/BRAIN_CA_UPDATE.md).
#
# Usage: scripts/update-brain-ca.sh <brain-ip> [ssh-key]
#
# 1. Downloads Mozilla's CA bundle from curl.se on this machine and verifies its SHA-256.
# 2. Replaces the Brain's 2018 p11-kit trust source with it and runs update-ca-trust
#    (fixes curl/OpenSSL, recreates /etc/ssl/certs/ca-certificates.crt).
#    eMudhra/emSign roots are dropped and blocklisted (CVE-2026-111943, eMudhra CA compromise).
# 3. Writes /etc/ssl/node-extra-ca.pem with only the roots Node 8 doesn't ship,
#    then restarts pm2 so the NEEO services pick it up via NODE_EXTRA_CA_CERTS.
#    (The one-time pm2/systemd setup is described in the doc.)
set -euo pipefail

BRAIN=${1:?usage: $0 <brain-ip> [ssh-key]}
KEY=${2:-$HOME/.ssh/neeo_claw_ed25519}
SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes "neeo@$BRAIN")

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

curl -fsS -o "$WORK/cacert.pem" https://curl.se/ca/cacert.pem
curl -fsS -o "$WORK/cacert.pem.sha256" https://curl.se/ca/cacert.pem.sha256
(cd "$WORK" && shasum -a 256 -c cacert.pem.sha256)
SUM=$(cut -d' ' -f1 "$WORK/cacert.pem.sha256")
STAMP=$(grep -m1 'as of:' "$WORK/cacert.pem" | sed 's/.*as of: //')
echo "Mozilla CA data as of: $STAMP"

scp -q -i "$KEY" -o IdentitiesOnly=yes "$WORK/cacert.pem" "neeo@$BRAIN:/tmp/cacert.pem"

"${SSH[@]}" "SUM=$SUM bash -s" <<'REMOTE'
set -euo pipefail
echo "$SUM  /tmp/cacert.pem" | sha256sum -c -

# Split the new bundle. Drop eMudhra/emSign roots (CVE-2026-111943) into a blocklist file,
# and collect the roots Node 8 doesn't already have.
# Node loads NODE_EXTRA_CA_CERTS lazily, so a TLS context must be created to trigger the check,
# and a single duplicate makes Node 8 skip the rest of the file.
W=$(mktemp -d)
awk '/BEGIN CERTIFICATE/{n++; f=sprintf("%s/c%03d.pem", d, n); p=1} p{print >> f} /END CERTIFICATE/{p=0; close(f)}' d="$W" /tmp/cacert.pem
: > "$W/anchor.pem"; : > "$W/blocked.pem"; : > "$W/extra.pem"
for f in "$W"/c*.pem; do
  if openssl x509 -in "$f" -noout -subject | grep -qiE 'emudhra|emsign'; then
    cat "$f" >> "$W/blocked.pem"
    continue
  fi
  cat "$f" >> "$W/anchor.pem"
  if ! NODE_EXTRA_CA_CERTS=$f node -e 'require("tls").createSecureContext()' 2>&1 | grep -q 'Ignoring extra certs'; then
    cat "$f" >> "$W/extra.pem"
  fi
done
echo "roots: $(grep -c BEGIN "$W/anchor.pem") trusted, $(grep -c BEGIN "$W/blocked.pem") eMudhra blocked, $(grep -c BEGIN "$W/extra.pem") new to Node 8"

sudo -n mount -o remount,rw /
trap 'sync; sudo -n mount -o remount,ro /; rm -rf "$W" /tmp/cacert.pem' EXIT

A=/usr/share/ca-certificates/trust-source/anchors
sudo -n rm -f /usr/share/ca-certificates/trust-source/mozilla.trust.p11-kit "$A"/mozilla-cacert-*.pem
sudo -n install -m 0644 -o root -g root "$W/anchor.pem" "$A/mozilla-cacert-$(date -u +%F).pem"
BL=/etc/ca-certificates/trust-source/blacklist
sudo -n rm -f "$BL"/emSign*.pem
if [ -s "$W/blocked.pem" ]; then sudo -n install -m 0644 -o root -g root "$W/blocked.pem" "$BL/emSign-eMudhra.pem"; fi
sudo -n mkdir -p /etc/ssl/certs/java
sudo -n update-ca-trust
sudo -n ln -sfn ../../ca-certificates/extracted/tls-ca-bundle.pem /etc/ssl/certs/ca-certificates.crt
sudo -n install -m 0644 -o root -g root "$W/extra.pem" /etc/ssl/node-extra-ca.pem

if trust list --filter=ca-anchors | grep -qiE 'emsign|emudhra'; then echo "eMudhra root still trusted" >&2; exit 1; fi
curl -sS -o /dev/null -w "curl check: %{http_code}\n" https://valid-isrgrootx2.letsencrypt.org/
sudo -n systemctl restart neeo-pm2
echo "pm2: $(systemctl is-active neeo-pm2)"
REMOTE
