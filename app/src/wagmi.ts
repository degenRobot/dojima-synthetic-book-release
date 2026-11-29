import { createConfig, http } from 'wagmi'
import { injected } from 'wagmi/connectors'
import { riseTestnet } from './config/chain'
import { localKey } from './wallet/localKeyConnector'

export const wagmiConfig = createConfig({
  chains: [riseTestnet],
  connectors: [injected(), localKey()],
  transports: { [riseTestnet.id]: http() },
})

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig
  }
}
