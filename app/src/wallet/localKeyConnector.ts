import { createConnector } from 'wagmi'
import { getAddress, type Address } from 'viem'
import { LOCAL_KEY_CHAIN, ProviderError, localKeyAddress, localKeyConnected, localKeyProvider, onLocalKeyChange, setLocalKeyConnected, type LocalKeyProvider } from './localKey'

export const LOCAL_KEY_CONNECTOR_ID = 'localKey'

/**
 * The browser-held testnet key as a wagmi connector: "Local key (testnet)" in the wallet picker. It connects only when
 * a key exists (the picker creates one after the warning is acknowledged), reports RISE testnet as its chain and
 * refuses to switch to any other. Signing happens at once, so the app's own review step before each send is the
 * confirmation.
 */
export function localKey() {
  let provider: LocalKeyProvider | undefined
  let unsubscribe: (() => void) | undefined
  return createConnector<LocalKeyProvider>((config) => ({
    id: LOCAL_KEY_CONNECTOR_ID,
    name: 'Local key (testnet)',
    type: 'localKey',
    async connect({ chainId } = {}) {
      if (chainId !== undefined && chainId !== LOCAL_KEY_CHAIN.id) throw new ProviderError(4902, `The local key is for RISE testnet only (chain ${LOCAL_KEY_CHAIN.id})`)
      const address = localKeyAddress()
      if (!address) throw new ProviderError(4100, 'Create or import a local key first')
      setLocalKeyConnected(true)
      // Follow imports and removals made in the wallet panel.
      unsubscribe?.()
      unsubscribe = onLocalKeyChange(() => {
        const next = localKeyAddress()
        if (next) config.emitter.emit('change', { accounts: [next] })
        else config.emitter.emit('disconnect')
      })
      return { accounts: [address] as never, chainId: LOCAL_KEY_CHAIN.id }
    },
    async disconnect() {
      setLocalKeyConnected(false)
      unsubscribe?.()
      unsubscribe = undefined
    },
    async getAccounts() {
      const a = localKeyAddress()
      return a ? [getAddress(a) as Address] : []
    },
    async getChainId() {
      return LOCAL_KEY_CHAIN.id
    },
    async getProvider() {
      provider ??= localKeyProvider()
      return provider
    },
    async isAuthorized() {
      return localKeyConnected()
    },
    async switchChain({ chainId }) {
      if (chainId !== LOCAL_KEY_CHAIN.id) throw new ProviderError(4902, `The local key is for RISE testnet only (chain ${LOCAL_KEY_CHAIN.id})`)
      return config.chains.find((c) => c.id === chainId) ?? (LOCAL_KEY_CHAIN as never)
    },
    onAccountsChanged(accounts) {
      if (accounts.length) config.emitter.emit('change', { accounts: accounts.map((a) => getAddress(a)) })
      else config.emitter.emit('disconnect')
    },
    onChainChanged() {},
    onDisconnect() {
      config.emitter.emit('disconnect')
    },
  }))
}
