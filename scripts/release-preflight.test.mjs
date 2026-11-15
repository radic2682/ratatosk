import assert from 'node:assert/strict'
import test from 'node:test'
import { checkServerBinary, validateReleaseConfiguration } from './release-preflight.mjs'

const config = { app: { security: { csp: "default-src 'self'" } }, bundle: { resources: { 'resources/server/': 'server/' } } }

function elf({ bits = 2, endian = 1, machine = 0x3e } = {}) {
  const bytes = new Uint8Array(64)
  bytes.set([0x7f, 0x45, 0x4c, 0x46, bits, endian])
  if (endian === 1) { bytes[18] = machine & 0xff; bytes[19] = machine >> 8 } else { bytes[18] = machine >> 8; bytes[19] = machine & 0xff }
  return bytes
}

test('a development config needs no updater credentials', () => {
  assert.deepEqual(validateReleaseConfiguration({ env: {}, config }), [])
})

test('a null CSP or a missing server resource fails', () => {
  const errors = validateReleaseConfiguration({ env: {}, config: { app: { security: { csp: null } }, bundle: {} } })
  assert.equal(errors.length, 2)
  assert.match(errors[0], /csp/u)
  assert.match(errors[1], /resources\/server/u)
  assert.deepEqual(validateReleaseConfiguration({ env: {}, config: { ...config, bundle: { resources: ['resources/server/*'] } } }), [])
})

test('a required updater needs real key material and a real generated config', () => {
  assert.deepEqual(validateReleaseConfiguration({ env: { STRATA_UPDATER_PUBLIC_KEY: 'replace-me' }, config, requireUpdater: true }),
    ['STRATA_UPDATER_PUBLIC_KEY', 'TAURI_SIGNING_PRIVATE_KEY'])
  const env = { STRATA_UPDATER_PUBLIC_KEY: 'pub', TAURI_SIGNING_PRIVATE_KEY: 'private-secret-value' }
  assert.deepEqual(validateReleaseConfiguration({ env, config, requireUpdater: true }), [])
  const bad = validateReleaseConfiguration({ env, config, requireUpdater: true, updaterConfig: {} })
  assert.equal(bad.length, 2)
  assert.equal(bad.join('\n').includes('private-secret-value'), false)
  const good = { plugins: { updater: { endpoints: ['https://github.com/radic2682/strata/releases/latest/download/latest.json'], pubkey: 'pub' } } }
  assert.deepEqual(validateReleaseConfiguration({ env, config, requireUpdater: true, updaterConfig: good }), [])
  const http = { plugins: { updater: { endpoints: ['http://github.com/x'], pubkey: 'pub' } } }
  assert.equal(validateReleaseConfiguration({ env, config, requireUpdater: true, updaterConfig: http }).length, 1)
})

test('the server binary must be a 64-bit x86_64 ELF', () => {
  assert.deepEqual(checkServerBinary(elf()), [])
  assert.match(checkServerBinary(null)[0], /missing/u)
  assert.match(checkServerBinary(new Uint8Array(10))[0], /too small/u)
  assert.match(checkServerBinary(new Uint8Array(64).fill(0x4d))[0], /not an ELF/u)
  assert.match(checkServerBinary(elf({ machine: 0xb7 })).join(), /x86_64/u, 'aarch64 rejected')
  assert.match(checkServerBinary(elf({ bits: 1 })).join(), /64-bit/u)
})
