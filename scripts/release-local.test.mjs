import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_ENV_FILE, LEGACY_ENV_FILE, SETUP_DIR, chooseEnvFile, bashCommand, buildSteps, distDir, fixedEnv, ghCreateArgs, ghUploadArgs, manifestEnv, parseArgs, parseEnvFile,
  macUpdaterAssetName, resolveSecrets, selectLinuxArtifacts, selectMacArtifacts, selectWindowsArtifacts, serverAssetName, sha256Line,
  uploadList,
} from './release-local.mjs'
import { setupName } from './build-setup.mjs'

test('parses KEY=VALUE lines, comments, quotes, BOM and CRLF', () => {
  const parsed = parseEnvFile('\uFEFF# comment\r\nA=1\r\n\r\nexport B = "two words" \nC=\nD=\'x\'\nnot a line\nE=a=b\n')
  assert.deepEqual(parsed, { A: '1', B: 'two words', C: '', D: 'x', E: 'a=b' })
})

test('process env wins over the env file and empty values fall through', () => {
  const { values, missing } = resolveSecrets(
    { TAURI_SIGNING_PRIVATE_KEY: 'file-key', RATATOSK_UPDATER_PUBLIC_KEY: 'file-pub', TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'file-pw' },
    { TAURI_SIGNING_PRIVATE_KEY: 'proc-key', RATATOSK_UPDATER_PUBLIC_KEY: '' },
  )
  assert.deepEqual(missing, [])
  assert.equal(values.TAURI_SIGNING_PRIVATE_KEY, 'proc-key')
  assert.equal(values.RATATOSK_UPDATER_PUBLIC_KEY, 'file-pub')
  assert.equal(values.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, 'file-pw')
})

test('the private key can come from a key file and the password may be empty', () => {
  const { values, missing } = resolveSecrets(
    { TAURI_SIGNING_PRIVATE_KEY_PATH: 'K:\\keys\\ratatosk.key', RATATOSK_UPDATER_PUBLIC_KEY: 'pub' }, {}, (path) => `content of ${path}\n`,
  )
  assert.deepEqual(missing, [])
  assert.equal(values.TAURI_SIGNING_PRIVATE_KEY, 'content of K:\\keys\\ratatosk.key')
  assert.equal(values.TAURI_SIGNING_PRIVATE_KEY_PASSWORD, '')
})

test('missing secrets are reported by name only, never by value or error text', () => {
  const { missing } = resolveSecrets({ TAURI_SIGNING_PRIVATE_KEY: 'super-secret-value' }, {})
  assert.deepEqual(missing, ['RATATOSK_UPDATER_PUBLIC_KEY'])
  assert.equal(resolveSecrets({}, {}).missing.length, 2)
  const unreadable = resolveSecrets({ TAURI_SIGNING_PRIVATE_KEY_PATH: 'nope', RATATOSK_UPDATER_PUBLIC_KEY: 'p' }, {}, () => { throw new Error('ENOENT secret/path') })
  assert.equal(unreadable.missing.length, 1)
  assert.doesNotMatch(unreadable.missing[0], /ENOENT/u)
})

test('the default env file sits outside the repo', () => {
  assert.equal(DEFAULT_ENV_FILE.toLowerCase().includes('ssh-git-gui'), false)
  assert.match(DEFAULT_ENV_FILE, /release\.env$/u)
})

test('setups from before the rename (Strata) still work', () => {
  // The old public key name is read when the new one is not set; the new one wins.
  const old = resolveSecrets({ TAURI_SIGNING_PRIVATE_KEY: 'k', STRATA_UPDATER_PUBLIC_KEY: 'old-pub' }, {})
  assert.deepEqual(old.missing, [])
  assert.equal(old.values.RATATOSK_UPDATER_PUBLIC_KEY, 'old-pub')
  assert.equal('STRATA_UPDATER_PUBLIC_KEY' in old.values, false)
  const both = resolveSecrets({ TAURI_SIGNING_PRIVATE_KEY: 'k', STRATA_UPDATER_PUBLIC_KEY: 'old-pub' }, { RATATOSK_UPDATER_PUBLIC_KEY: 'new-pub' })
  assert.equal(both.values.RATATOSK_UPDATER_PUBLIC_KEY, 'new-pub')
  // The env file: given path, then the new default, then the old default if only it exists.
  assert.equal(chooseEnvFile({ RATATOSK_RELEASE_ENV: 'X:/a.env' }, () => false), 'X:/a.env')
  assert.equal(chooseEnvFile({ STRATA_RELEASE_ENV: ' Y:/b.env ' }, () => false), 'Y:/b.env')
  assert.equal(chooseEnvFile({}, () => false), DEFAULT_ENV_FILE)
  assert.equal(chooseEnvFile({}, (p) => p === LEGACY_ENV_FILE), LEGACY_ENV_FILE)
  assert.equal(chooseEnvFile({}, () => true), DEFAULT_ENV_FILE)
  assert.equal(LEGACY_ENV_FILE.toLowerCase().includes('ssh-git-gui'), false)
})

