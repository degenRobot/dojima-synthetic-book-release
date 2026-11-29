# Deployment provenance

The [ETH proxy](https://explorer.testnet.riselabs.xyz/address/0xb070893EC0a416AC72ddD77D226f9513B327B1f1) and [BTC proxy](https://explorer.testnet.riselabs.xyz/address/0x4CebD759CE967967Ca922eA63B6FB96d8fa4B8fb) point to the implementations installed at block 59,630,370. Both executable runtimes match source commit `6b49af7` after resolving immutables and linked libraries and excluding Solidity metadata. The imported implementations include later changes to liquidation and queue handling and differ from the running code. Broadcast records document historical upgrades.

`contracts/script/synthetic-book/DeployBook.s.sol` creates a new ProxyAdmin and initializes fresh ETH and BTC proxies with opens paused. To simulate deployment on a RISE testnet fork, run the following from `contracts/` using a funded testnet address as the sender.

```sh
forge script script/synthetic-book/DeployBook.s.sol --rpc-url rise_testnet --sender "$TESTNET_SENDER" -j 1 --compute-units-per-second 100
```

A live deployment needs an authorized operator and a RISEx role grant to its ETH proxy. The parameters in the script are initial test settings. The fork command simulates deployment locally.

The [testnet ledger](../deploy/testnet.json) records the original repository commit used for this import and the historical source comparison.
