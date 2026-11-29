// Shared tooling for the testnet fork rehearsals (sk-rehearsal.ts, book-rehearsal.ts). Everything here writes only
// to a loopback Anvil fork of RISE testnet: impersonated senders, the role-14 storage write that imitates RISE's
// grant, and a stand-in for the hosted RISEx API that relays signed permits to the fork's router.
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodePacked,
  formatUnits,
  http,
  keccak256,
  parseAbi,
  parseEther,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { mnemonicToAccount } from 'viem/accounts'
import { RISEX_TESTNET, packOrder } from '@dojima/risex'
import { MULTICALL3, ORDER_ROLE } from '@dojima/book-sdk/state'

export const TESTNET = {
  router: '0x980b8621b8e03c3f396e1dc34c00b14d84f2a20f',
  perps: '0x6b3cb699940a1a1814c71b8260a01eac86f26572',
  collateral: '0x12a62f302e2083bb75d28a4087367580741ad000',
  auth: '0x6da86f486b5e6536358f5b122dbe184522ca0ee3',
  accessManager: '0x1c9909ef68ac870ddb788dce6955c4ac77a77a4c',
  usdc: '0x8c49baeec2ea2356598ef33ea5dd52267643e677',
  /** RISE's API relayer on live testnet: it already holds role 14, so the fork impersonates it */
  relayer: '0xe86bbe398c3984e410e84dc704b5fddf86cb6b1a',
} as const satisfies Record<string, Address>
// OpenZeppelin AccessManagerUpgradeable ERC-7201 namespace; `_roles` is the second field
const ACCESS_MANAGER_STORAGE = 0x40c6c8c28789853c7efd823ab20824bbd71718a8a5915e855f6f288c9a26ad00n
const MNEMONIC = 'test test test test test test test test test test test junk'

/** An Anvil dev key. These are public test keys; they only ever sign for the loopback fork. */
export function devKey(index: number) {
  const account = mnemonicToAccount(MNEMONIC, { addressIndex: index })
  return { account, privateKey: toHex(account.getHdKey().privateKey!) }
}

export async function fork(rpcUrl: string) {
  if (!['127.0.0.1', 'localhost'].includes(new URL(rpcUrl).hostname)) throw Error('local fork required')
  const chain = { id: RISEX_TESTNET.chainId, name: 'testnet fork', nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } } as const
  const client = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 120_000 }) })
  const wallet = createWalletClient({ chain, transport: http(rpcUrl, { timeout: 120_000 }) })
  const rpc = (method: string, params: unknown[] = []) => client.request({ method, params } as never) as Promise<any>
  if (!String(await rpc('web3_clientVersion')).toLowerCase().includes('anvil')) throw Error('Anvil required')
  if ((await client.getChainId()) !== RISEX_TESTNET.chainId) throw Error('the fork must keep the testnet chain ID')
  // RISEx's oracle reverts a few minutes past the fork block, so every block keeps the fork's timestamp
  await rpc('anvil_setBlockTimestampInterval', [0])

  async function send(from: Address, address: Address, abi: Abi | readonly string[], functionName: string, args: readonly unknown[] = []) {
    const parsed = typeof abi[0] === 'string' ? parseAbi(abi as readonly string[]) : (abi as Abi)
    await rpc('anvil_impersonateAccount', [from])
    await rpc('anvil_setBalance', [from, toHex(parseEther('1'))])
    await client.simulateContract({ address, abi: parsed, functionName, args, account: from } as any)
    const hash = await wallet.writeContract({ address, abi: parsed, functionName, args, account: from, chain, gas: 9_000_000n } as any)
    const receipt = await client.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw Error(`${functionName} reverted on the fork`)
    return receipt
  }
  const read = (address: Address, signature: string, args: readonly unknown[] = []) =>
    client.readContract({ address, abi: parseAbi([signature]), functionName: signature.match(/function (\w+)/)![1], args } as never) as Promise<any>

  /** Writes (or clears) role-14 membership in the AccessManager, the way the contract fork tests do. */
  async function setOrderRole(account: Address, granted: boolean) {
    const members = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [ORDER_ROLE, ACCESS_MANAGER_STORAGE + 1n]))
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [account, members]))
    await rpc('anvil_setStorageAt', [TESTNET.accessManager, slot, toHex(granted ? 1n : 0n, { size: 32 })])
    const [member] = await read(TESTNET.accessManager, 'function hasRole(uint64,address) view returns (bool,uint32)', [ORDER_ROLE, account])
    if (member !== granted) throw Error('role 14 storage write did not take')
  }
  /** Testnet USDC from RISEx's collateral manager, which holds everyone's deposits. */
  const fundUsdc = (to: Address, amount: bigint) => send(TESTNET.collateral, TESTNET.usdc, ['function transfer(address,uint256) returns (bool)'], 'transfer', [to, amount])
  const fundGas = (to: Address) => rpc('anvil_setBalance', [to, toHex(parseEther('1'))])
  return { client, wallet, rpc, send, read, setOrderRole, fundUsdc, fundGas, chain }
}
export type Fork = Awaited<ReturnType<typeof fork>>

