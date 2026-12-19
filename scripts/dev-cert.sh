#!/usr/bin/env bash
# Development HTTPS certificates for testing on phones in the LAN.
#
#   data/certs/dev-ca.crt   local certificate authority: install it ONCE on each phone
#   data/certs/dev.crt/key  server certificate for localhost + the LAN IP, signed by that CA
#
# Phones need a trusted certificate (not just "Proceed anyway") for the service worker,
# which makes the counter app open and keep working without network.
# The CA is kept; only the server certificate is renewed when the LAN IP changes.
set -euo pipefail

dir="${1:-data/certs}"
ip="${2:-}"
mkdir -p "$dir"
cd "$dir"

if [ ! -f dev-ca.crt ] || [ ! -f dev-ca.key ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -sha256 \
    -subj "/CN=Inventar Dev CA/O=Inventar dev" \
    -keyout dev-ca.key -out dev-ca.crt \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
  chmod 600 dev-ca.key
  rm -f dev.crt dev.key
  echo "Created $dir/dev-ca.crt (install it on the phones: see README)"
fi

needs_leaf=0
if [ ! -f dev.crt ] || [ ! -f dev.key ]; then
  needs_leaf=1
elif ! openssl verify -CAfile dev-ca.crt dev.crt >/dev/null 2>&1; then
  needs_leaf=1 # old self-signed certificate, or signed by a different CA
elif [ -n "$ip" ] && ! openssl x509 -in dev.crt -noout -ext subjectAltName 2>/dev/null | grep -qF "IP Address:$ip"; then
  needs_leaf=1 # LAN IP changed
elif ! openssl x509 -in dev.crt -noout -checkend $((14 * 86400)) >/dev/null 2>&1; then
  needs_leaf=1 # expires within 14 days
fi

if [ "$needs_leaf" = 1 ]; then
  san="DNS:localhost,IP:127.0.0.1${ip:+,IP:$ip}"
  ext=$(mktemp)
  trap 'rm -f "$ext" dev.csr' EXIT
  cat >"$ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$san
EOF
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=inventar-dev" -keyout dev.key -out dev.csr 2>/dev/null
  # 397 days: the longest validity browsers accept for server certificates.
  openssl x509 -req -in dev.csr -CA dev-ca.crt -CAkey dev-ca.key -CAcreateserial \
    -days 397 -sha256 -extfile "$ext" -out dev.crt 2>/dev/null
  chmod 644 dev.key # read by the container user
  echo "Created $dir/dev.crt for $san"
fi
