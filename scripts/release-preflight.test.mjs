import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkServerBinary, preflight, validateReleaseConfiguration, validateSetupConfiguration } from './release-preflight.mjs'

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
  assert.deepEqual(validateReleaseConfiguration({ env: { RATATOSK_UPDATER_PUBLIC_KEY: 'replace-me' }, config, requireUpdater: true }),
    ['RATATOSK_UPDATER_PUBLIC_KEY', 'TAURI_SIGNING_PRIVATE_KEY'])
  const env = { RATATOSK_UPDATER_PUBLIC_KEY: 'pub', TAURI_SIGNING_PRIVATE_KEY: 'private-secret-value' }
  assert.deepEqual(validateReleaseConfiguration({ env, config, requireUpdater: true }), [])
  const bad = validateReleaseConfiguration({ env, config, requireUpdater: true, updaterConfig: {} })
  assert.equal(bad.length, 2)
  assert.equal(bad.join('\n').includes('private-secret-value'), false)
  const good = { plugins: { updater: { endpoints: ['https://github.com/radic2682/ratatosk/releases/latest/download/latest.json'], pubkey: 'pub' } } }
  assert.deepEqual(validateReleaseConfiguration({ env, config, requireUpdater: true, updaterConfig: good }), [])
  const http = { plugins: { updater: { endpoints: ['http://github.com/x'], pubkey: 'pub' } } }
  assert.equal(validateReleaseConfiguration({ env, config, requireUpdater: true, updaterConfig: http }).length, 1)
})

test('the x86_64 server binary must be a 64-bit x86_64 ELF', () => {
  assert.deepEqual(checkServerBinary(elf()), [])
  assert.deepEqual(checkServerBinary(elf(), 'x86_64'), [])
  assert.match(checkServerBinary(null)[0], /missing/u)
  assert.match(checkServerBinary(new Uint8Array(10))[0], /too small/u)
  assert.match(checkServerBinary(new Uint8Array(64).fill(0x4d))[0], /not an ELF/u)
  assert.match(checkServerBinary(elf({ machine: 0xb7 })).join(), /x86_64/u, 'aarch64 rejected')
  assert.match(checkServerBinary(elf({ bits: 1 })).join(), /64-bit/u)
})

test('the aarch64 server binary must be a 64-bit aarch64 ELF at its own path', () => {
  assert.deepEqual(checkServerBinary(elf({ machine: 0xb7 }), 'aarch64'), [])
  assert.match(checkServerBinary(null, 'aarch64')[0], /server\/aarch64\/ratatosk is missing/u)
  assert.match(checkServerBinary(elf(), 'aarch64').join(), /aarch64.*e_machine 0x3e/u, 'x86_64 rejected')
  assert.match(checkServerBinary(elf({ machine: 0xb7, bits: 1 }), 'aarch64').join(), /64-bit/u)
  assert.throws(() => checkServerBinary(elf(), 'riscv64'), /unknown server arch/u)
})

test('preflight requires both server binaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'ratatosk-preflight-'))
  try {
    mkdirSync(join(root, 'app', 'src-tauri'), { recursive: true })
    writeFileSync(join(root, 'app', 'src-tauri', 'tauri.conf.json'), JSON.stringify(config))
    const serverErrors = () => preflight(root, {}).filter((e) => e.includes('resources/server/'))
    assert.equal(serverErrors().length, 2)
    for (const [arch, machine] of [['x86_64', 0x3e], ['aarch64', 0xb7]]) {
      mkdirSync(join(root, 'app', 'src-tauri', 'resources', 'server', arch), { recursive: true })
      writeFileSync(join(root, 'app', 'src-tauri', 'resources', 'server', arch, 'ratatosk'), elf({ machine }))
    }
    assert.deepEqual(serverErrors(), [])
    writeFileSync(join(root, 'app', 'src-tauri', 'resources', 'server', 'aarch64', 'ratatosk'), elf())
    assert.match(serverErrors().join(), /aarch64\/ratatosk is not built for aarch64/u)
    assert.deepEqual(preflight(root, {}, { skipServer: true }).filter((e) => e.includes('resources/server/')), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the repository setup config passes the setup checks', () => {
  const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')
  assert.deepEqual(validateSetupConfiguration({
    config: JSON.parse(read('app/src-tauri/tauri.conf.json')),
    setupConfig: JSON.parse(read('installer/tauri.conf.json')),
    hooks: read('app/src-tauri/installer/installer-hooks.nsh'),
  }), [])
})

test('setup checks catch a lowercase publisher, missing hooks and a loose setup CSP', () => {
  const config = { identifier: 'dev.ratatosk.app', bundle: { publisher: 'ratatosk', windows: { nsis: { installMode: 'perMachine' } } } }
  const setupConfig = { identifier: 'dev.ratatosk.app', app: { security: { csp: { 'script-src': "'self' 'unsafe-inline'", 'style-src': "'self'", 'connect-src': 'ipc: https://example.org' } } } }
  const errors = validateSetupConfiguration({ config, setupConfig, hooks: 'nothing here' }).join('\n')
  for (const part of ['publisher', 'installMode', 'installerHooks', 'installer-language', 'HKCU', 'UpdateMode', 'identifier', 'script-src', 'connect-src']) {
    assert.ok(errors.includes(part), `expected an error about ${part}`)
  }
  assert.ok(!errors.includes('style-src'))
  assert.match(validateSetupConfiguration({ config, setupConfig: null, hooks: null }).join(), /installer-hooks\.nsh is missing.*installer\/tauri\.conf\.json is missing/su)
})
