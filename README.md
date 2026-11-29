# Dojima Synthetic Book

ETH and BTC perpetual traders match one another at the RISEx mid. Unmatched orders join one queue per market and are mirrored by a resting post-only order on RISEx. Liquidity providers bear the hedge’s funding, execution and bad-debt costs.

- [Live RISE testnet demo](https://dojima-testnet.vercel.app/#/trade/eth/synthetic)
- [Testnet addresses and deployment provenance](deploy/testnet.json)
- [Standalone screenshots](docs/showcase/README.md)
- [Dojima Finance](https://www.dojima-fi.xyz)

The fee research started with [Papertrade](https://docs.papertrade.xyz/), which prices trades at the venue mid and charges winning closes. This experiment adds a queue and a venue hedge for unmatched size.

## Run locally

Use Node 22 and Foundry.

```sh
git submodule update --init --recursive
npm ci
npm run dev:app
```

Open the URL Vite prints. For the full local testnet stack with an observe-only keeper, see [backend operations](docs/operations.md).

```sh
npm run typecheck
npm test
npm run build
(cd contracts && forge test -j 1 --compute-units-per-second 100)
```

## Design and testnet limits

Read the [contract design](docs/design/synthetic-book-queue.md) and [testnet research](docs/research/book-parameters-2026-11.md). This experiment is unaudited and uses test funds on RISE testnet (chain 11155931). A fresh ETH book router needs RISEx AccessManager role 14 before it can place orders. The BTC book routes through the ETH book. The existing testnet proxies share a ProxyAdmin with other Dojima experiments.

[Deployment notes](docs/deployment.md) record where the running implementations differ from this source.
