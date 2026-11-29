import { describe, expect, it } from 'vitest'
import type { Address, Hex } from 'viem'
import { toEventSelector } from 'viem'
import { LogStream, WatchList, accountTopic, admissibleAddress, topicAccount, type StreamFilter, type StreamLog } from './stream'
import { laneConfig } from './runtime'
import { until, wsStub } from './ws-stub'

const perps = '0x6B3cb699940a1A1814c71b8260a01eaC86f26572' as Address
const manager = '0xE5BAc987B1928373a944B9D7cbF6830d4C37146d' as Address
const account = '0xa93fc0534DB9788cDB65617280F45Fc715053C56' as Address
const topic0 = `0x${'1a'.repeat(32)}` as Hex

describe('log stream', () => {
  it('subscribes heads and filters, delivers each log once, follows a changed filter set and reconnects after a pass', async () => {
    const stub = await wsStub()
    const events: string[] = []
    const logs: StreamLog[] = []
    const heads: number[] = []
    const order: string[] = []
    let accounts = [account]
    const filters = (): StreamFilter[] => [
      { id: 'suite', address: [manager] },
      { id: 'venue', address: perps, topics: [null, accounts.map(accountTopic)] },
    ]
    const stream = new LogStream({
      url: stub.url,
      filters,
      onLog: (l) => void logs.push(l),
      onHead: (b) => void heads.push(b),
      onReconnect: async () => void order.push('pass'),
      log: (event) => void events.push(event),
      backoffMs: 10,
      staleMs: 60_000,
    })
    try {
      stream.start()
      const first = await stub.nextSocket(0)
      await until(() => first.messages.length === 3, 5000, 'three subscribe requests')
      const requests = first.messages.map((m) => JSON.parse(m))
      expect(requests[0].params).toEqual(['newHeads'])
      expect(requests[1].params).toEqual(['logs', { address: [manager] }])
      // The venue filter names our accounts in topic 1, so the chain-wide stream never reaches this process
      expect(requests[2].params).toEqual(['logs', { address: perps, topics: [null, [accountTopic(account)]] }])
      requests.forEach((r, i) => first.send(JSON.stringify({ jsonrpc: '2.0', id: r.id, result: `0xsub${i}` })))
      await until(() => events.filter((e) => e === 'stream_subscribed').length === 3, 5000, 'subscribed')
      const push = (subscription: string, result: unknown) =>
        first.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription, result } }))
      const fill = { address: perps, topics: [topic0, accountTopic(account)], data: '0x', blockHash: null, blockNumber: '0x10', blockTimestamp: '0x6af6bf90', transactionHash: `0x${'ab'.repeat(32)}`, logIndex: '0x11' }
      push('0xsub0', { number: '0x10' })
      push('0xsub2', fill)
      push('0xsub2', fill)
      push('0xsub2', { ...fill, logIndex: '0x12' })
      push('0xsub2', { address: perps })
      await until(() => stream.stats.frames === 8, 5000, 'frames')
      expect(heads).toEqual([16])
      expect(logs).toHaveLength(2)
      expect(logs[0]).toMatchObject({ filter: 'venue', block: 16, blockTimestamp: 0x6af6bf90, address: perps })
      expect(topicAccount(logs[0].topics)).toBe(account)
      expect(stream.stats).toMatchObject({ logs: 2, duplicates: 1, parseFailures: 1, heads: 1 })

      // A newly discovered account: the log subscriptions are dropped and opened again, heads stay
      accounts = [account, manager]
      stream.resubscribe()
      await until(() => first.messages.length === 7, 5000, 'resubscribe requests')
      const again = first.messages.slice(3).map((m) => JSON.parse(m))
      expect(again.filter((r) => r.method === 'eth_unsubscribe').map((r) => r.params[0]).sort()).toEqual(['0xsub1', '0xsub2'])
      expect(again.find((r) => r.method === 'eth_subscribe' && r.params[1].topics).params[1].topics[1]).toHaveLength(2)

      // The node drops the socket: a full pass runs before the new subscriptions
      first.close(1012)
      const second = await stub.nextSocket(1)
      await until(() => second.messages.length === 3, 5000, 'subscribe on the new socket')
      expect(order).toEqual(['pass'])
      expect(stream.stats.reconnects).toBe(1)
    } finally {
      stream.stop()
      await stub.close()
    }
  })

  it('reads the account from topic 1 only when it is an address', () => {
    expect(topicAccount([topic0, accountTopic(account)])).toBe(account)
    expect(topicAccount([topic0, `0x${'ff'.repeat(32)}` as Hex])).toBeNull()
    expect(topicAccount([topic0])).toBeNull()
  })
})

