// The simulated traders' own wallets: generated on this machine, kept in one mode-600 JSON file (on Fly, the data
// volume) and nowhere else. Keys never leave this module except inside viem accounts, which do not expose them;
// nothing here logs, and errors never quote the file.
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { ConfigError } from '../shared/runtime'

type WalletFile = { version: 1; chainId: number; purpose: string; wallets: { address: string; privateKey: string }[] }

export type WalletStore = {
  accounts: PrivateKeyAccount[]
  /** Wallets created by this call (0 when the file already had enough) */
  created: number
  /** True when the file was readable by others and has been narrowed to mode 600 */
  tightened: boolean
}

const PURPOSE = 'Dojima simulated traders, RISE testnet only. Never fund from or reuse on mainnet.'

/**
 * Loads `count` wallets from `path`, creating the file or appending wallets as needed. A file for another chain, a
 * malformed file, or a key that does not match its address is refused with a message that does not quote it.
 * With `create` false nothing is written and only the wallets already in the file are returned.
 */
export function loadWallets(path: string, count: number, chainId: number, generate: () => Hex = generatePrivateKey, create = true): WalletStore {
  let file: WalletFile | null = null
  let tightened = false
  let raw: string | null = null
  try {
    raw = readFileSync(path, 'utf8')
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw new ConfigError([`SIM_WALLETS_FILE ${path} cannot be read (${e.code ?? 'error'})`])
  }
  if (raw !== null) {
    try {
      file = JSON.parse(raw)
    } catch {
      // JSON.parse quotes the text around the error; that text is key material
      throw new ConfigError([`SIM_WALLETS_FILE ${path} is not valid JSON; move it aside (its contents are not shown)`])
    }
    if (!file || file.version !== 1 || !Array.isArray(file.wallets)) throw new ConfigError([`SIM_WALLETS_FILE ${path} is not a simulated-traders wallet file`])
    if (file.chainId !== chainId) throw new ConfigError([`SIM_WALLETS_FILE ${path} was made for chain ${file.chainId}; this lane runs on ${chainId}`])
    if ((statSync(path).mode & 0o077) !== 0) {
      chmodSync(path, 0o600)
      tightened = true
    }
  }
  const wallets = file?.wallets ?? []
  const accounts = wallets.map((w, i) => {
    if (typeof w.privateKey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(w.privateKey)) throw new ConfigError([`SIM_WALLETS_FILE ${path}: wallet ${i} has a malformed key (not shown)`])
    const account = privateKeyToAccount(w.privateKey as Hex)
    if (account.address.toLowerCase() !== String(w.address).toLowerCase()) throw new ConfigError([`SIM_WALLETS_FILE ${path}: wallet ${i}'s key does not match its address`])
    return account
  })
  let created = 0
  while (create && accounts.length < count) {
    const key = generate()
    const account = privateKeyToAccount(key)
    wallets.push({ address: account.address, privateKey: key })
    accounts.push(account)
    created++
  }
  if (created > 0) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const tmp = `${path}.tmp`
    const out: WalletFile = { version: 1, chainId, purpose: PURPOSE, wallets }
    writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  }
  // A larger file than asked for keeps its extra wallets; they are just not traded with
  return { accounts: accounts.slice(0, count), created, tightened }
}
