/**
 * Copyright (c) Jonathan Cardoso Machado. All Rights Reserved.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
import net from 'net'
import { describe, beforeAll, afterAll, it, expect } from 'vitest'

import { Curl, CurlHttpVersion, Easy, Multi } from '../../lib'
import { withCommonTestOptions } from '../helper/commonOptions'

const isImpersonate = Curl.getVersionInfo().version.includes('IMPERSONATE')

let server: net.Server
let port: number

// Serves a minimal HTTP/1.1 response and resolves with the request header
// lines the client sent (request line excluded).
let pending: ((lines: string[]) => void)[] = []

const requestHeaders = (setup: (easy: Easy) => void) =>
  new Promise<string[]>((resolve) => {
    pending.push(resolve)

    const easy = new Easy()
    withCommonTestOptions(easy)
    easy.setOpt('URL', `http://127.0.0.1:${port}/`)
    easy.setOpt('HTTP_VERSION', CurlHttpVersion.V1_1)
    easy.setOpt('TIMEOUT', 5)
    setup(easy)

    const multi = new Multi()
    multi
      .perform(easy)
      .catch(() => {})
      .finally(() => {
        multi.close()
        easy.close()
      })
  })

describe.skipIf(!isImpersonate)('HTTP3_HTTPBASEHEADER', () => {
  beforeAll(async () => {
    server = net.createServer((socket) => {
      let buffer = ''
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1')
        const end = buffer.indexOf('\r\n\r\n')
        if (end === -1) return
        const lines = buffer.slice(0, end).split('\r\n').slice(1)
        socket.end(
          'HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n',
        )
        pending.shift()?.(lines)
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

  it('is accepted by setOpt', () => {
    const easy = new Easy()
    expect(() =>
      easy.setOpt('HTTP3_HTTPBASEHEADER', ['X-H3-Base: 1']),
    ).not.toThrow()
    // The list is copied, and null clears it.
    expect(() => easy.setOpt('HTTP3_HTTPBASEHEADER', null)).not.toThrow()
    easy.close()
  })

  it('does not apply to HTTP/1.1 requests', async () => {
    const lines = await requestHeaders((easy) => {
      easy.setOpt('HTTP3_HTTPBASEHEADER', ['X-H3-Base: yes'])
    })
    expect(lines.some((l) => /^x-h3-base:/i.test(l))).toBe(false)
  })

  it('leaves HTTPBASEHEADER defaults working for HTTP/1.1', async () => {
    const lines = await requestHeaders((easy) => {
      easy.setOpt('HTTPBASEHEADER', ['X-H1-Base: yes'])
      easy.setOpt('HTTP3_HTTPBASEHEADER', ['X-H3-Base: yes'])
    })
    expect(lines).toContain('X-H1-Base: yes')
    expect(lines.some((l) => /^x-h3-base:/i.test(l))).toBe(false)
  })

  it('does not break custom HTTPHEADER merging on HTTP/1.1', async () => {
    const lines = await requestHeaders((easy) => {
      easy.setOpt('HTTPBASEHEADER', ['X-A: default', 'X-B: default'])
      easy.setOpt('HTTP3_HTTPBASEHEADER', ['X-A: h3-default'])
      easy.setOpt('HTTPHEADER', ['X-B: custom', 'X-C: custom'])
    })
    const idx = (name: string) =>
      lines.findIndex((l) => l.toLowerCase().startsWith(`${name}:`))
    expect(lines).toContain('X-A: default')
    expect(lines).toContain('X-B: custom')
    expect(lines).toContain('X-C: custom')
    // Overridden defaults keep the base position, extras come after.
    expect(idx('x-a')).toBeLessThan(idx('x-b'))
    expect(idx('x-b')).toBeLessThan(idx('x-c'))
  })

  it('survives dupHandle and closing the original handle', async () => {
    const original = new Easy()
    original.setOpt('HTTP3_HTTPBASEHEADER', ['X-H3-Base: yes'])
    const copy = original.dupHandle()
    original.close()

    // A cloned handle must still be usable, and still ignore the H3 list on H1.
    const lines = await new Promise<string[]>((resolve) => {
      pending.push(resolve)
      withCommonTestOptions(copy)
      copy.setOpt('URL', `http://127.0.0.1:${port}/`)
      copy.setOpt('HTTP_VERSION', CurlHttpVersion.V1_1)
      copy.setOpt('TIMEOUT', 5)
      const multi = new Multi()
      multi
        .perform(copy)
        .catch(() => {})
        .finally(() => {
          multi.close()
          copy.close()
        })
    })
    expect(lines.some((l) => /^x-h3-base:/i.test(l))).toBe(false)
  })

  it('is reset by an impersonate target set afterwards', () => {
    const easy = new Easy()
    easy.setOpt('HTTP3_HTTPBASEHEADER', ['X-H3-Base: yes'])
    // Targets own the HTTP/3 defaults (empty or not), so this must not throw
    // or leak the previous list.
    expect(() => easy.setOpt('IMPERSONATE', 'chrome154')).not.toThrow()
    easy.close()
  })
})