describe('watch-list admission (review M-4)', () => {
  const opened = toEventSelector('event AccountOpened(address indexed account,address indexed borrower,address tradingSigner)')
  const operatorSet = toEventSelector('event OperatorSet(address indexed borrower,address indexed operator,bool approved)')
  const traded = toEventSelector('event Traded(address indexed trader, int256 sizeDelta, uint256 price, int256 newSize, int256 realizedPnl, uint256 fee)')
  const margin = toEventSelector('event MarginDeposited(address indexed trader, uint256 amount)')
  const book = '0xb070893EC0a416AC72ddD77D226f9513B327B1f1' as Address
  const stranger = '0x4444444444444444444444444444444444444444' as Address
  it('takes an account only from the manager\'s own AccountOpened', () => {
    expect(admissibleAddress({ address: manager, topics: [opened, accountTopic(account)] }, manager, opened)).toBe(account)
    // Permissionless setOperator puts its caller in topic 1 on the same contract
    expect(admissibleAddress({ address: manager, topics: [operatorSet, accountTopic(stranger), accountTopic(stranger)] }, manager, opened)).toBeNull()
    // The right event from another contract
    expect(admissibleAddress({ address: stranger, topics: [opened, accountTopic(stranger)] }, manager, opened)).toBeNull()
  })
  it('takes a book trader only from Traded, never from a one-micro-USDC margin deposit', () => {
    expect(admissibleAddress({ address: book.toLowerCase() as Address, topics: [traded, accountTopic(stranger)] }, book, traded)).toBe(stranger)
    expect(admissibleAddress({ address: book, topics: [margin, accountTopic(stranger)] }, book, traded)).toBeNull()
  })
  it('caps the list and reports each refused address once', () => {
    const refused: string[] = []
    const list = new WatchList<string>(2, (x) => void refused.push(x))
    expect(list.add('a')).toBe(true)
    expect(list.add('b')).toBe(true)
    expect(list.add('a')).toBe(true)
    expect(list.add('c')).toBe(false)
    expect(list.add('c')).toBe(false)
    expect(refused).toEqual(['c'])
    list.delete('a')
    expect(list.add('c')).toBe(true)
    expect(list.values().sort()).toEqual(['b', 'c'])
  })
})

describe('testnet lane configuration', () => {
  const base = { RISEX_NETWORK: 'testnet', KEEPER_CHAIN_ID: '11155931' }
  const defaults = { journal: './state/x.json', pollMs: 5000 }
  it('runs only on testnet and observes by default', () => {
    expect(() => laneConfig({ KEEPER_CHAIN_ID: '4153' }, defaults)).toThrow(/testnet only/)
    expect(() => laneConfig({ RISEX_NETWORK: 'testnet', KEEPER_CHAIN_ID: '4153' }, defaults)).toThrow(/11155931/)
    const c = laneConfig(base, defaults)
    expect(c).toMatchObject({ execute: false, forkRelay: false, api: 'https://api.testnet.rise.trade', rpc: 'https://testnet.riselabs.xyz', ws: 'wss://testnet.riselabs.xyz/ws' })
    expect(c.signer).toBeUndefined()
  })
  it('needs the testnet key variable to execute and refuses the mainnet one', () => {
    expect(() => laneConfig({ ...base, KEEPER_EXECUTE: 'YES' }, defaults)).toThrow(/KEEPER_TESTNET_PRIVATE_KEY/)
    expect(() => laneConfig({ ...base, KEEPER_PRIVATE_KEY: `0x${'11'.repeat(32)}` }, defaults)).toThrow(/mainnet keeper variable/)
    const c = laneConfig({ ...base, KEEPER_EXECUTE: 'YES', KEEPER_TESTNET_PRIVATE_KEY: `0x${'11'.repeat(32)}` }, defaults)
    expect(c.execute).toBe(true)
    expect(c.actor).toBe(c.signer!.address)
    // A key without the execute flag is never loaded
    expect(laneConfig({ ...base, KEEPER_TESTNET_PRIVATE_KEY: `0x${'11'.repeat(32)}` }, defaults).signer).toBeUndefined()
  })
  it('accepts another API origin only as a loopback relay in front of a loopback fork', () => {
    expect(() => laneConfig({ ...base, RISEX_API_URL: 'https://api.rise.trade' }, defaults)).toThrow(/loopback/)
    expect(() => laneConfig({ ...base, RISEX_API_URL: 'http://127.0.0.1:18700' }, defaults)).toThrow(/loopback/)
    const c = laneConfig({ ...base, RISEX_API_URL: 'http://127.0.0.1:18700', RISE_RPC_URL: 'http://127.0.0.1:18601' }, defaults)
    expect(c).toMatchObject({ forkRelay: true, ws: null })
    expect(laneConfig({ ...base, KEEPER_SHREDS_WS: 'off' }, defaults).ws).toBeNull()
  })
})
