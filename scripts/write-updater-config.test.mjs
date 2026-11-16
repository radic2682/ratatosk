import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { createUpdaterConfig } from './write-updater-config.mjs'

test('a development build gets an inert override', () => {
  assert.deepEqual(createUpdaterConfig({}), {})
  assert.deepEqual(createUpdaterConfig({ RATATOSK_UPDATER_PUBLIC_KEY: 'pub' }), {})
})

test('a release build gets the GitHub endpoint and public key, never the private key', () => {
  const config = createUpdaterConfig({
    RATATOSK_REQUIRE_UPDATER: '1',
    RATATOSK_UPDATER_PUBLIC_KEY: ' public-key \n',
    TAURI_SIGNING_PRIVATE_KEY: 'private-secret',
  })
  assert.deepEqual(config, {
    bundle: { createUpdaterArtifacts: true },
    plugins: {
      updater: {
        endpoints: ['https://github.com/radic2682/ratatosk/releases/latest/download/latest.json'],
        pubkey: 'public-key',
        windows: { installMode: 'passive' },
      },
    },
  })
  assert.equal(JSON.stringify(config).includes('private-secret'), false)
})

test('a missing or placeholder public key stops the release', () => {
  assert.throws(() => createUpdaterConfig({ RATATOSK_REQUIRE_UPDATER: 'true' }), /RATATOSK_UPDATER_PUBLIC_KEY/u)
  assert.throws(() => createUpdaterConfig({ RATATOSK_REQUIRE_UPDATER: 'yes', RATATOSK_UPDATER_PUBLIC_KEY: 'replace-me' }), /placeholder/u)
})

test('the generated override is gitignored', async () => {
  const gitignore = await readFile(new URL('../.gitignore', import.meta.url), 'utf8')
  assert.match(gitignore, /^app\/src-tauri\/tauri\.updater\.conf\.json$/mu)
  assert.match(gitignore, /^\.release-denylist\.txt$/mu)
  assert.match(gitignore, /^dist-release\/$/mu)
})
