import { defineChain } from 'viem'
import { env } from './env'

export const riseTestnet = defineChain({
  id: 11155931,
  name: 'RISE Testnet',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [env.riseTestnetRpc], webSocket: [env.riseTestnetWs] } },
  blockExplorers: { default: { name: 'Blockscout', url: 'https://explorer.testnet.riselabs.xyz' } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  testnet: true,
})
