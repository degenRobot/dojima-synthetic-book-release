import { readFileSync } from 'node:fs'
import { createPublicClient, http } from 'viem'

const ledger = JSON.parse(readFileSync(new URL('../deploy/testnet.json', import.meta.url), 'utf8'))
const client = createPublicClient({ transport: http(process.env.RISE_TESTNET_RPC || 'https://testnet.riselabs.xyz') })
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
if ((await client.getChainId()) !== ledger.chainId) throw Error('Unexpected RPC chain')

const deployments = [
  ['ETH', ledger.proxies.syntheticBook, ledger.syntheticBook.implementation],
  ['BTC', ledger.syntheticBookBtc.proxy, ledger.syntheticBookBtc.implementation],
]

for (const [name, address, expected] of deployments) {
  const word = await client.getStorageAt({ address, slot })
  const implementation = word && `0x${word.slice(-40)}`
  console.log(`${name}: ${implementation ?? 'missing implementation'}`)
  if (implementation?.toLowerCase() !== expected.toLowerCase()) process.exitCode = 1
}
