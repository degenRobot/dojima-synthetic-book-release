// A minimal RFC 6455 server for tests: text frames only, no fragmentation, no extensions. Anvil has no shreds,
// so the watcher is exercised against this stub and measured on testnet.
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import type { Socket } from 'node:net'

export type StubSocket = {
  messages: string[]
  send(text: string): void
  close(code?: number): void
  closed: Promise<void>
}

function frame(opcode: number, payload: Buffer) {
  const header =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : payload.length < 65536
        ? Buffer.concat([Buffer.from([0x80 | opcode, 126]), (() => {
            const b = Buffer.alloc(2)
            b.writeUInt16BE(payload.length)
            return b
          })()])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => {
            const b = Buffer.alloc(8)
            b.writeBigUInt64BE(BigInt(payload.length))
            return b
          })()])
  return Buffer.concat([header, payload])
}

export async function wsStub() {
  const sockets: StubSocket[] = []
  const waiting: ((s: StubSocket) => void)[] = []
  const server = createServer((_req, res) => {
    res.writeHead(426)
    res.end()
  })
  server.on('upgrade', (req, socket: Socket) => {
    const key = req.headers['sec-websocket-key']
    if (!key) return socket.destroy()
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    let resolveClosed!: () => void
    const stub: StubSocket = {
      messages: [],
      send: (text) => void socket.write(frame(0x1, Buffer.from(text))),
      close: (code = 1000) => {
        const body = Buffer.alloc(2)
        body.writeUInt16BE(code)
        socket.write(frame(0x8, body))
        socket.end()
      },
      closed: new Promise<void>((resolve) => (resolveClosed = resolve)),
    }
    let buffered = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (buffered.length < 2) return
        const opcode = buffered[0] & 0x0f
        const masked = (buffered[1] & 0x80) !== 0
        let length = buffered[1] & 0x7f
        let offset = 2
        if (length === 126) {
          if (buffered.length < 4) return
          length = buffered.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (buffered.length < 10) return
          length = Number(buffered.readBigUInt64BE(2))
          offset = 10
        }
        const maskLength = masked ? 4 : 0
        if (buffered.length < offset + maskLength + length) return
        const mask = buffered.subarray(offset, offset + maskLength)
        const payload = Buffer.from(buffered.subarray(offset + maskLength, offset + maskLength + length))
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
        buffered = buffered.subarray(offset + maskLength + length)
        if (opcode === 0x1) stub.messages.push(payload.toString())
        else if (opcode === 0x9) socket.write(frame(0xa, payload))
        else if (opcode === 0x8) {
          socket.write(frame(0x8, payload))
          socket.end()
        }
      }
    })
    socket.on('close', resolveClosed)
    socket.on('error', () => {})
    sockets.push(stub)
    waiting.shift()?.(stub)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return {
    url: `ws://127.0.0.1:${port}`,
    sockets,
    /** The next connection, or the earliest one nobody has taken yet. */
    nextSocket: (index = sockets.length): Promise<StubSocket> =>
      sockets[index] ? Promise.resolve(sockets[index]) : new Promise((resolve) => waiting.push(resolve)),
    async close() {
      for (const s of sockets) s.close()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Polls until `check` passes or the deadline lapses. */
export async function until(check: () => boolean, ms = 5000, label = 'condition') {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw Error(`timed out waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
