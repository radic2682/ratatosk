import assert from 'node:assert/strict'
import test from 'node:test'
import { createUpdateManifest } from './write-update-manifest.mjs'

const input = {
  version: '0.1.0',
  packageVersion: '0.1.0',
  tag: 'v0.1.0',
  bundleName: 'Strata_0.1.0_x64-setup.exe',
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
        url: 'https://github.com/radic2682/strata/releases/download/v0.1.0/Strata_0.1.0_x64-setup.exe',
      },
    },
  })
})

test('rejects version drift, missing signatures, MSI bundles and bad dates', () => {
  assert.throws(() => createUpdateManifest({ ...input, tag: 'v0.1.1' }), /version/iu)
  assert.throws(() => createUpdateManifest({ ...input, packageVersion: '0.1.1' }), /version/iu)
  assert.throws(() => createUpdateManifest({ ...input, signature: '  ' }), /signature/iu)
  assert.throws(() => createUpdateManifest({ ...input, bundleName: 'Strata_0.1.0_x64_en-US.msi' }), /NSIS/u)
  assert.throws(() => createUpdateManifest({ ...input, pubDate: 'yesterday' }), /RFC 3339/u)
  assert.throws(() => createUpdateManifest({ ...input, repository: 'no-slash' }), /owner\/name/u)
})
