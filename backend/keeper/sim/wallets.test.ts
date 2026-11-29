import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError } from '../shared/runtime'
import { loadWallets } from './wallets'

const dir = () => mkdtempSync(join(tmpdir(), 'sim-wallets-'))
// Hardhat's well-known development keys: public test values, never funded on any real network
const KEYS = ['0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'] as const
const fixed = () => {
  let i = 0
  return () => KEYS[i++]
}

describe('loadWallets', () => {
  it('creates the file at mode 600 and returns the same wallets on reload', () => {
    const path = join(dir(), 'nested', 'sim.json')
    const first = loadWallets(path, 2, 11155931, fixed())
    expect(first.created).toBe(2)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const again = loadWallets(path, 2, 11155931, () => {
      throw Error('must not generate')
    })
    expect(again.created).toBe(0)
    expect(again.accounts.map((a) => a.address)).toEqual(first.accounts.map((a) => a.address))
  })

  it('appends wallets when asked for more and keeps extras when asked for fewer', () => {
    const path = join(dir(), 'sim.json')
    const gen = fixed()
    const two = loadWallets(path, 2, 11155931, gen)
    const three = loadWallets(path, 3, 11155931, gen)
    expect(three.created).toBe(1)
    expect(three.accounts.slice(0, 2).map((a) => a.address)).toEqual(two.accounts.map((a) => a.address))
    expect(loadWallets(path, 1, 11155931).accounts).toHaveLength(1)
    expect(JSON.parse(readFileSync(path, 'utf8')).wallets).toHaveLength(3)
  })

  it('does not write anything when create is false', () => {
    const path = join(dir(), 'sim.json')
    expect(loadWallets(path, 2, 11155931, fixed(), false)).toMatchObject({ created: 0, accounts: [] })
    expect(() => statSync(path)).toThrow()
  })

  it('accounts do not expose the key', () => {
    const { accounts } = loadWallets(join(dir(), 'sim.json'), 1, 11155931, fixed())
    expect(JSON.stringify(accounts[0])).not.toContain(KEYS[0].slice(2))
  })

  it('narrows a file others can read to mode 600', () => {
    const path = join(dir(), 'sim.json')
    loadWallets(path, 1, 11155931, fixed())
    chmodSync(path, 0o644)
    expect(loadWallets(path, 1, 11155931).tightened).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('refuses another chain, a broken file and a key that does not match, without quoting the file', () => {
    const path = join(dir(), 'sim.json')
    loadWallets(path, 1, 11155931, fixed())
    expect(() => loadWallets(path, 1, 4153)).toThrow(/made for chain 11155931/)

    writeFileSync(path, `{"version":1,"wallets":[{"privateKey":"${KEYS[1]}"`, { mode: 0o600 })
    try {
      loadWallets(path, 1, 11155931)
      throw Error('expected ConfigError')
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      expect(String((e as Error).message)).not.toContain(KEYS[1].slice(2, 20))
    }

    writeFileSync(path, JSON.stringify({ version: 1, chainId: 11155931, wallets: [{ address: '0x0000000000000000000000000000000000000001', privateKey: KEYS[2] }] }), { mode: 0o600 })
    expect(() => loadWallets(path, 1, 11155931)).toThrow(/does not match its address/)
  })
})
