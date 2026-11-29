# Testnet backend

Run `npm run dev` for the app, local read-only API and an ETH keeper in observe mode. Run `npm run dev:app` to run the app straight against RISE testnet RPC with the indexer disabled (no backend required; recent fills fall back to a 5,000-block RPC scan and resting fills can be settled manually with **Update the book**). Set `VITE_BOOK_API` to connect a read API (or `VITE_BOOK_API=off` to disable it explicitly). The default local API listens on port 8080 and reads the two markets in [the testnet ledger](../deploy/testnet.json).

The API serves `/live`, `/health`, `/book`, `/book/readiness`, `/book/activity`, `/book/summary`, `/book/queue`, `/book/fills`, `/book/traders`, `/book/pool/history`, `/book/pool/flows` and `/book/sim`. Use `market=BTC` on state, fills and pool routes for the routed book. Responses include coverage so callers can distinguish partial backfill from a complete answer. Set `PONDER_URL` to a compatible external Ponder index to serve historical liquidation episodes under `/book/pool/episodes`.

The [Fly manifest](../backend/fly/services.testnet.json) starts the read API and ETH and BTC keepers. Simulated traders are opt-in. Each keeper observes by default and the supervisor gives each execute lane only its own testnet key. Before any service cutover, verify the new readers against the existing API and stop the old writer for a market before enabling the new one. See the [keeper](../backend/keeper/book/README.md) and [simulator](../backend/keeper/sim/README.md) for configuration and fork rehearsals.

Build from the repository root with `docker build -f backend/fly/Dockerfile .`. The app can use `app/` as its Vercel root (with no `VITE_BOOK_API` set, it runs as a static RPC-only demo). It sends a `noindex` header so search engines do not index the testnet app.

## Fork rehearsals

Start one local Anvil process per rehearsal. These fork blocks passed the imported tests.

```sh
anvil --host 127.0.0.1 --port 18603 --fork-url https://testnet.riselabs.xyz --fork-block-number 60552011 --auto-impersonate
anvil --host 127.0.0.1 --port 18604 --fork-url https://testnet.riselabs.xyz --fork-block-number 60487211 --auto-impersonate
```

In separate terminals, run the matching rehearsal against each fork.

```sh
FORK_RPC=http://127.0.0.1:18603 npm run rehearse:book -w @dojima/keeper
FORK_RPC=http://127.0.0.1:18604 npm run rehearse:sim -w @dojima/keeper
```

The rehearse scripts use public Anvil test accounts. They require specific venue conditions, including a flat book and a sufficiently wide ETH spread for the book rehearsal. Use a block with suitable depth on both markets for the simulator.
