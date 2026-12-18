/**
 * Copyright (c) Jonathan Cardoso Machado. All Rights Reserved.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
import crypto from 'crypto'
import dgram from 'dgram'
import net from 'net'
import { describe, beforeAll, afterAll, it, expect } from 'vitest'

import { Curl, CurlCode, CurlHttpVersion, Easy, Multi } from '../../lib'

const isImpersonate = Curl.getVersionInfo().version.includes('IMPERSONATE')

const STATUS_REQUEST = 5
const SIGNED_CERT_TIMESTAMP = 18

// ---- ClientHello parsing ---------------------------------------------------

// `hello` starts at the handshake header (type, 24 bit length).
const parseHandshakeExtensions = (hello: Buffer): number[] => {
  let pos = 4 + 2 + 32
  pos += 1 + hello[pos] // session id
  pos += 2 + hello.readUInt16BE(pos) // cipher suites
  pos += 1 + hello[pos] // compression methods
  const end = pos + 2 + hello.readUInt16BE(pos)
  pos += 2
  const types: number[] = []
  while (pos < end) {
    types.push(hello.readUInt16BE(pos))
    pos += 4 + hello.readUInt16BE(pos + 2)
  }
  return types
}

// ---- QUIC v1 Initial decryption (RFC 9001, section 5) ----------------------

const INITIAL_SALT_V1 = Buffer.from(
  '38762cf7f55934b34d179ae6a4c80cadccbb7f0a',
  'hex',
)

const hmac = (key: Buffer, data: Buffer) =>
  crypto.createHmac('sha256', key).update(data).digest()

// HKDF-Expand-Label for outputs of at most 32 bytes (one HMAC block).
const expandLabel = (secret: Buffer, label: string, length: number) => {
  const fullLabel = Buffer.from(`tls13 ${label}`)
  const info = Buffer.concat([
    Buffer.from([length >> 8, length & 0xff, fullLabel.length]),
    fullLabel,
    Buffer.from([0]),
  ])
  return hmac(secret, Buffer.concat([info, Buffer.from([1])])).subarray(
    0,
    length,
  )
}

const readVarint = (buf: Buffer, pos: number): [number, number] => {
  const len = 1 << (buf[pos] >> 6)
  let value = buf[pos] & 0x3f
  for (let i = 1; i < len; i++) value = value * 256 + buf[pos + i]
  return [value, pos + len]
}

// Decrypts one client Initial packet and returns its CRYPTO frames, or null
// when it is not a (decryptable) Initial packet.
const decryptInitial = (
  packet: Buffer,
): { offset: number; data: Buffer }[] | null => {
  if (packet.length < 20 || (packet[0] & 0xf0) !== 0xc0) return null
  if (packet.readUInt32BE(1) !== 1) return null // QUIC v1 only

  let pos = 5
  const dcidLen = packet[pos++]
  const dcid = packet.subarray(pos, pos + dcidLen)
  pos += dcidLen
  pos += 1 + packet[pos] // source connection id
  const [tokenLen, afterTokenLen] = readVarint(packet, pos)
  pos = afterTokenLen + tokenLen
  const [payloadLen, pnOffset] = readVarint(packet, pos)

  const initialSecret = hmac(INITIAL_SALT_V1, dcid)
  const clientSecret = expandLabel(initialSecret, 'client in', 32)
  const key = expandLabel(clientSecret, 'quic key', 16)
  const iv = expandLabel(clientSecret, 'quic iv', 12)
  const hp = expandLabel(clientSecret, 'quic hp', 16)

  const sample = packet.subarray(pnOffset + 4, pnOffset + 20)
  const ecb = crypto.createCipheriv('aes-128-ecb', hp, null).update(sample)
  const first = packet[0] ^ (ecb[0] & 0x0f)
  const pnLen = (first & 3) + 1
  const header = Buffer.from(packet.subarray(0, pnOffset + pnLen))
  header[0] = first
  let pn = 0
  for (let i = 0; i < pnLen; i++) {
    header[pnOffset + i] ^= ecb[1 + i]
    pn = pn * 256 + header[pnOffset + i]
  }

  const nonce = Buffer.from(iv)
  for (let i = 0; i < 6; i++) {
    nonce[11 - i] ^= Math.floor(pn / 2 ** (8 * i)) & 0xff
  }
  const ciphertext = packet.subarray(pnOffset + pnLen, pnOffset + payloadLen)
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, nonce)
  decipher.setAAD(header)
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16))
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ])

  const frames: { offset: number; data: Buffer }[] = []
  let p = 0
  while (p < plain.length) {
    const type = plain[p++]
    if (type === 0x00 || type === 0x01) continue // PADDING, PING
    if (type !== 0x06) break // not handled: stop
    let offset: number
    let length: number
    ;[offset, p] = readVarint(plain, p)
    ;[length, p] = readVarint(plain, p)
    frames.push({ offset, data: plain.subarray(p, p + length) })
    p += length
  }
  return frames
}

// ---- capture servers -------------------------------------------------------

let tcpServer: net.Server
let tcpPort: number
let tcpPending: ((extensions: number[]) => void)[] = []

let udpServer: dgram.Socket
let udpPort: number
let udpPackets: Buffer[] = []

const runTransfer = (easy: Easy, url: string) =>
  new Promise<void>((resolve) => {
    easy.setOpt('URL', url)
    easy.setOpt('SSL_VERIFYPEER', false)
    easy.setOpt('SSL_VERIFYHOST', false)
    easy.setOpt('TIMEOUT_MS', 2500)
    easy.setOpt('CONNECTTIMEOUT_MS', 2500)

    const multi = new Multi()
    multi
      .perform(easy)
      .catch(() => {})
      .finally(() => {
        multi.close()
        easy.close()
        resolve()
      })
  })

const tcpExtensions = (setup: (easy: Easy) => void) =>
  new Promise<number[]>((resolve) => {
    tcpPending.push(resolve)
    const easy = new Easy()
    easy.setOpt('HTTP_VERSION', CurlHttpVersion.V2Tls)
    setup(easy)
    void runTransfer(easy, `https://127.0.0.1:${tcpPort}/`)
  })

// Sends one HTTP/3-only request into the void and returns the extension types
// of the ClientHello carried by its QUIC Initial packets.
const quicExtensions = async (setup: (easy: Easy) => void) => {
  udpPackets = []
  const easy = new Easy()
  setup(easy)
  easy.setOpt('HTTP_VERSION', CurlHttpVersion.V3Only)
  await runTransfer(easy, `https://127.0.0.1:${udpPort}/`)

  // Reassemble CRYPTO data per connection (the first DCID seen wins; the
  // ClientHello can span several Initial packets).
  const frames = udpPackets.flatMap((p) => {
    try {
      return decryptInitial(p) ?? []
    } catch {
      return []
    }
  })
  let hello = Buffer.alloc(0)
  for (const { offset, data } of frames.sort((a, b) => a.offset - b.offset)) {
    if (offset > hello.length) break
    if (offset + data.length > hello.length) {
      hello = Buffer.concat([hello, data.subarray(hello.length - offset)])
    }
  }
  expect(hello.length, 'received a ClientHello over QUIC').toBeGreaterThan(4)
  expect(hello[0]).toBe(1)
  const total = 4 + hello.readUIntBE(1, 3)
  expect(hello.length).toBeGreaterThanOrEqual(total)
  return parseHandshakeExtensions(hello.subarray(0, total))
}

describe.skipIf(!isImpersonate)('HTTP/3 TLS status_request and SCT', () => {
  beforeAll(async () => {
    tcpServer = net.createServer((socket) => {
      let buffer = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.length < 5) return
        const recordLength = 5 + buffer.readUInt16BE(3)
        if (buffer.length < recordLength) return
        socket.destroy()
        // skip the record header to reach the handshake message
        tcpPending.shift()?.(
          parseHandshakeExtensions(buffer.subarray(5, recordLength)),
        )
      })
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) =>
      tcpServer.listen(0, '127.0.0.1', resolve),
    )
    tcpPort = (tcpServer.address() as net.AddressInfo).port

    udpServer = dgram.createSocket('udp4')
    udpServer.on('message', (msg) => udpPackets.push(Buffer.from(msg)))
    await new Promise<void>((resolve) =>
      udpServer.bind(0, '127.0.0.1', resolve),
    )
    udpPort = udpServer.address().port
  })

  afterAll(async () => {
    tcpPending = []
    await new Promise((resolve) => tcpServer.close(resolve))
    udpServer.close()
  })

  it('inherits the TCP switches over QUIC by default', async () => {
    const on = await quicExtensions((easy) => {
      easy.setOpt('TLS_STATUS_REQUEST', true)
      easy.setOpt('TLS_SIGNED_CERT_TIMESTAMPS', true)
    })
    expect(on).toContain(STATUS_REQUEST)
    expect(on).toContain(SIGNED_CERT_TIMESTAMP)

    const off = await quicExtensions(() => {})
    expect(off).not.toContain(STATUS_REQUEST)
    expect(off).not.toContain(SIGNED_CERT_TIMESTAMP)
  })

  it('HTTP3_TLS_STATUS_REQUEST=0 removes only status_request over QUIC', async () => {
    const types = await quicExtensions((easy) => {
      easy.setOpt('TLS_STATUS_REQUEST', true)
      easy.setOpt('TLS_SIGNED_CERT_TIMESTAMPS', true)
      easy.setOpt('HTTP3_TLS_STATUS_REQUEST', 0)
    })
    expect(types).not.toContain(STATUS_REQUEST)
    expect(types).toContain(SIGNED_CERT_TIMESTAMP)
  })

  it('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS=0 removes only the SCT extension over QUIC', async () => {
    const types = await quicExtensions((easy) => {
      easy.setOpt('TLS_STATUS_REQUEST', true)
      easy.setOpt('TLS_SIGNED_CERT_TIMESTAMPS', true)
      easy.setOpt('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS', false)
    })
    expect(types).toContain(STATUS_REQUEST)
    expect(types).not.toContain(SIGNED_CERT_TIMESTAMP)
  })

  it('=1 enables the extension over QUIC while the TCP switches are off', async () => {
    const status = await quicExtensions((easy) => {
      easy.setOpt('HTTP3_TLS_STATUS_REQUEST', 1)
    })
    expect(status).toContain(STATUS_REQUEST)
    expect(status).not.toContain(SIGNED_CERT_TIMESTAMP)

    const sct = await quicExtensions((easy) => {
      easy.setOpt('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS', true)
    })
    expect(sct).toContain(SIGNED_CERT_TIMESTAMP)
    expect(sct).not.toContain(STATUS_REQUEST)
  })

  it('-1 goes back to inheriting the TCP switches', async () => {
    const types = await quicExtensions((easy) => {
      easy.setOpt('TLS_STATUS_REQUEST', true)
      easy.setOpt('TLS_SIGNED_CERT_TIMESTAMPS', true)
      easy.setOpt('HTTP3_TLS_STATUS_REQUEST', 0)
      easy.setOpt('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS', 0)
      easy.setOpt('HTTP3_TLS_STATUS_REQUEST', -1)
      easy.setOpt('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS', -1)
    })
    expect(types).toContain(STATUS_REQUEST)
    expect(types).toContain(SIGNED_CERT_TIMESTAMP)
  })

  it('rejects values other than -1, 0 and 1', () => {
    const easy = new Easy()
    for (const option of [
      'HTTP3_TLS_STATUS_REQUEST',
      'HTTP3_TLS_SIGNED_CERT_TIMESTAMPS',
    ] as const) {
      for (const value of [-2, 2]) {
        expect(easy.setOpt(option, value)).toBe(
          CurlCode.CURLE_BAD_FUNCTION_ARGUMENT,
        )
      }
      for (const value of [-1, 0, 1, true, false]) {
        expect(easy.setOpt(option, value)).toBe(CurlCode.CURLE_OK)
      }
    }
    easy.close()
  })

  it('never changes the TCP handshake', async () => {
    // QUIC switches off, TCP switches on: TCP still sends both.
    const on = await tcpExtensions((easy) => {
      easy.setOpt('TLS_STATUS_REQUEST', true)
      easy.setOpt('TLS_SIGNED_CERT_TIMESTAMPS', true)
      easy.setOpt('HTTP3_TLS_STATUS_REQUEST', 0)
      easy.setOpt('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS', 0)
    })
    expect(on).toContain(STATUS_REQUEST)
    expect(on).toContain(SIGNED_CERT_TIMESTAMP)

    // QUIC switches on, TCP switches off: TCP still sends neither.
    const off = await tcpExtensions((easy) => {
      easy.setOpt('HTTP3_TLS_STATUS_REQUEST', 1)
      easy.setOpt('HTTP3_TLS_SIGNED_CERT_TIMESTAMPS', 1)
    })
    expect(off).not.toContain(STATUS_REQUEST)
    expect(off).not.toContain(SIGNED_CERT_TIMESTAMP)
  })
})
