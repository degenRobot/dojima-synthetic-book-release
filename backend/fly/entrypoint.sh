#!/bin/sh
set -eu
# The Ponder lane keeps its PGlite database (and the RPC cache inside it) in /data/ponder
mkdir -p /data/keys /data/ponder
chown -R node:node /data
# One machine per volume: a fresh container means no earlier process is alive, so journal locks and key locks left
# by a hard stop (their pids may be reused in the new VM) are stale.
rm -f /data/*.lock /data/*.lock.reclaim /data/keys/* 2>/dev/null || true
exec su-exec node "$@"
