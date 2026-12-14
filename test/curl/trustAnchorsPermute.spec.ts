/**
 * Copyright (c) Jonathan Cardoso Machado. All Rights Reserved.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
import net from 'net'
import { describe, beforeAll, afterAll, it, expect } from 'vitest'

import { Easy, Multi } from '../../lib'
import { withCommonTestOptions } from '../helper/commonOptions'

const TRUST_ANCHORS_EXTENSION = 0xca34

const ANCHORS = [
  '11129.9.11',
  '11129.9.7',
  '52580.200109.1.18',
  '11129.9.10',
  '44947.2.13',
  '44947.2.1',
  '52580.200109.1.11',
  '11129.9.15',
  '44947.2.20',
  '11129.9.1',
  '52580.200109.1.7',
  '44947.2.6',
]

// DER relative OID contents, as hex.
const encodeAnchor = (text: string) =>
  text
    .split('.')
    .map((arcText) => {
      let arc = BigInt(arcText)
      const groups = [Number(arc & 0x7fn)]
      while ((arc >>= 7n) > 0n) groups.unshift(Number(arc & 0x7fn) | 0x80)
      return Buffer.from(groups).toString('hex')
    })
    .join('')

// Returns the trust anchor IDs (hex) from a ClientHello, or null when the
// extension is absent.
const parseTrustAnchors = (hello: Buffer): string[] | null => {
  // record header (5), handshake header (4), version (2), random (32)
  let pos = 5 + 4 + 2 + 32
  pos += 1 + hello[pos] // session id
  pos += 2 + hello.readUInt16BE(pos) // cipher suites
  pos += 1 + hello[pos] // compression methods
  const extensionsEnd = pos + 2 + hello.readUInt16BE(pos)
  pos += 2
  while (pos < extensionsEnd) {
    const type = hello.readUInt16BE(pos)
    const length = hello.readUInt16BE(pos + 2)
    const data = hello.subarray(pos + 4, pos + 4 + length)
    pos += 4 + length
    if (type !== TRUST_ANCHORS_EXTENSION) continue

    const ids: string[] = []
    const listEnd = 2 + data.readUInt16BE(0)
    for (let i = 2; i < listEnd; i += 1 + data[i]) {
      ids.push(data.subarray(i + 1, i + 1 + data[i]).toString('hex'))
    }
    return ids
  }
  return null
}

let server: net.Server
let port: number
let pending: ((hello: Buffer) => void)[] = []

// The server reads the ClientHello record and drops the connection, so the
// transfer itself fails.
const captureClientHello = (easy: Easy) =>
  new Promise<string[] | null>((resolve) => {
    pending.push((hello) => resolve(parseTrustAnchors(hello)))

    withCommonTestOptions(easy)
    easy.setOpt('URL', `https://127.0.0.1:${port}/`)
    easy.setOpt('CONNECTTIMEOUT', 5)
    easy.setOpt('TIMEOUT', 5)

    const multi = new Multi()
    multi
      .perform(easy)
      .catch(() => {})
      .finally(() => {
        // Closing the Multi detaches the handle, which can then be closed.
        multi.close()
        easy.close()
      })
  })

const capture = async (setup: (easy: Easy) => void, times: number) => {
  const results: (string[] | null)[] = []
  for (let i = 0; i < times; i++) {
    const easy = new Easy()
    setup(easy)
    results.push(await captureClientHello(easy))
  }
  return results
}

const distinctOrders = (results: (string[] | null)[]) =>
  new Set(results.map((ids) => ids!.join(','))).size

const expectedIds = ANCHORS.map(encodeAnchor)
const sortedIds = [...expectedIds].sort((a, b) =>
  Buffer.compare(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')),
)

describe('TLS_TRUST_ANCHORS_PERMUTE', () => {
  beforeAll(async () => {
    server = net.createServer((socket) => {
      let buffer = Buffer.alloc(0)
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        if (buffer.length < 5) return
        const recordLength = 5 + buffer.readUInt16BE(3)
        if (buffer.length < recordLength) return
        socket.destroy()
        pending.shift()?.(buffer.subarray(0, recordLength))
      })
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as net.AddressInfo).port
  })

  afterAll(async () => {
    pending = []
    await new Promise((resolve) => server.close(resolve))
  })

  it('sends the anchors sorted by default', async () => {
    const results = await capture(
      (easy) => easy.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(',')),
      2,
    )
    for (const ids of results) expect(ids).toEqual(sortedIds)
  })

  it('shuffles the anchors on each connection when true', async () => {
    const results = await capture((easy) => {
      easy.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(','))
      easy.setOpt('TLS_TRUST_ANCHORS_PERMUTE', true)
    }, 6)

    for (const ids of results) {
      expect([...ids!].sort()).toEqual([...expectedIds].sort())
    }
    // 12! orders: six identical shuffles are practically impossible.
    expect(distinctOrders(results)).toBeGreaterThan(1)
  })

  it('works when set before TLS_TRUST_ANCHORS and accepts numbers', async () => {
    const results = await capture((easy) => {
      easy.setOpt('TLS_TRUST_ANCHORS_PERMUTE', 1)
      easy.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(','))
    }, 6)
    expect(distinctOrders(results)).toBeGreaterThan(1)
  })

  it('sorts the anchors when false, overriding an impersonate target', async () => {
    // chrome152 permutes its own trust anchors.
    const results = await capture((easy) => {
      easy.setOpt('IMPERSONATE', 'chrome152:no')
      easy.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(','))
      easy.setOpt('TLS_TRUST_ANCHORS_PERMUTE', false)
    }, 4)
    for (const ids of results) expect(ids).toEqual(sortedIds)
  })

  it('is set by an impersonate target', async () => {
    // chrome152 shuffles its own trust anchors.
    const results = await capture(
      (easy) => easy.setOpt('IMPERSONATE', 'chrome152:no'),
      6,
    )
    for (const ids of results) expect(ids!.length).toBeGreaterThan(0)
    expect(distinctOrders(results)).toBeGreaterThan(1)
  })

  it('is reset by an impersonate target set afterwards', async () => {
    // chrome154 sorts its own trust anchors.
    const results = await capture((easy) => {
      easy.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(','))
      easy.setOpt('TLS_TRUST_ANCHORS_PERMUTE', true)
      easy.setOpt('IMPERSONATE', 'chrome154:no')
    }, 4)
    for (const ids of results) {
      expect(ids!.length).toBeGreaterThan(0)
      const sorted = [...ids!].sort((a, b) =>
        Buffer.compare(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')),
      )
      expect(ids).toEqual(sorted)
    }
  })

  it('stops shuffling when set back to null', async () => {
    const results = await capture((easy) => {
      easy.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(','))
      easy.setOpt('TLS_TRUST_ANCHORS_PERMUTE', true)
      easy.setOpt('TLS_TRUST_ANCHORS_PERMUTE', null)
    }, 2)
    for (const ids of results) expect(ids).toEqual(sortedIds)
  })

  it('keeps shuffling on a duplicated handle', async () => {
    const original = new Easy()
    original.setOpt('TLS_TRUST_ANCHORS', ANCHORS.join(','))
    original.setOpt('TLS_TRUST_ANCHORS_PERMUTE', true)

    const results: (string[] | null)[] = []
    for (let i = 0; i < 6; i++) {
      results.push(await captureClientHello(original.dupHandle()))
    }
    // The duplicates must not depend on the original handle.
    original.close()
    results.push(await captureClientHello(new Easy()))

    expect(distinctOrders(results.slice(0, 6))).toBeGreaterThan(1)
    expect(results[6]).toBeNull()
  })
})