test('dry run is the default; publishing needs --build', () => {
  const base = { build: false, publish: false, clobber: false, draft: false, skipChecks: false, serverBins: {}, linuxDir: null, macDir: null }
  assert.deepEqual(parseArgs([]), base)
  assert.deepEqual(parseArgs(['--dry-run']), base)
  assert.deepEqual(parseArgs(['--build', '--publish', '--clobber', '--draft', '--skip-checks', '--server-bin', 'x86_64=out/ratatosk']),
    { build: true, publish: true, clobber: true, draft: true, skipChecks: true, serverBins: { x86_64: 'out/ratatosk' }, linuxDir: null, macDir: null })
  assert.deepEqual(parseArgs(['--server-bin=aarch64=/tmp/ratatosk', '--server-bin', 'x86_64=C:\\out\\ratatosk']).serverBins,
    { aarch64: '/tmp/ratatosk', x86_64: 'C:\\out\\ratatosk' })
  assert.throws(() => parseArgs(['--server-bin', 'out/ratatosk']), /<arch>=<file>/u)
  assert.throws(() => parseArgs(['--server-bin', 'riscv64=out/ratatosk']), /x86_64 or aarch64/u)
  assert.throws(() => parseArgs(['--server-bin', 'aarch64=']), /<arch>=<file>/u)
  assert.throws(() => parseArgs(['--server-bin', 'aarch64=a', '--server-bin', 'aarch64=b']), /twice/u)
  assert.throws(() => parseArgs(['--publish']), /--build/u)
  assert.throws(() => parseArgs(['--build', '--clobber']), /--publish/u)
  assert.throws(() => parseArgs(['--dry-run', '--build']), /exclude/u)
  assert.throws(() => parseArgs(['--server-bin']), /file/u)
  assert.throws(() => parseArgs(['--server-bin', '--build']), /file/u)
  assert.throws(() => parseArgs(['--nope']), /Unknown/u)
})

test('fixed env matches the release workflow', () => {
  assert.deepEqual(fixedEnv(), { RATATOSK_REQUIRE_UPDATER: '1' })
})

test('selects Windows artifacts for the exact version and requires the updater signature', () => {
  const sel = selectWindowsArtifacts(
    ['Ratatosk_0.1.0_x64-setup.exe', 'Ratatosk_0.1.0_x64-setup.exe.sig', 'Ratatosk_0.1.10_x64-setup.exe'],
    ['Ratatosk_0.1.0_x64_en-US.msi', 'Ratatosk_0.1.0_x64_en-US.msi.sig'],
    '0.1.0',
  )
  assert.deepEqual(sel, {
    nsis: 'Ratatosk_0.1.0_x64-setup.exe', nsisSig: 'Ratatosk_0.1.0_x64-setup.exe.sig',
    msi: 'Ratatosk_0.1.0_x64_en-US.msi', msiSig: 'Ratatosk_0.1.0_x64_en-US.msi.sig',
  })
  assert.throws(() => selectWindowsArtifacts(['Ratatosk_0.1.0_x64-setup.exe'], [], '0.1.0'), /signature/u)
  assert.throws(() => selectWindowsArtifacts(['Ratatosk_0.0.9_x64-setup.exe'], [], '0.1.0'), /not generated/u)
  assert.equal(selectWindowsArtifacts(['Ratatosk_0.1.0_x64-setup.exe', 'Ratatosk_0.1.0_x64-setup.exe.sig'], [], '0.1.0').msi, null)
})

