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

// Every request the server saw, as header lines (request line excluded),
// keyed by path. `/redirect` answers 302 to `/final`, which answers 200.
let seen: Record<string, string[]> = {}

const run = (setup: (easy: Easy) => void) =>
  new Promise<void>((resolve) => {
    seen = {}
    const easy = new Easy()
    withCommonTestOptions(easy)
    easy.setOpt('URL', `http://127.0.0.1:${port}/redirect`)
    easy.setOpt('HTTP_VERSION', CurlHttpVersion.V1_1)
    easy.setOpt('FOLLOWLOCATION', true)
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

const names = (lines: string[] | undefined, only: string[]) =>
  (lines ?? [])
    .map((l) => l.slice(0, l.indexOf(':')).toLowerCase())
    .filter((n) => only.includes(n))

describe.skipIf(!isImpersonate)('HTTPHEADER_ORDER_REDIRECTED', () => {
  beforeAll(async () => {
    server = net.createServer((socket) => {
      let buffer = ''
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1')
        let end
        while ((end = buffer.indexOf('\r\n\r\n')) !== -1) {
          const head = buffer.slice(0, end).split('\r\n')
          buffer = buffer.slice(end + 4)
          const path = head[0].split(' ')[1]
          seen[path] = head.slice(1)
          socket.write(
            path === '/redirect'
              ? 'HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\n\r\n'
              : 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n',
          )
        }
      })
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as net.AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
  })

  const custom = ['X-A: 1', 'X-B: 1', 'X-C: 1']
  const tracked = ['x-a', 'x-b', 'x-c']

  it('is accepted by setOpt, and null clears it', () => {
    const easy = new Easy()
    expect(() =>
      easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', 'x-c,x-b,x-a'),
    ).not.toThrow()
    expect(() => easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', null)).not.toThrow()
    easy.close()
  })

  it('reorders headers on followed navigations only', async () => {
    await run((easy) => {
      easy.setOpt('HTTPHEADER', [...custom, 'Sec-Fetch-Mode: navigate'])
      easy.setOpt('HTTPHEADER_ORDER', 'x-a,x-b,x-c')
      easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', 'x-c,x-b,x-a')
    })
    expect(names(seen['/redirect'], tracked)).toEqual(['x-a', 'x-b', 'x-c'])
    expect(names(seen['/final'], tracked)).toEqual(['x-c', 'x-b', 'x-a'])
  })

  it('is ignored when Sec-Fetch-Mode is not navigate', async () => {
    await run((easy) => {
      easy.setOpt('HTTPHEADER', [...custom, 'Sec-Fetch-Mode: cors'])
      easy.setOpt('HTTPHEADER_ORDER', 'x-a,x-b,x-c')
      easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', 'x-c,x-b,x-a')
    })
    expect(names(seen['/final'], tracked)).toEqual(['x-a', 'x-b', 'x-c'])
  })

  it('is ignored without Sec-Fetch-Mode', async () => {
    await run((easy) => {
      easy.setOpt('HTTPHEADER', custom)
      easy.setOpt('HTTPHEADER_ORDER', 'x-a,x-b,x-c')
      easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', 'x-c,x-b,x-a')
    })
    expect(names(seen['/final'], tracked)).toEqual(['x-a', 'x-b', 'x-c'])
  })

  it('falls back to HTTPHEADER_ORDER after being cleared', async () => {
    await run((easy) => {
      easy.setOpt('HTTPHEADER', [...custom, 'Sec-Fetch-Mode: navigate'])
      easy.setOpt('HTTPHEADER_ORDER', 'x-a,x-b,x-c')
      easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', 'x-c,x-b,x-a')
      easy.setOpt('HTTPHEADER_ORDER_REDIRECTED', null)
    })
    expect(names(seen['/final'], tracked)).toEqual(['x-a', 'x-b', 'x-c'])
  })

  it('survives dupHandle and closing the original handle', async () => {
    const original = new Easy()
    original.setOpt('HTTPHEADER', [...custom, 'Sec-Fetch-Mode: navigate'])
    original.setOpt('HTTPHEADER_ORDER', 'x-a,x-b,x-c')
    original.setOpt('HTTPHEADER_ORDER_REDIRECTED', 'x-c,x-b,x-a')
    const copy = original.dupHandle()
    original.close()

    seen = {}
    await new Promise<void>((resolve) => {
      withCommonTestOptions(copy)
      copy.setOpt('URL', `http://127.0.0.1:${port}/redirect`)
      copy.setOpt('HTTP_VERSION', CurlHttpVersion.V1_1)
      copy.setOpt('FOLLOWLOCATION', true)
      copy.setOpt('TIMEOUT', 5)
      const multi = new Multi()
      multi
        .perform(copy)
        .catch(() => {})
        .finally(() => {
          multi.close()
          copy.close()
          resolve()
        })
    })
    expect(names(seen['/final'], tracked)).toEqual(['x-c', 'x-b', 'x-a'])
  })

  it('moves client hints behind Sec-Fetch-Dest for Chrome targets', async () => {
    const hints = [
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
      'user-agent',
      'sec-fetch-dest',
    ]
    await run((easy) => {
      easy.setOpt('IMPERSONATE', 'chrome154')
    })
    expect(names(seen['/redirect'], hints)).toEqual([
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
      'user-agent',
      'sec-fetch-dest',
    ])
    expect(names(seen['/final'], hints)).toEqual([
      'user-agent',
      'sec-fetch-dest',
      'sec-ch-ua',
      'sec-ch-ua-mobile',
      'sec-ch-ua-platform',
    ])
  })
})
