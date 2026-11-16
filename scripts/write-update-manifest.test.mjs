import assert from 'node:assert/strict'
import test from 'node:test'
import { createUpdateManifest } from './write-update-manifest.mjs'

const input = {
  version: '0.1.0',
  packageVersion: '0.1.0',
  tag: 'v0.1.0',
  bundleName: 'Ratatosk_0.1.0_x64-setup.exe',
  signature: 'signed-content\n',
  notes: 'First release',
  pubDate: '2026-11-15T00:00:00Z',
}

test('creates a Windows manifest with the inline signature and the release asset URL', () => {
  assert.deepEqual(createUpdateManifest(input), {
    version: '0.1.0',
    notes: 'First release',
    pub_date: '2026-11-15T00:00:00Z',
    platforms: {
      'windows-x86_64': {
        signature: 'signed-content',
        url: 'https://github.com/radic2682/ratatosk/releases/download/v0.1.0/Ratatosk_0.1.0_x64-setup.exe',
      },
    },
  })
})

test('rejects version drift, missing signatures, MSI bundles and bad dates', () => {
  assert.throws(() => createUpdateManifest({ ...input, tag: 'v0.1.1' }), /version/iu)
  assert.throws(() => createUpdateManifest({ ...input, packageVersion: '0.1.1' }), /version/iu)
  assert.throws(() => createUpdateManifest({ ...input, signature: '  ' }), /signature/iu)
  assert.throws(() => createUpdateManifest({ ...input, bundleName: 'Ratatosk_0.1.0_x64_en-US.msi' }), /NSIS/u)
  assert.throws(() => createUpdateManifest({ ...input, pubDate: 'yesterday' }), /RFC 3339/u)
  assert.throws(() => createUpdateManifest({ ...input, repository: 'no-slash' }), /owner\/name/u)
})

test('adds Linux and macOS entries when those bundles ship; macOS covers both architectures', () => {
  const manifest = createUpdateManifest({
    ...input,
    extra: {
      linux: { bundleName: 'Ratatosk_0.1.0_amd64.AppImage', signature: 'linux-sig\n' },
      mac: { bundleName: 'Ratatosk_0.1.0_universal.app.tar.gz', signature: 'mac-sig' },
    },
  })
  const base = 'https://github.com/radic2682/ratatosk/releases/download/v0.1.0/'
  assert.deepEqual(Object.keys(manifest.platforms).sort(), ['darwin-aarch64', 'darwin-x86_64', 'linux-x86_64', 'windows-x86_64'])
  assert.deepEqual(manifest.platforms['linux-x86_64'], { signature: 'linux-sig', url: `${base}Ratatosk_0.1.0_amd64.AppImage` })
  assert.deepEqual(manifest.platforms['darwin-x86_64'], { signature: 'mac-sig', url: `${base}Ratatosk_0.1.0_universal.app.tar.gz` })
  assert.deepEqual(manifest.platforms['darwin-aarch64'], manifest.platforms['darwin-x86_64'])
  assert.deepEqual(Object.keys(createUpdateManifest({ ...input, extra: { linux: null, mac: undefined } }).platforms), ['windows-x86_64'])
})

test('rejects wrong Linux/macOS updater bundles', () => {
  assert.throws(() => createUpdateManifest({ ...input, extra: { linux: { bundleName: 'Ratatosk_0.1.0_amd64.deb', signature: 's' } } }), /AppImage/u)
  assert.throws(() => createUpdateManifest({ ...input, extra: { mac: { bundleName: 'Ratatosk_0.1.0_universal.dmg', signature: 's' } } }), /app\.tar\.gz/u)
  assert.throws(() => createUpdateManifest({ ...input, extra: { mac: { bundleName: 'Ratatosk.app.tar.gz', signature: 's' } } }), /version/u)
  assert.throws(() => createUpdateManifest({ ...input, extra: { linux: { bundleName: 'Ratatosk_0.1.0_amd64.AppImage', signature: ' ' } } }), /signature/u)
  assert.throws(() => createUpdateManifest({ ...input, extra: { bsd: { bundleName: 'x', signature: 's' } } }), /Unknown/u)
})
