#!/usr/bin/env node
/**
 * Copyright (c) Jonathan Cardoso Machado. All Rights Reserved.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */
// Downloads the prebuilt binding for this platform into lib/binding.
// Exits non-zero when there is none or it does not load, which fails the
// install: there is no fallback to building from source.
//
// This replaces `node-pre-gyp install` at install time. The release tarballs
// are plain `tar zcf <name>.tar.gz -C lib binding` archives, so the system
// tar extracts them (macOS and Linux, the only release targets, always have
// one) and no npm tar implementation is needed.
//
// Everything in here must use Node.js built-ins only: dev dependencies are
// not installed for consumers.
const { execFileSync } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')
const util = require('util')

const rootPath = path.resolve(__dirname, '..')
const libPath = path.join(rootPath, 'lib')
const pkg = require('../package.json')
const { binary } = pkg

const log = (...args) => console.log('node-libcurl', util.format(...args))

const fill = (template) =>
  template
    .replace(/\{version\}/g, pkg.version)
    .replace(/\{platform\}/g, process.platform)
    .replace(/\{arch\}/g, process.arch)

function bindingUrl() {
  // Same mirror setting node-pre-gyp reads, e.g.
  // npm_config_node_libcurl_binary_host_mirror=https://example.com/mirror
  const mirror =
    process.env[`npm_config_${binary.module_name}_binary_host_mirror`]
  const host = (mirror || binary.host).replace(/\/+$/, '')
  const remotePath = fill(binary.remote_path).replace(/^\.?\/+|\/+$/g, '')
  return `${host}/${remotePath ? remotePath + '/' : ''}${fill(binary.package_name)}`
}

async function download(url, file) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(5 * 60 * 1000),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`)
  }
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
}

// Only regular files and directories under binding/ may be extracted.
function checkEntries(file) {
  const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  const verbose = execFileSync('tar', ['-tvzf', file], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)

  if (!entries.length) {
    throw new Error('the archive is empty')
  }
  for (const entry of entries) {
    const parts = entry.split('/').filter((part) => part && part !== '.')
    if (
      path.isAbsolute(entry) ||
      parts[0] !== 'binding' ||
      parts.includes('..')
    ) {
      throw new Error(`unexpected archive entry: ${entry}`)
    }
  }
  for (const line of verbose) {
    if (line[0] !== '-' && line[0] !== 'd') {
      throw new Error(`unexpected archive entry type: ${line}`)
    }
  }
}

async function main() {
  const url = bindingUrl()
  const bindingFile = path.join(
    libPath,
    'binding',
    `${binary.module_name}.node`,
  )
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-libcurl-'))
  const archive = path.join(tmpDir, 'binding.tar.gz')

  try {
    log('downloading prebuilt binding from %s', url)
    await download(url, archive)
    checkEntries(archive)
    // lib/ is not part of the published package.
    fs.mkdirSync(libPath, { recursive: true })
    execFileSync('tar', ['-xzf', archive, '-C', libPath], { stdio: 'inherit' })

    // A binding that does not load here (e.g. an older glibc) must not be
    // left in place, or the install script would skip building it.
    try {
      execFileSync(
        process.execPath,
        ['-e', `require(${JSON.stringify(bindingFile)})`],
        {
          stdio: 'pipe',
        },
      )
    } catch (error) {
      fs.rmSync(bindingFile, { force: true })
      const reason =
        String(error.stderr || '')
          .split('\n')
          .find((line) => line.startsWith('Error')) || error.message
      throw new Error(`the prebuilt binding does not load: ${reason}`)
    }

    log('installed prebuilt binding to %s', bindingFile)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

main().catch((error) => {
  log('no usable prebuilt binding: %s', error.message)
  process.exit(1)
})
