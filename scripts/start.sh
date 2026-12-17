#!/bin/sh
# Starts the app. With Litestream configured (LITESTREAM_BUCKET, _ENDPOINT,
# _ACCESS_KEY_ID, _SECRET_ACCESS_KEY + DB_PATH), the database is first restored
# from the backup bucket when the volume has none (a new / lost volume), then
# every change is replicated to the bucket while the app runs.
cd "$(dirname "$0")/.." || exit 1
LS="$PWD/bin/litestream"

if [ -n "$LITESTREAM_BUCKET" ] && [ -n "$DB_PATH" ]; then
  if [ -x "$LS" ]; then
    export LITESTREAM_PATH="${LITESTREAM_PATH:-erp-db}"
    export LITESTREAM_REGION="${LITESTREAM_REGION:-auto}"
    export LITESTREAM_ACTIVE=1
    mkdir -p "$(dirname "$DB_PATH")"
    echo "[litestream] restoring $DB_PATH from the bucket if the volume has no database…"
    "$LS" restore -config litestream.yml -if-db-not-exists -if-replica-exists "$DB_PATH" \
      || echo "[litestream] ⚠️  restore failed — starting with what is on the volume"
    echo "[litestream] replicating $DB_PATH to bucket $LITESTREAM_BUCKET/$LITESTREAM_PATH"
    exec "$LS" replicate -config litestream.yml -exec "sh scripts/server.sh"
  fi
  echo "[litestream] ⚠️  LITESTREAM_BUCKET is set but bin/litestream is missing (download failed at build) — running WITHOUT continuous backup"
fi
exec sh scripts/server.sh
