#!/bin/sh
# One process (no npx / tsx wrapper in between), so a stop signal from Railway
# or Litestream reaches the server itself and it shuts down cleanly.
cd "$(dirname "$0")/../server" || exit 1
if [ -d node_modules/tsx ]; then
  exec node --import tsx src/index.ts
fi
exec npx tsx src/index.ts
