# Repository checks

- Use Node 22 and the committed npm lockfile.
- From the root run `scripts/local-ci.sh` for app, package and Foundry checks.
- Initialize submodules recursively before running Foundry.
- Keep testnet addresses and source provenance in `deploy/testnet.json`.
- Keep wallet and keeper credentials outside version control.
