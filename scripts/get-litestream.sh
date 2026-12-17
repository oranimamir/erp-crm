#!/bin/sh
# Build step: downloads the Litestream binary into bin/. Never fails the build —
# without it the app runs as before (no continuous backup, logged at start).
VERSION=v0.3.13
cd "$(dirname "$0")/.." || exit 0
[ -x bin/litestream ] && exit 0
case "$(uname -m)" in x86_64) ARCH=amd64 ;; aarch64|arm64) ARCH=arm64 ;; *) echo "[litestream] unknown arch $(uname -m)"; exit 0 ;; esac
URL="https://github.com/benbjohnson/litestream/releases/download/$VERSION/litestream-$VERSION-linux-$ARCH.tar.gz"
mkdir -p bin
node -e "fetch(process.argv[1]).then(r=>{if(!r.ok)throw new Error(r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync('bin/litestream.tgz',Buffer.from(b)))" "$URL" \
  && tar xzf bin/litestream.tgz -C bin litestream && rm -f bin/litestream.tgz && chmod +x bin/litestream \
  && echo "[litestream] $(bin/litestream version) installed" \
  || { echo "[litestream] download failed — continuous backup unavailable"; rm -f bin/litestream.tgz; }
exit 0
