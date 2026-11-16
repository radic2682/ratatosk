import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { MAGIC, assembleSetup, buildManifest, footer, parseArgs, parseNsiFiles, readLayout, setupName } from './build-setup.mjs'

const NSI = String.raw`
!define MAINBINARYNAME "ratatosk-app"
!define MAINBINARYSRCPATH "C:\work\target\release\ratatosk-app.exe"
Section Install
  File "${'$'}{MAINBINARYSRCPATH}"
    CreateDirectory "$INSTDIR\server\x86_64"
    File /a "/oname=server\README.txt" "C:\work\app\src-tauri\resources\server\README.txt"
    File /a "/oname=server\x86_64\ratatosk" "\\?\C:\work\app\src-tauri\resources\server\x86_64\ratatosk"
SectionEnd
`

test('reads the files Tauri NSIS installs from installer.nsi', () => {
  const { mainBinary, files } = parseNsiFiles(NSI)
  assert.equal(mainBinary, 'ratatosk-app.exe')
  assert.deepEqual(files, [
    { path: 'ratatosk-app.exe', source: 'C:\\work\\target\\release\\ratatosk-app.exe' },
    { path: 'server\\README.txt', source: 'C:\\work\\app\\src-tauri\\resources\\server\\README.txt' },
    { path: 'server\\x86_64\\ratatosk', source: 'C:\\work\\app\\src-tauri\\resources\\server\\x86_64\\ratatosk' },
  ])
  assert.throws(() => parseNsiFiles('nothing'), /MAINBINARYNAME/u)
})

test('manifest carries version, main binary and sizes', () => {
  const sizes = { a: 10, b: 20 }
  const m = buildManifest({ version: '1.2.3', mainBinary: 'x.exe', files: [{ path: 'x.exe', source: 'a' }, { path: 'y', source: 'b' }] }, (p) => sizes[p])
  assert.deepEqual(m, { version: '1.2.3', mainBinary: 'x.exe', files: [{ path: 'x.exe', size: 10 }, { path: 'y', size: 20 }] })
})

test('setup layout matches installer/src/payload.rs', () => {
  const f = footer(5, 7)
  assert.equal(f.length, 28)
  assert.equal(f.toString('ascii', 0, 12), MAGIC)
  assert.equal(f.readBigUInt64LE(12), 5n)
  assert.equal(f.readBigUInt64LE(20), 7n)
  // The Rust side uses the same magic.
  const rust = readFileSync(new URL('../installer/src/payload.rs', import.meta.url), 'utf8')
  assert.match(rust, new RegExp(`b"${MAGIC}"`, 'u'))

  const bytes = assembleSetup(Buffer.from('STUB'), Buffer.from('NSIS!'), '{"version":"1.0.0"}')
  const layout = readLayout(bytes)
  assert.equal(layout.stubLength, 4)
  assert.equal(layout.nsisLength, 5)
  assert.deepEqual(layout.manifest, { version: '1.0.0' })
  assert.equal(bytes.subarray(0, layout.stubLength).toString(), 'STUB')
  assert.equal(readLayout(Buffer.from('plain exe without payload')), null)
})

test('file name stays what latest.json and the updater expect', () => {
  assert.equal(setupName('0.2.1'), 'Ratatosk_0.2.1_x64-setup.exe')
  assert.ok(setupName('0.2.1').endsWith('-setup.exe'))
})

test('arguments', () => {
  assert.deepEqual(parseArgs([]), { sign: false, skipCargo: false })
  assert.deepEqual(parseArgs(['--sign', '--skip-cargo']), { sign: true, skipCargo: true })
  assert.throws(() => parseArgs(['--nope']), /Unknown argument/u)
})