/**
 * A stand-in for api.testnet.rise.trade on loopback. It answers the reads the session client and the keeper make
 * from the fork's own state, and relays a 65-byte permit the way RISE's relayer does: the ECDSA payload to
 * `placePerpsOrder` / `cancelPerpsOrder` on the router, sent by the impersonated relayer.
 */
export async function relay(f: Fork, port: number): Promise<{ url: string; server: Server; posts: string[] }> {
  const posts: string[] = []
  const domain = await f.read(TESTNET.auth, 'function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])')
  const totalMarkets = Number(await f.read(TESTNET.perps, 'function getTotalMarkets() view returns (uint256)'))
  const body = async (req: any) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    return JSON.parse(raw)
  }
  // permit (ECDSA): account ‖ deadline ‖ nonceAnchor ‖ nonceBitmap ‖ r ‖ yParityAndS; the router recovers the signer
  const permitBytes = (p: any): Hex => {
    const sig = Buffer.from(p.signature, 'base64')
    if (sig.length !== 65) throw Error(`permit signature must be 65 bytes, got ${sig.length}`)
    const s = BigInt(toHex(sig.subarray(32, 64))) | (BigInt(sig[64] - 27) << 255n)
    return encodePacked(['address', 'uint32', 'uint48', 'uint8', 'bytes32', 'bytes32'], [p.account, p.deadline, Number(p.nonce_anchor), p.nonce_bitmap_index, toHex(sig.subarray(0, 32)), toHex(s, { size: 32 })])
  }
  const relayed = async (signature: string, payload: Hex) => {
    const receipt = await f.send(TESTNET.relayer, TESTNET.router, [signature], signature.match(/function (\w+)/)![1], [payload])
    return receipt.transactionHash
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, `http://127.0.0.1:${port}`)
    try {
      let data: unknown
      const account = u.searchParams.get('account') as Address | null
      if (u.pathname === '/v1/system/config')
        data = {
          chain: { chain_id: String(RISEX_TESTNET.chainId) },
          addresses: { router: TESTNET.router, auth: TESTNET.auth, perps_manager: TESTNET.perps, collateral_manager: TESTNET.collateral, usdc: TESTNET.usdc },
          is_maintenance_mode: false,
        }
      else if (u.pathname === '/v1/auth/eip712-domain') data = { name: domain[1], version: domain[2], chain_id: String(RISEX_TESTNET.chainId), verifying_contract: domain[4] }
      else if (u.pathname.startsWith('/v1/nonce-state/')) {
        const [anchor, bitmap] = await f.read(TESTNET.auth, 'function getNonceState(address) view returns (uint48,uint256)', [u.pathname.split('/').at(-1)])
        let index = 0
        while ((BigInt(bitmap) >> BigInt(index)) & 1n) index++
        data = { nonce_anchor: String(anchor), bitmap: toHex(bitmap), current_bitmap_index: index }
      } else if (u.pathname === '/v1/orders/open') {
        const markets = u.searchParams.get('market_id') ? [Number(u.searchParams.get('market_id'))] : Array.from({ length: totalMarkets }, (_, i) => i + 1)
        const orders = []
        for (const market of markets) {
          const count = await f.read(TESTNET.perps, 'function getTotalOpenOrders(uint16,address) view returns (uint256)', [market, account])
          if (count === 0n) continue
          const ids = (await f.read(TESTNET.perps, 'function getOpenOrders(uint16,address,uint256,uint256) view returns (uint40[])', [market, account, 0n, count])) as readonly number[]
          // The live API has its own order id; here it is the resting id, which the cancel route reads back
          for (const id of ids) orders.push({ order_id: String(id), resting_order_id: String(id), market_id: String(market) })
        }
        data = { orders }
      } else if (u.pathname === '/v1/positions') {
        const results = await f.client.multicall({
          multicallAddress: MULTICALL3,
          allowFailure: true,
          contracts: Array.from({ length: totalMarkets }, (_, i) => ({
            address: TESTNET.perps,
            abi: parseAbi(['function getPosition(uint16,address) view returns ((int128 size,int128 quoteAmount,int128 lastFundingPayment,uint8 leverage,uint8 marginMode,uint112 isolatedUsdcBalance))']),
            functionName: 'getPosition',
            args: [i + 1, account],
          })) as any,
        })
        data = {
          positions: results.flatMap((r: any, i: number) =>
            r.status === 'success' && r.result.size !== 0n ? [{ market_id: String(i + 1), size: formatUnits(r.result.size, 18), leverage: String(r.result.leverage), margin_mode: r.result.marginMode, account }] : [],
          ),
        }
      } else if (u.pathname === '/v1/account/cross-margin-balance') {
        const equity = await f.read(TESTNET.collateral, 'function getAccountEquity(address) view returns (int256)', [account]).catch(() => 0n)
        data = { balance: formatUnits(equity, 18) }
      } else if (u.pathname === '/v1/orders/place' && req.method === 'POST') {
        const b = await body(req)
        if (b.builder_id) throw Error('the fork relay carries untagged orders only')
        const orderData = packOrder({ marketId: b.market_id, sizeSteps: b.size_steps, priceTicks: b.price_ticks, side: b.side, postOnly: b.post_only, reduceOnly: b.reduce_only, stpMode: b.stp_mode, orderType: b.order_type, timeInForce: b.time_in_force })
        // header = version 1 ‖ flags; 0x01 is "ECDSA permit follows"
        const payload = encodePacked(['uint8', 'uint88', 'bytes'], [0x21, orderData, permitBytes(b.permit)])
        const hash = await relayed('function placePerpsOrder(bytes) returns (uint56)', payload)
        posts.push(`place market ${b.market_id} ${b.side === 0 ? 'buy' : 'sell'} ${b.size_steps} steps${b.reduce_only ? ' reduce-only' : ''} signer ${b.permit.signer}`)
        data = { transaction_hash: hash, order_id: hash }
      } else if (u.pathname === '/v1/orders/cancel' && req.method === 'POST') {
        const b = await body(req)
        const payload = encodePacked(['uint8', 'uint16', 'uint40', 'bytes'], [0x21, Number(b.market_id), Number(b.order_id), permitBytes(b.permit)])
        const hash = await relayed('function cancelPerpsOrder(bytes)', payload)
        posts.push(`cancel market ${b.market_id} order ${b.order_id} signer ${b.permit.signer}`)
        data = { transaction_hash: hash }
      } else throw Error(`unexpected relay route ${u.pathname}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data }))
    } catch (e: any) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'ForkRelay', message: String(e?.shortMessage ?? e?.message ?? e).slice(0, 400) } }))
    }
  })
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${port}`, server, posts }
}

/** Runs one keeper lane to completion against the fork and returns its JSON log lines. */
export async function runLane(script: 'book/main.ts' | 'sim/main.ts', phase: string, env: Record<string, string>) {
  const viteNode = createRequire(import.meta.url).resolve('vite-node/vite-node.mjs')
  const lines: any[] = []
  await new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, [viteNode, script], {
      // The keeper root, so a lane's relative defaults resolve as they do under `npm run start:*`.
      cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
      env: { PATH: process.env.PATH!, RISEX_NETWORK: 'testnet', KEEPER_CHAIN_ID: String(RISEX_TESTNET.chainId), KEEPER_ONCE: 'YES', ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    let rest = ''
    p.stdout.on('data', (chunk: Buffer) => {
      const parts = (rest + chunk.toString()).split('\n')
      rest = parts.pop() ?? ''
      for (const line of parts.filter(Boolean)) {
        if (process.env.REHEARSAL_VERBOSE) console.log(`[${phase}] ${line}`)
        try {
          lines.push(JSON.parse(line))
        } catch {}
      }
    })
    p.on('exit', (code) => (code === 0 ? resolve() : reject(Error(`${script} exited ${code} in phase ${phase}`))))
  })
  return lines
}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(`rehearsal check failed: ${message}`)
}
