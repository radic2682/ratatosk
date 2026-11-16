// Builds the Windows setup people download: the setup window (installer/, crate ratatosk-setup) with
// Tauri's NSIS installer and its file list appended.
//
//   node scripts/build-setup.mjs [--sign] [--skip-cargo]
//
// Run after `npm run tauri -- build` in app/ (same CARGO_TARGET_DIR). Reads
//   <target>/release/bundle/nsis/Ratatosk_<version>_x64-setup.exe   the inner NSIS setup
//   <target>/release/nsis/x64/installer.nsi                       which files NSIS installs
// builds <target>/release/ratatosk-setup.exe (cargo build --release -p ratatosk-setup) and writes
//   <target>/release/bundle/setup/Ratatosk_<version>_x64-setup.exe  (+ .sig with --sign)
// The file name matches what latest.json and the updater expect. --sign runs `tauri signer sign`
// with TAURI_SIGNING_PRIVATE_KEY / _PASSWORD from the environment (never printed).
//
// Layout (installer/src/payload.rs reads it):
//   [stub exe][NSIS setup][manifest JSON]["RATATOSKSET1"][u64 LE NSIS length][u64 LE manifest length]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain, repoPath, repoRoot, runMain } from './release-common.mjs'

export const MAGIC = 'RATATOSKSET1'

export function footer(nsisLength, manifestLength) {
  const out = Buffer.alloc(12 + 16)
  out.write(MAGIC, 0, 'ascii')
  out.writeBigUInt64LE(BigInt(nsisLength), 12)
  out.writeBigUInt64LE(BigInt(manifestLength), 20)
  return out
}

export function assembleSetup(stub, nsis, manifestJson) {
  const manifest = Buffer.from(manifestJson, 'utf8')
  return Buffer.concat([stub, nsis, manifest, footer(nsis.length, manifest.length)])
}

/** Reads the footer back (tests, and a self-check after writing). */
export function readLayout(bytes) {
  const end = bytes.length - 28
  if (end < 0 || bytes.toString('ascii', end, end + 12) !== MAGIC) return null
  const nsisLength = Number(bytes.readBigUInt64LE(end + 12))
  const manifestLength = Number(bytes.readBigUInt64LE(end + 20))
  const stubLength = end - nsisLength - manifestLength
  if (stubLength <= 0) return null
  return { stubLength, nsisLength, manifestLength, manifest: JSON.parse(bytes.toString('utf8', stubLength + nsisLength, end)) }
}

const stripVerbatim = (path) => path.replace(/^\\\\\?\\/u, '')
const unescapeNsis = (s) => s.replace(/\$\\"/gu, '"').replace(/\$\$/gu, '$')

/**
 * Files Tauri's generated installer.nsi copies: the main binary and every `File /a "/oname=…"`.
 * Returns [{ path (relative to the install folder), source }].
 */
export function parseNsiFiles(text) {
  const define = (name) => {
    const m = new RegExp(`^!define ${name} "(.*)"\\s*$`, 'mu').exec(text)
    return m === null ? null : unescapeNsis(m[1])
  }
  const mainName = define('MAINBINARYNAME')
  const mainSource = define('MAINBINARYSRCPATH')
  if (mainName === null || mainSource === null) throw new Error('installer.nsi has no MAINBINARYNAME / MAINBINARYSRCPATH')
  const files = [{ path: `${mainName}.exe`, source: stripVerbatim(mainSource) }]
  for (const m of text.matchAll(/^\s*File \/a "\/oname=([^"]+)" "([^"]+)"\s*$/gmu)) {
    files.push({ path: unescapeNsis(m[1]).replace(/\\\\/gu, '\\'), source: stripVerbatim(unescapeNsis(m[2])) })
  }
  return { mainBinary: `${mainName}.exe`, files }
}

export function buildManifest({ version, mainBinary, files }, size = (p) => statSync(p).size) {
  return {
    version,
    mainBinary,
    files: files.map((f) => ({ path: f.path, size: size(f.source) })),
  }
}

export const setupName = (version) => `Ratatosk_${version}_x64-setup.exe`

export function parseArgs(argv) {
  const options = { sign: false, skipCargo: false }
  for (const arg of argv) {
    if (arg === '--sign') options.sign = true
    else if (arg === '--skip-cargo') options.skipCargo = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function run(command, args, cwd) {
  console.log(`\n> ${command} ${args.join(' ')}`)
  const shell = process.platform === 'win32' && (command === 'npm' || command === 'npx')
  const result = spawnSync(command, args, { stdio: 'inherit', cwd, shell })
  if (result.status !== 0) throw new Error(`Command failed (${result.status ?? result.signal}): ${command} ${args.join(' ')}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const root = repoRoot()
  const version = JSON.parse(readFileSync(repoPath(root, 'app/package.json'), 'utf8')).version
  const release = join(process.env.CARGO_TARGET_DIR?.trim() || join(root, 'target'), 'release')
  const inner = join(release, 'bundle', 'nsis', setupName(version))
  const nsi = join(release, 'nsis', 'x64', 'installer.nsi')
  for (const [what, path] of [['NSIS setup', inner], ['installer.nsi', nsi]]) {
    if (!existsSync(path)) throw new Error(`${what} not found: ${path}\nBuild the app first: cd app && npm run tauri -- build`)
  }

  if (!options.skipCargo) run('cargo', ['build', '--release', '-p', 'ratatosk-setup'], root)
  const stubPath = join(release, 'ratatosk-setup.exe')
  if (!existsSync(stubPath)) throw new Error(`ratatosk-setup.exe not found: ${stubPath}`)

  const manifest = buildManifest({ version, ...parseNsiFiles(readFileSync(nsi, 'utf8')) })
  const bytes = assembleSetup(readFileSync(stubPath), readFileSync(inner), JSON.stringify(manifest))
  const layout = readLayout(bytes)
  if (layout === null || layout.manifest.version !== version) throw new Error('assembled setup failed its own layout check')

  const outDir = join(release, 'bundle', 'setup')
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, setupName(version))
  writeFileSync(out, bytes)
  const total = manifest.files.reduce((sum, f) => sum + f.size, 0)
  console.log(`Wrote ${out} (${(bytes.length / 1048576).toFixed(1)} MB; installs ${manifest.files.length} files, ${(total / 1048576).toFixed(1)} MB)`)

  if (options.sign) {
    if (!process.env.TAURI_SIGNING_PRIVATE_KEY) throw new Error('--sign needs TAURI_SIGNING_PRIVATE_KEY in the environment.')
    run('npm', ['run', 'tauri', '--', 'signer', 'sign', out], repoPath(root, 'app'))
    if (!existsSync(`${out}.sig`)) throw new Error(`Signing did not write ${out}.sig`)
  }
}

if (isMain(import.meta.url)) await runMain(main)
