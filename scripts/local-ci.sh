#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
git submodule update --init --recursive
npm ci
npm run lint
npm run check:links
npm run typecheck
npm test
npm run build
(cd contracts && forge test -j 1 --compute-units-per-second 100)
(
  cd contracts
  sizes="$(mktemp)"
  trap 'rm -f "$sizes"' EXIT
  forge build --sizes --json >"$sizes"
  python3 script/check-sizes.py "$sizes"
)
