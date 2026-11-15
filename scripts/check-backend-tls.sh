#!/usr/bin/env bash
# Checks that a stock Node.js 8.16.2, the runtime of the car app on the head unit, accepts the backend's certificate
# chain and reaches GET /api/health, the way the car will.
#
#   scripts/check-backend-tls.sh <host>        for example: scripts/check-backend-tls.sh copilot.example.org
#
# <host> is the host name of CAR_BACKEND_URL (https://<host>, at the root path). An https:// prefix, a trailing slash
# and a :port are accepted. Run it before pairing the car, and again after any change to the certificate, its issuer
# or whatever terminates TLS in front of the backend.
#
# Why: the car verifies certificates against the roots built into Node.js 8.16.2 and never weakens the check
# (car/src/uplink/https-client.ts). That root list has ISRG Root X1 but not ISRG Root X2, nor Let's Encrypt's newer
# Gen Y roots (Root YR, Root YE): https://raw.githubusercontent.com/nodejs/node/v8.16.2/src/node_root_certs.h and
# https://letsencrypt.org/certificates/. A server that sends a chain ending at one of those roots is refused by the car.
#
# What runs, inside the Docker image node:8.16.2 for linux/amd64 (the image scripts/run-node8.sh uses):
#   1. GET https://<host>/api/health without a User-Agent, as the car sends it; prints the chain the server sent.
#   2. valid-isrgrootx1.letsencrypt.org, the reference: must pass too (--tls-only in car/test/tls-probe.js).
#   3. valid-isrgrootx2.letsencrypt.org, the canary: expected to FAIL with a certificate-chain error, because stock
#      Node.js 8.16.2 lacks ISRG Root X2. That failure shows the runtime has the car's root store; a pass means not.
# Without a Docker daemon it prints how to run the same check in GitHub Actions (tls-check.yml) and exits 3.
#
# Exit status: 0 the car's runtime accepts <host> (and the reference site); 1 it does not (certificate refused, no
# connection, /api/health not 2xx, or the reference site failed); 2 usage; 3 Docker could not run node:8.16.2 here;
# 4 the image is not v8.16.2. The canary's result is printed and never changes the exit status (as in tls-check.yml):
# read it yourself - it should FAIL with a certificate-chain error.
set -euo pipefail

readonly NODE8_VERSION="v8.16.2"
readonly NODE8_IMAGE="node:8.16.2"
readonly REFERENCE="valid-isrgrootx1.letsencrypt.org:443"
readonly CANARY="valid-isrgrootx2.letsencrypt.org:443"

usage() {
  echo "usage: scripts/check-backend-tls.sh <host>   (the host name of CAR_BACKEND_URL, e.g. copilot.example.org)" >&2
  exit 2
}

[ "$#" -eq 1 ] || usage
arg="$1"
if [[ "$arg" == http://* ]]; then
  echo "check-backend-tls: the car only talks https://; give the host name of the https:// address" >&2
  exit 2
fi
address="${arg#https://}"
address="${address%/}"
label='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
if ! [[ "$address" =~ ^$label(\.$label)+(:[0-9]{1,5})?$ ]]; then
  echo "check-backend-tls: '$arg' is not a host name with a dot, optionally with :port" >&2
  echo "  (no path: the backend must be at the root of its address)" >&2
  usage
fi
host="${address%%:*}"
port=443
if [[ "$address" == *:* ]]; then port="${address##*:}"; fi
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  echo "check-backend-tls: port $port is out of range" >&2
  exit 2
fi
shown="$host"
if [ "$port" != 443 ]; then shown="$host:$port"; fi

# The probe is car/test/tls-probe.js, the same file .github/workflows/tls-check.yml runs, mounted read-only.
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly PROBE="$repo_root/car/test/tls-probe.js"
[ -f "$PROBE" ] || { echo "check-backend-tls: $PROBE is missing" >&2; exit 2; }

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
  cat <<EOF
check-backend-tls: Docker does not answer here, and this check runs on Node.js 8.16.2 from the Docker image
$NODE8_IMAGE (Node 8 has no build for Apple Silicon macOS). Run the same check in GitHub Actions instead:

  gh workflow run tls-check.yml -f host=$shown
  gh run watch

Or start Docker and run this script again.
EOF
  exit 3
fi

echo "Checking https://$shown with $NODE8_IMAGE (linux/amd64), as the car's Node.js 8.16.2 does."
status=0
version="$(docker run --rm --platform linux/amd64 "$NODE8_IMAGE" node --version 2>/dev/null || true)"
if [ "$version" != "$NODE8_VERSION" ]; then
  echo "check-backend-tls: the image reports '$version', not $NODE8_VERSION; the result would not show what the car sees" >&2
  exit 4
fi
docker run --rm --platform linux/amd64 -v "$PROBE:/probe/tls-probe.js:ro" "$NODE8_IMAGE" \
  node /probe/tls-probe.js "$host:$port" --tls-only "$REFERENCE" --canary "$CANARY" || status=$?
case "$status" in
  0 | 1) exit "$status" ;;
  2) echo "check-backend-tls: the probe refused its arguments" >&2; exit 2 ;;
  *)
    echo "check-backend-tls: Docker could not run $NODE8_IMAGE (exit status $status); see the message above" >&2
    exit 3
    ;;
esac
