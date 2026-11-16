import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agreedVersion, bumpVersion, cargoLockVersions, collectVersions, readmeVersions, setReadmeVersions,
  setTomlVersion, tomlVersion,
} from './bump-version.mjs'
import { repoRoot } from './release-common.mjs'

test('every version location in this repo agrees right now', () => {
  const locations = collectVersions(repoRoot())
  const where = locations.map((l) => l.where)
  for (const expected of ['app/package.json', 'app/package-lock.json', 'app/src-tauri/tauri.conf.json',
    'Cargo.toml [workspace.package]', 'README.md badge', 'README.ko.md badge']) {
    assert.ok(where.some((w) => w.startsWith(expected)), `missing location ${expected}`)
  }
  assert.ok(where.some((w) => w.startsWith('Cargo.lock ratatosk-')), 'Cargo.lock ratatosk-* entries')
  assert.doesNotThrow(() => agreedVersion(locations))
})

test('reads TOML section versions and inheritance', () => {
  const text = '[package]\nname = "x"\nversion.workspace = true\n\n[dependencies]\nversion = "9"\n'
  assert.equal(tomlVersion(text, 'package'), 'inherited')
  assert.equal(tomlVersion('[workspace]\n\n[workspace.package]\nversion = "0.1.0"\nedition = "2021"\n', 'workspace.package'), '0.1.0')
  assert.equal(tomlVersion('[package]\nname = "x"\n[dependencies]\nversion = "1"\n', 'package'), null, 'never reads another section')
  assert.equal(
    setTomlVersion('[package]\nversion = "0.1.0"\n[dependencies]\nfoo = { version = "0.1.0" }\n', 'package', '0.2.0'),
    '[package]\nversion = "0.2.0"\n[dependencies]\nfoo = { version = "0.1.0" }\n',
  )
})

test('reads ratatosk entries in Cargo.lock only', () => {
  const lock = '[[package]]\nname = "serde"\nversion = "1.0.0"\n\n[[package]]\nname = "ratatosk-server"\nversion = "0.1.0"\n'
  assert.deepEqual(cargoLockVersions(lock), [{ name: 'ratatosk-server', version: '0.1.0' }])
})

test('README badge and alt text round-trip, including prerelease escaping', () => {
  const text = '<img alt="Version 0.1.0" src="https://img.shields.io/badge/version-0.1.0-2563eb">'
  assert.deepEqual(readmeVersions(text), ['0.1.0', '0.1.0'])
  const next = setReadmeVersions(text, '0.2.0-beta.1')
  assert.match(next, /version-0\.2\.0--beta\.1-2563eb/u)
  assert.deepEqual(readmeVersions(next), ['0.2.0-beta.1', '0.2.0-beta.1'])
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ratatosk-bump-'))
  const put = (rel, text) => {
    mkdirSync(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true })
    writeFileSync(join(dir, ...rel.split('/')), text)
  }
  put('Cargo.toml', '[workspace]\nmembers = ["crates/protocol", "crates/server", "app/src-tauri"]\n\n[workspace.package]\nversion = "0.1.0"\n')
  put('crates/protocol/Cargo.toml', '[package]\nname = "ratatosk-protocol"\nversion.workspace = true\n')
  put('crates/server/Cargo.toml', '[package]\nname = "ratatosk-server"\nversion = "0.1.0"\n\n[dependencies]\nx = { version = "0.1.0" }\n')
  put('app/src-tauri/Cargo.toml', '[package]\nname = "ratatosk-app"\nversion.workspace = true\n')
  put('Cargo.lock', '[[package]]\nname = "ratatosk-app"\nversion = "0.1.0"\n\n[[package]]\nname = "ratatosk-server"\nversion = "0.1.0"\n\n[[package]]\nname = "x"\nversion = "0.1.0"\n')
  put('app/package.json', '{\n  "name": "app",\n  "version": "0.1.0"\n}\n')
  put('app/package-lock.json', '{\n  "name": "app",\n  "version": "0.1.0",\n  "packages": {\n    "": {\n      "version": "0.1.0"\n    }\n  }\n}\n')
  put('app/src-tauri/tauri.conf.json', '{\n  "productName": "Ratatosk",\n  "version": "0.1.0"\n}\n')
  put('README.md', 'alt="Version 0.1.0" https://img.shields.io/badge/version-0.1.0-2563eb\n')
  put('README.ko.md', 'alt="Version 0.1.0" https://img.shields.io/badge/version-0.1.0-2563eb\n')
  return dir
}

test('bump writes every location, leaves dependency versions alone and creates a notes stub', () => {
  const dir = fixture()
  try {
    assert.equal(agreedVersion(collectVersions(dir)), '0.1.0')
    const touched = bumpVersion(dir, '0.2.0')
    assert.ok(touched.includes('docs/releases/v0.2.0.md'))
    assert.equal(agreedVersion(collectVersions(dir)), '0.2.0')
    const server = readFileSync(join(dir, 'crates/server/Cargo.toml'), 'utf8')
    assert.match(server, /x = \{ version = "0\.1\.0" \}/u)
    assert.match(readFileSync(join(dir, 'Cargo.lock'), 'utf8'), /name = "x"\nversion = "0\.1\.0"/u)
    assert.match(readFileSync(join(dir, 'crates/protocol/Cargo.toml'), 'utf8'), /version\.workspace = true/u)
    assert.ok(existsSync(join(dir, 'docs', 'releases', 'v0.2.0.md')))
    assert.throws(() => bumpVersion(dir, 'v1'), /SemVer/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('disagreement is reported with every location', () => {
  assert.throws(() => agreedVersion([{ where: 'a', version: '0.1.0' }, { where: 'b', version: '0.1.1' }]), /a[\s\S]*b/u)
})
