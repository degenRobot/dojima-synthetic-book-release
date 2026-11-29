import { resolveBookApi } from './bookApi'

export const env = {
  riseTestnetRpc: import.meta.env.VITE_RISE_TESTNET_RPC || 'https://testnet.riselabs.xyz',
  risexTestnetApi: (import.meta.env.VITE_RISEX_TESTNET_API || '/risex-testnet').replace(/\/$/, ''),
  risexTestnetWs: import.meta.env.VITE_RISEX_TESTNET_WS || 'wss://ws.testnet.rise.trade/ws',
  /** RISE testnet node WebSocket, for contract event subscriptions; HTTP polling takes over when it drops. */
  riseTestnetWs: import.meta.env.VITE_RISE_TESTNET_WS || 'wss://testnet.riselabs.xyz/ws',
  bookApi: resolveBookApi(import.meta.env.VITE_BOOK_API),
}
