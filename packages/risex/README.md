# @dojima/risex

TypeScript helpers for the [RISEx](https://rise.trade) exchange, shared by the app (`app/`) and the keeper (`backend/keeper/`). It is a workspace package (`private: true`), imported as `@dojima/risex` straight from source; there is no build step and it is not published to npm.

| Module | What it does |
|---|---|
| `network.ts` | Mainnet (chain 4153) and testnet (chain 11155931) endpoints, and lookup by name or chain id. |
| `session.ts` | The session-key path used on testnet: faucet, register a signer, place and cancel orders with it. Mainnet is never the default. |
| `orders.ts`, `eip712.ts`, `signature.ts`, `nonces.ts` | Order packing, the RISEx EIP-712 types, permit signatures and nonce bitmaps. |
| `feed.ts` | Public WebSocket feed (order book, trades, oracle) with reconnects. |
| `marketData.ts` | Order book aggregation and market statistics. |
| `builder.ts` | Builder-code fields for tagged orders. |

## Develop

From the repository root:

```sh
npm run typecheck -w @dojima/risex
npm test -w @dojima/risex          # vitest, no network
npm run lint                        # Biome covers this package
```

Unit tests mock every network call.
