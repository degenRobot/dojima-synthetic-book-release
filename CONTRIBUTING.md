# Contributing

Run `npm ci` and `git submodule update --init --recursive` from the root. Run `scripts/local-ci.sh` before opening a pull request. The contract tests fork RISE testnet and need RPC access.

Keep dependencies pinned in the npm lockfile and Foundry gitlinks. Use dedicated testnet wallets for manual testing. Submit signed transactions only from a test wallet you control.

Run `npm run check:deployment` to compare the ledger with the current proxy implementation slots. Update provenance alongside any address changes. Build from `contracts/` and run `npm run refresh:abis` from the root when changing contract entry points.
