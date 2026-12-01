#!/usr/bin/env bash
# Build the bare-metal release tarball: kowloon-<version>.tar.gz + .sha256.
#
#   deploy/build-release.sh <version> <context-dir> <out-dir>
#
# <context-dir> holds the four repos side by side, as CI checks them out:
#   kowloon-server/  kowloon-frontend/  kowloon-client/  kowloon-design/
#
# The files come from the "release" target of Dockerfile.prod, which is the
# image's own file list (stage "app-files") plus deploy/ and the docs -- so
# the tarball always contains exactly what the image runs, minus
# node_modules (sharp is native: people run `npm ci --omit=dev` on their own
# machine). Needs docker with buildx, GNU tar and sha256sum.
set -euo pipefail

if [ $# -ne 3 ]; then
  echo "usage: $0 <version> <context-dir> <out-dir>" >&2
  exit 2
fi

VERSION="${1#v}"
CONTEXT="$(cd "$2" && pwd)"
mkdir -p "$3"
OUT="$(cd "$3" && pwd)"
NAME="kowloon-${VERSION}"

for repo in kowloon-server kowloon-frontend kowloon-client kowloon-design; do
  [ -d "$CONTEXT/$repo" ] || { echo "missing $CONTEXT/$repo" >&2; exit 1; }
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

docker buildx build \
  --file "$CONTEXT/kowloon-server/Dockerfile.prod" \
  --target release \
  --output "type=local,dest=$WORK/$NAME" \
  ${BUILDX_EXTRA_ARGS:-} \
  "$CONTEXT"

# Sanity: the things a server can't run without.
for f in package.json package-lock.json index.js workers/outboxPush.js \
         public/index.html locales/en deploy/systemd/kowloon.target \
         deploy/kowloon.env.example README-BAREMETAL.md; do
  [ -e "$WORK/$NAME/$f" ] || { echo "release is missing $f" >&2; exit 1; }
done
if [ -e "$WORK/$NAME/node_modules" ]; then
  echo "release must not contain node_modules" >&2; exit 1
fi

# Reproducible-ish: fixed order, owner and timestamps (the server commit's
# time when available). Modes normalised so everyone can read the files once
# unpacked as root (the export's top folder is private, 0700, otherwise).
EPOCH="$(git -C "$CONTEXT/kowloon-server" log -1 --format=%ct 2>/dev/null || date +%s)"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$EPOCH" \
    --mode='u+rwX,go+rX,go-w' \
    -C "$WORK" -czf "$OUT/$NAME.tar.gz" "$NAME"

(cd "$OUT" && sha256sum "$NAME.tar.gz" > "$NAME.tar.gz.sha256")
echo "Built $OUT/$NAME.tar.gz"
cat "$OUT/$NAME.tar.gz.sha256"
