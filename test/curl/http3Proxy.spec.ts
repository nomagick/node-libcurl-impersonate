/**
 * Copyright (c) Jonathan Cardoso Machado. All Rights Reserved.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
import net from 'net'
import { describe, beforeAll, afterAll, it, expect } from 'vitest'

import { Curl, CurlHttpVersion, CurlProxy, Easy, Multi } from '../../lib'

const { features } = Curl.getVersionInfo()
const hasProxyHttp3 = features.includes('proxy-HTTP3')
const hasHttp3 = features.includes('HTTP3')

describe('HTTP/3 proxy', () => {
  it('exposes CurlProxy.Https3 as CURLPROXY_HTTPS3 (8)', () => {
    expect(CurlProxy.Https3).toBe(8)
  })

  it('lists features once each, including the bitmask ones', () => {
    expect(new Set(features).size).toBe(features.length)
    // A bitmask feature every supported build has.
    expect(features).toContain('SSL')
  })

  it.runIf(hasProxyHttp3)('accepts PROXYTYPE Https3', () => {
    const easy = new Easy()
    expect(() => easy.setOpt('PROXYTYPE', CurlProxy.Https3)).not.toThrow()
    easy.close()
  })

  it.runIf(!hasProxyHttp3)('rejects PROXYTYPE Https3 when not built in', () => {
    const easy = new Easy()
    expect(() => easy.setOpt('PROXYTYPE', CurlProxy.Https3)).toThrow()
    easy.close()
  })

  it.runIf(Curl.getVersionInfo().version.includes('IMPERSONATE'))(
    'is built into curl-impersonate',
    () => {
      expect(features).toContain('proxy-HTTP3')
    },
  )
})

// Fake proxies that log what the client asks for and refuse everything, so the
// tests stay offline: neither the origin nor its DNS is ever reached.
const startServer = async (onConn: (socket: net.Socket) => void) => {
  const server = net.createServer((socket) => {
    socket.on('error', () => {})
    onConn(socket)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return server
}
const portOf = (server: net.Server) =>
  (server.address() as net.AddressInfo).port

const perform = (setup: (easy: Easy) => void) =>
  new Promise<void>((resolve) => {
    const easy = new Easy()
    easy.setOpt('URL', 'https://example.com/')
    easy.setOpt('TIMEOUT', 5)
    setup(easy)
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

describe.skipIf(!hasHttp3)('HTTP/3 to the origin through a proxy', () => {
  let httpProxy: net.Server
  let socksProxy: net.Server
  let httpRequests: string[][] = []
  let socksCommands: number[] = []

  beforeAll(async () => {
    httpProxy = await startServer((socket) => {
      let buffer = ''
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1')
        const end = buffer.indexOf('\r\n\r\n')
        if (end === -1) return
        httpRequests.push(buffer.slice(0, end).split('\r\n'))
        socket.end('HTTP/1.1 501 Not Implemented\r\nContent-Length: 0\r\n\r\n')
      })
    })
    socksProxy = await startServer((socket) => {
      let greeted = false
      socket.on('data', (chunk) => {
        if (!greeted) {
          greeted = true
          socket.write(Buffer.from([5, 0]))
          return
        }
        socksCommands.push(chunk[1])
        // 0x07: command not supported
        socket.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]))
      })
    })
  })

  afterAll(async () => {
    await new Promise((resolve) => httpProxy.close(resolve))
    await new Promise((resolve) => socksProxy.close(resolve))
  })

  const viaHttpProxy = (version: CurlHttpVersion, target?: string) => {
    httpRequests = []
    return perform((easy) => {
      if (target) easy.setOpt('IMPERSONATE', target)
      easy.setOpt('PROXY', `http://127.0.0.1:${portOf(httpProxy)}`)
      easy.setOpt('HTTP_VERSION', version)
    })
  }
  const isConnectUdp = (req: string[]) =>
    req[0].includes('/.well-known/masque/udp/example.com/443/') &&
    req.some((l) => /^upgrade:\s*connect-udp$/i.test(l))
  const isConnect = (req: string[]) =>
    req[0] === 'CONNECT example.com:443 HTTP/1.1'

  it('V3Only tunnels QUIC through an HTTP proxy with CONNECT-UDP', async () => {
    await viaHttpProxy(CurlHttpVersion.V3Only)
    expect(httpRequests.length).toBeGreaterThan(0)
    expect(httpRequests.every(isConnectUdp)).toBe(true)
  })

  it('v3 tries CONNECT-UDP, then falls back to CONNECT', async () => {
    await viaHttpProxy(CurlHttpVersion.v3)
    expect(httpRequests.some(isConnectUdp)).toBe(true)
    expect(httpRequests.some(isConnect)).toBe(true)
  })

  it.runIf(Curl.getVersionInfo().version.includes('IMPERSONATE'))(
    'works with an impersonate target when HTTP_VERSION is set after it',
    async () => {
      await viaHttpProxy(CurlHttpVersion.V3Only, 'chrome154')
      expect(httpRequests.length).toBeGreaterThan(0)
      expect(httpRequests.every(isConnectUdp)).toBe(true)
    },
  )

  it.runIf(Curl.getVersionInfo().version.includes('IMPERSONATE'))(
    'V3Only sends QUIC through SOCKS5 with UDP ASSOCIATE',
    async () => {
      socksCommands = []
      await perform((easy) => {
        easy.setOpt('PROXY', `socks5h://127.0.0.1:${portOf(socksProxy)}`)
        easy.setOpt('HTTP_VERSION', CurlHttpVersion.V3Only)
      })
      // 0x03: UDP ASSOCIATE
      expect(socksCommands).toEqual([3])
    },
  )
})