test('upload list carries both server binaries with their checksums and ends with latest.json', () => {
  const windows = { nsis: 'a-setup.exe', nsisSig: 'a-setup.exe.sig', msi: 'a.msi', msiSig: null }
  assert.deepEqual(uploadList({ windows, version: '0.1.0' }), [
    'a-setup.exe', 'a-setup.exe.sig', 'a.msi',
    'ratatosk-0.1.0-x86_64-unknown-linux-musl', 'ratatosk-0.1.0-x86_64-unknown-linux-musl.sha256',
    'ratatosk-0.1.0-aarch64-unknown-linux-musl', 'ratatosk-0.1.0-aarch64-unknown-linux-musl.sha256',
    'latest.json',
  ])
  assert.equal(serverAssetName('0.1.0', 'x86_64'), 'ratatosk-0.1.0-x86_64-unknown-linux-musl')
  assert.equal(serverAssetName('0.1.0', 'aarch64'), 'ratatosk-0.1.0-aarch64-unknown-linux-musl')
  assert.throws(() => serverAssetName('0.1.0', 'arm'), /unknown server arch/u)
  assert.equal(sha256Line(Buffer.from('abc'), 'x'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  x\n')
})

test('builds manifest env and gh arguments', () => {
  const dir = distDir('R:\\repo', '0.1.0')
  assert.equal(dir, join('R:\\repo', 'dist-release', 'v0.1.0'))
  const windows = { nsis: 'a-setup.exe' }
  assert.deepEqual(manifestEnv({ dir, windows, tag: 'v0.1.0', pubDate: '2026-11-15T00:00:00Z' }), {
    RATATOSK_UPDATER_BUNDLE: join(dir, 'a-setup.exe'),
    // Empty, so a stray value in the caller's environment can't add a platform.
    RATATOSK_UPDATER_LINUX_BUNDLE: '',
    RATATOSK_UPDATER_MAC_BUNDLE: '',
    RATATOSK_RELEASE_TAG: 'v0.1.0',
    GITHUB_REPOSITORY: 'radic2682/ratatosk',
    RATATOSK_UPDATE_PUB_DATE: '2026-11-15T00:00:00Z',
    RATATOSK_UPDATE_MANIFEST: join(dir, 'latest.json'),
  })
  const create = ghCreateArgs({ tag: 'v0.1.0', dir: 'D', files: ['a', 'latest.json'], notesFile: 'n.md' })
  assert.deepEqual(create.slice(0, 11), ['release', 'create', 'v0.1.0', '--repo', 'radic2682/ratatosk', '--verify-tag', '--title', 'Ratatosk v0.1.0', '--notes-file', 'n.md', '--latest'])
  assert.equal(create.at(-1), join('D', 'latest.json'))
  assert.ok(ghCreateArgs({ tag: 'v0.1.0', dir: 'D', files: [], draft: true }).includes('--draft'))
  assert.ok(ghCreateArgs({ tag: 'v0.1.0', dir: 'D', files: [] }).includes('--generate-notes'))
  assert.deepEqual(ghUploadArgs({ tag: 'v0.1.0', dir: 'D', files: ['a'] }), ['release', 'upload', 'v0.1.0', '--repo', 'radic2682/ratatosk', '--clobber', join('D', 'a')])
})

test('plan lists checks, the server source and the publish step', () => {
  const plain = buildSteps({ publish: false, clobber: false, skipChecks: false, serverBins: {}, hasBuildScript: true })
  assert.ok(plain.some((s) => s.includes('release-scan')))
  assert.ok(plain.some((s) => s.includes('build-server.sh --arch all') && s.includes('server/aarch64/ratatosk')))
  assert.ok(plain.at(-1).includes('no --publish'))
  const pub = buildSteps({ publish: true, clobber: false, skipChecks: true, serverBins: { aarch64: 'x' }, hasBuildScript: true })
  assert.equal(pub.some((s) => s.includes('release-scan')), false)
  assert.equal(pub.some((s) => s.includes('build-server.sh')), false)
  assert.ok(pub.some((s) => s.includes('copy aarch64 server binary from x')))
  assert.ok(pub.some((s) => s.includes('use the x86_64 server binary already at app/src-tauri/resources/server/x86_64/ratatosk')))
  assert.ok(pub.at(-1).includes('--verify-tag'))
})

test('build-server.sh runs under Git Bash on Windows, not WSL bash', () => {
  const env = { ProgramFiles: 'P:\\Programs' }
  const gitBash = 'P:\\Programs\\Git\\bin\\bash.exe'
  assert.equal(bashCommand(env, (p) => p === gitBash, 'win32'), gitBash)
  assert.equal(bashCommand(env, () => false, 'win32'), 'bash')
  assert.equal(bashCommand({ RATATOSK_BASH: 'B:\\bash.exe' }, () => true, 'win32'), 'B:\\bash.exe')
  assert.equal(bashCommand(env, () => true, 'linux'), 'bash')
})

test('--linux-dir and --mac-dir take a folder once', () => {
  const opts = parseArgs(['--linux-dir', 'out/linux', '--mac-dir=out/mac'])
  assert.equal(opts.linuxDir, 'out/linux')
  assert.equal(opts.macDir, 'out/mac')
  assert.throws(() => parseArgs(['--linux-dir']), /folder/u)
  assert.throws(() => parseArgs(['--mac-dir', '--build']), /folder/u)
  assert.throws(() => parseArgs(['--mac-dir', 'a', '--mac-dir', 'b']), /twice/u)
})

test('selects Linux and macOS artifacts for the exact version', () => {
  const linux = selectLinuxArtifacts(
    ['Ratatosk_0.1.0_amd64.deb', 'Ratatosk_0.1.0_amd64.AppImage', 'Ratatosk_0.1.0_amd64.AppImage.sig', 'Ratatosk_0.1.10_amd64.deb'],
    '0.1.0',
  )
  assert.deepEqual(linux, { deb: 'Ratatosk_0.1.0_amd64.deb', appimage: 'Ratatosk_0.1.0_amd64.AppImage', appimageSig: 'Ratatosk_0.1.0_amd64.AppImage.sig' })
  assert.throws(() => selectLinuxArtifacts(['Ratatosk_0.1.0_amd64.deb', 'Ratatosk_0.1.0_amd64.AppImage'], '0.1.0'), /signature/u)
  assert.throws(() => selectLinuxArtifacts(['Ratatosk_0.1.0_amd64.AppImage', 'Ratatosk_0.1.0_amd64.AppImage.sig'], '0.1.0'), /\.deb/u)

  const mac = selectMacArtifacts(['Ratatosk_0.1.0_universal.dmg', 'Ratatosk.app.tar.gz', 'Ratatosk.app.tar.gz.sig'], '0.1.0')
  assert.deepEqual(mac, {
    dmg: 'Ratatosk_0.1.0_universal.dmg', updater: 'Ratatosk.app.tar.gz', updaterSig: 'Ratatosk.app.tar.gz.sig',
    updaterAsset: 'Ratatosk_0.1.0_universal.app.tar.gz',
  })
  assert.equal(macUpdaterAssetName('0.2.0'), 'Ratatosk_0.2.0_universal.app.tar.gz')
  assert.throws(() => selectMacArtifacts(['Ratatosk_0.1.0_universal.dmg', 'Ratatosk.app.tar.gz'], '0.1.0'), /signature/u)
  assert.throws(() => selectMacArtifacts(['Ratatosk_0.0.9_universal.dmg', 'Ratatosk.app.tar.gz', 'Ratatosk.app.tar.gz.sig'], '0.1.0'), /\.dmg/u)
})

test('extra platforms add their files before latest.json and their bundles to the manifest env', () => {
  const windows = { nsis: 'a-setup.exe', nsisSig: 'a-setup.exe.sig', msi: null, msiSig: null }
  const linux = { deb: 'l.deb', appimage: 'l.AppImage', appimageSig: 'l.AppImage.sig' }
  const mac = { dmg: 'm.dmg', updaterAsset: 'Ratatosk_0.1.0_universal.app.tar.gz' }
  const files = uploadList({ windows, version: '0.1.0', linux, mac })
  assert.deepEqual(files.slice(2, 8), ['l.deb', 'l.AppImage', 'l.AppImage.sig', 'm.dmg', 'Ratatosk_0.1.0_universal.app.tar.gz', 'Ratatosk_0.1.0_universal.app.tar.gz.sig'])
  assert.equal(files.at(-1), 'latest.json')
  const env = manifestEnv({ dir: 'D', windows, tag: 'v0.1.0', pubDate: 'p', linux, mac })
  assert.equal(env.RATATOSK_UPDATER_LINUX_BUNDLE, join('D', 'l.AppImage'))
  assert.equal(env.RATATOSK_UPDATER_MAC_BUNDLE, join('D', 'Ratatosk_0.1.0_universal.app.tar.gz'))
  const plain = manifestEnv({ dir: 'D', windows, tag: 'v0.1.0', pubDate: 'p' })
  assert.equal(plain.RATATOSK_UPDATER_LINUX_BUNDLE, '')
  assert.equal(plain.RATATOSK_UPDATER_MAC_BUNDLE, '')
  const steps = buildSteps({ publish: false, clobber: false, skipChecks: true, serverBins: {}, hasBuildScript: true, linuxDir: 'L', macDir: 'M' })
  assert.ok(steps.some((s) => s.includes('Linux') && s.includes('L')))
  assert.ok(steps.some((s) => s.includes('latest.json') && s.includes('linux-x86_64') && s.includes('darwin-aarch64')))
})

test('the Windows download is the signed setup window from build-setup, not the bare NSIS file', () => {
  const steps = buildSteps({ publish: false, clobber: false, skipChecks: true, serverBins: {}, hasBuildScript: true, linuxDir: null, macDir: null })
  const tauri = steps.findIndex((s) => s.includes('tauri -- build'))
  const setup = steps.findIndex((s) => s.includes('build-setup.mjs --sign'))
  assert.ok(tauri >= 0 && setup > tauri, 'build-setup runs after tauri build')
  assert.equal(SETUP_DIR, 'setup')
  const name = setupName('0.3.0')
  assert.deepEqual(selectWindowsArtifacts([name, `${name}.sig`], [], '0.3.0'), { nsis: name, nsisSig: `${name}.sig`, msi: null, msiSig: null })
})
