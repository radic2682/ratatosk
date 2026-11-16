// Build a Windows release of Ratatosk on this PC and, if asked, publish it with the GitHub CLI.
// Linux and macOS bundles built elsewhere can be attached (--linux-dir, --mac-dir).
//
//   node scripts/release-local.mjs                    dry run: print the plan and what is missing (default)
//   node scripts/release-local.mjs --build            checks, server binary, tauri build, setup window
//                                                     (scripts/build-setup.mjs --sign), collect dist-release/v<version>/
//   node scripts/release-local.mjs --build --publish  the same, then `gh release create --verify-tag`
//   --server-bin <arch>=<file>  use this Linux musl server binary for <arch> (x86_64 or aarch64) instead of
//                         running scripts/build-server.sh; repeatable. An arch not given must already be in
//                         app/src-tauri/resources/server/<arch>/ratatosk (the preflight checks both).
//   --linux-dir <dir>     also attach a Linux build made elsewhere (CI or a Linux box): the folder holds
//                         Ratatosk_<version>_amd64.deb, Ratatosk_<version>_amd64.AppImage and its updater .sig
//                         (a tauri bundle folder with deb/ and appimage/ inside works too)
//   --mac-dir <dir>       also attach a macOS build made on a Mac: Ratatosk_<version>_universal.dmg and the
//                         updater Ratatosk.app.tar.gz with its .sig (or a bundle folder with dmg/ and macos/);
//                         the updater archive is renamed Ratatosk_<version>_universal.app.tar.gz.
//                         latest.json then gets linux-x86_64 / darwin-x86_64 + darwin-aarch64 entries.
//   --skip-checks         skip tests, lint and the release scan (only for re-running a build you just checked)
//   --draft               create the GitHub release as a draft
//   --clobber             with --publish: upload over an existing release's files
//
// Secrets come from the environment or from an env file outside the repo, given by RATATOSK_RELEASE_ENV
// (default C:\Workspace\.ratatosk-release\release.env). Values already set in the environment win.
// Setups from before the rename keep working: STRATA_RELEASE_ENV, C:\Workspace\.strata-release\release.env
// and STRATA_UPDATER_PUBLIC_KEY are used when the new names are not there.
// Secret values are never printed. This script never creates, moves or pushes tags.
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { REPOSITORY, SERVER_ARCHES, UPDATER_CONFIG, isMain, repoPath, repoRoot, runMain, serverBinPath } from './release-common.mjs'

export const DEFAULT_ENV_FILE = 'C:\\Workspace\\.ratatosk-release\\release.env'
/** Where the env file lived before the app was renamed from Strata. */
export const LEGACY_ENV_FILE = 'C:\\Workspace\\.strata-release\\release.env'
/** Secret names before the rename, read when the new name is not set. */
export const LEGACY_KEY_NAMES = { RATATOSK_UPDATER_PUBLIC_KEY: 'STRATA_UPDATER_PUBLIC_KEY' }

/**
 * The env file to read: RATATOSK_RELEASE_ENV (or the old STRATA_RELEASE_ENV) when set, else the
 * default, else the old default when only that one exists.
 */
export function chooseEnvFile(env, exists = existsSync) {
  const given = env.RATATOSK_RELEASE_ENV?.trim() || env.STRATA_RELEASE_ENV?.trim()
  if (given) return given
  if (!exists(DEFAULT_ENV_FILE) && exists(LEGACY_ENV_FILE)) return LEGACY_ENV_FILE
  return DEFAULT_ENV_FILE
}
export const SECRET_KEYS = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD', 'RATATOSK_UPDATER_PUBLIC_KEY']

/** KEY=VALUE lines, # comments, blank lines, optional `export`. Matching outer quotes are removed. */
export function parseEnvFile(text) {
  const out = {}
  for (const rawLine of text.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u.exec(line)
    if (match === null) continue
    let value = match[2].trim()
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1)
    out[match[1]] = value
  }
  return out
}

/**
 * Process env wins over the env file. The private key is the value itself or the content of
 * TAURI_SIGNING_PRIVATE_KEY_PATH. Returns { values, missing }; `missing` holds key names only.
 */
export function resolveSecrets(fileEnv, processEnv, readKeyFile = (path) => readFileSync(path, 'utf8')) {
  const pick = (key) => {
    const names = [key, LEGACY_KEY_NAMES[key]].filter(Boolean)
    for (const name of names) {
      const fromProcess = processEnv[name]
      if (fromProcess !== undefined && fromProcess !== '') return fromProcess
    }
    for (const name of names) {
      if (fileEnv[name] !== undefined && fileEnv[name] !== '') return fileEnv[name]
    }
    return ''
  }
  const values = {}
  const missing = []
  let privateKey = pick('TAURI_SIGNING_PRIVATE_KEY').trim()
  if (privateKey === '') {
    const keyPath = pick('TAURI_SIGNING_PRIVATE_KEY_PATH').trim()
    if (keyPath !== '') {
      try {
        privateKey = readKeyFile(keyPath).trim()
      } catch {
        missing.push('TAURI_SIGNING_PRIVATE_KEY_PATH (file not readable)')
      }
    }
  }
  if (privateKey !== '') values.TAURI_SIGNING_PRIVATE_KEY = privateKey
  else if (missing.length === 0) missing.push('TAURI_SIGNING_PRIVATE_KEY (or TAURI_SIGNING_PRIVATE_KEY_PATH)')
  // The key password may be empty.
  values.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = pick('TAURI_SIGNING_PRIVATE_KEY_PASSWORD')
  const publicKey = pick('RATATOSK_UPDATER_PUBLIC_KEY').trim()
  if (publicKey !== '') values.RATATOSK_UPDATER_PUBLIC_KEY = publicKey
  else missing.push('RATATOSK_UPDATER_PUBLIC_KEY')
  return { values, missing }
}

export function parseArgs(argv) {
  const options = { build: false, publish: false, clobber: false, draft: false, skipChecks: false, serverBins: {}, linuxDir: null, macDir: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const flag = arg.split('=')[0]
    if (arg === '--dry-run') options.build = false
    else if (arg === '--build') options.build = true
    else if (arg === '--publish') options.publish = true
    else if (arg === '--clobber') options.clobber = true
    else if (arg === '--draft') options.draft = true
    else if (arg === '--skip-checks') options.skipChecks = true
    else if (flag === '--linux-dir' || flag === '--mac-dir') {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[(i += 1)]
      if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${flag} needs a folder.`)
      const key = flag === '--linux-dir' ? 'linuxDir' : 'macDir'
      if (options[key] !== null) throw new Error(`${flag} given twice.`)
      options[key] = value
    }
    else if (arg === '--server-bin' || arg.startsWith('--server-bin=')) {
      const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[(i += 1)]
      if (value === undefined || value === '' || value.startsWith('--')) throw new Error('--server-bin needs <arch>=<file>.')
      const eq = value.indexOf('=')
      const arch = eq < 0 ? '' : value.slice(0, eq)
      const file = eq < 0 ? '' : value.slice(eq + 1)
      if (!SERVER_ARCHES.some((a) => a.arch === arch) || file === '') {
        throw new Error(`--server-bin needs <arch>=<file> with arch ${SERVER_ARCHES.map((a) => a.arch).join(' or ')} (got: ${value}).`)
      }
      if (arch in options.serverBins) throw new Error(`--server-bin given twice for ${arch}.`)
      options.serverBins[arch] = file
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  if (argv.includes('--dry-run') && argv.includes('--build')) throw new Error('--dry-run and --build exclude each other.')
  if (options.publish && !options.build) throw new Error('--publish needs --build (a dry run never publishes).')
  if (options.clobber && !options.publish) throw new Error('--clobber only makes sense together with --publish.')
  return options
}

/** Environment the release build always runs with (same as .github/workflows/release.yml). */
export function fixedEnv() {
  return { RATATOSK_REQUIRE_UPDATER: '1' }
}

export const tagFor = (version) => `v${version}`
export const distDir = (root, version) => join(root, 'dist-release', tagFor(version))
/** Release asset name of the server binary for `arch` (x86_64 or aarch64). */
export function serverAssetName(version, arch) {
  const spec = SERVER_ARCHES.find((a) => a.arch === arch)
  if (spec === undefined) throw new Error(`unknown server arch: ${arch}`)
  return `ratatosk-${version}-${spec.target}`
}
export const sha256Line = (bytes, name) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`

/** Bundle subfolder of the Windows download: scripts/build-setup.mjs writes the setup window there. */
export const SETUP_DIR = 'setup'

/** Picks the setup .exe (with its updater .sig) and MSI artifacts for `version` from file names. */
export function selectWindowsArtifacts(nsisNames, msiNames, version) {
  const exes = nsisNames.filter((name) => name.endsWith('-setup.exe') && name.includes(`_${version}_`))
  if (exes.length === 0) throw new Error(`NSIS -setup.exe for ${version} was not generated.`)
  if (exes.length > 1) throw new Error(`Several NSIS -setup.exe files match ${version}: ${exes.join(', ')}`)
  const exe = exes[0]
  if (!nsisNames.includes(`${exe}.sig`)) throw new Error(`Updater signature was not generated for ${exe}.`)
  const msis = msiNames.filter((name) => name.endsWith('.msi') && name.includes(`_${version}_`))
  const result = { nsis: exe, nsisSig: `${exe}.sig`, msi: null, msiSig: null }
  if (msis.length > 0) {
    result.msi = msis[0]
    if (msiNames.includes(`${msis[0]}.sig`)) result.msiSig = `${msis[0]}.sig`
  }
  return result
}

/** Picks the .deb, the .AppImage and the AppImage's updater .sig for `version`. */
export function selectLinuxArtifacts(names, version) {
  const one = (suffix) => {
    const found = names.filter((name) => name.endsWith(suffix) && name.includes(`_${version}_`))
    if (found.length === 0) throw new Error(`Linux ${suffix} for ${version} not found.`)
    if (found.length > 1) throw new Error(`Several Linux ${suffix} files match ${version}: ${found.join(', ')}`)
    return found[0]
  }
  const deb = one('.deb')
  const appimage = one('.AppImage')
  if (!names.includes(`${appimage}.sig`)) throw new Error(`Updater signature was not generated for ${appimage}.`)
  return { deb, appimage, appimageSig: `${appimage}.sig` }
}

/** Release asset name of the macOS updater archive (Tauri names it just Ratatosk.app.tar.gz). */
export const macUpdaterAssetName = (version) => `Ratatosk_${version}_universal.app.tar.gz`

/** Picks the .dmg for `version` and the updater .app.tar.gz with its .sig. */
export function selectMacArtifacts(names, version) {
  const dmgs = names.filter((name) => name.endsWith('.dmg') && name.includes(`_${version}_`))
  if (dmgs.length === 0) throw new Error(`macOS .dmg for ${version} not found.`)
  if (dmgs.length > 1) throw new Error(`Several macOS .dmg files match ${version}: ${dmgs.join(', ')}`)
  const archives = names.filter((name) => name.endsWith('.app.tar.gz'))
  if (archives.length === 0) throw new Error('macOS updater archive (.app.tar.gz) not found.')
  if (archives.length > 1) throw new Error(`Several macOS updater archives: ${archives.join(', ')}`)
  const updater = archives[0]
  if (!names.includes(`${updater}.sig`)) throw new Error(`Updater signature was not generated for ${updater}.`)
  return { dmg: dmgs[0], updater, updaterSig: `${updater}.sig`, updaterAsset: macUpdaterAssetName(version) }
}

/** Release asset names relative to the dist folder; latest.json goes last. */
export function uploadList({ windows, version, linux = null, mac = null }) {
  const files = [windows.nsis, windows.nsisSig]
  if (windows.msi) files.push(windows.msi)
  if (windows.msiSig) files.push(windows.msiSig)
  if (linux) files.push(linux.deb, linux.appimage, linux.appimageSig)
  if (mac) files.push(mac.dmg, mac.updaterAsset, `${mac.updaterAsset}.sig`)
  for (const { arch } of SERVER_ARCHES) files.push(serverAssetName(version, arch), `${serverAssetName(version, arch)}.sha256`)
  files.push('latest.json')
  return files
}

export function manifestEnv({ dir, windows, tag, pubDate, linux = null, mac = null }) {
  return {
    RATATOSK_UPDATER_BUNDLE: join(dir, windows.nsis),
    RATATOSK_UPDATER_LINUX_BUNDLE: linux ? join(dir, linux.appimage) : '',
    RATATOSK_UPDATER_MAC_BUNDLE: mac ? join(dir, mac.updaterAsset) : '',
    RATATOSK_RELEASE_TAG: tag,
    GITHUB_REPOSITORY: REPOSITORY,
    RATATOSK_UPDATE_PUB_DATE: pubDate,
    RATATOSK_UPDATE_MANIFEST: join(dir, 'latest.json'),
  }
}

export function ghCreateArgs({ tag, dir, files, notesFile = null, draft = false }) {
  return [
    'release', 'create', tag, '--repo', REPOSITORY, '--verify-tag', '--title', `Ratatosk ${tag}`,
    ...(notesFile === null ? ['--generate-notes'] : ['--notes-file', notesFile]),
    ...(draft ? ['--draft'] : ['--latest']),
    ...files.map((name) => join(dir, name)),
  ]
}

export function ghUploadArgs({ tag, dir, files }) {
  return ['release', 'upload', tag, '--repo', REPOSITORY, '--clobber', ...files.map((name) => join(dir, name))]
}

export function buildSteps({ publish, clobber, skipChecks, serverBins, hasBuildScript, linuxDir = null, macDir = null }) {
  const steps = []
  if (!skipChecks) {
    steps.push(
      'node --test "scripts/*.test.mjs"',
      'node scripts/release-scan.mjs',
      'app: npm ci, npm test, npm run build',
      'cargo fmt --check, cargo clippy --workspace --all-targets -- -D warnings, cargo test --workspace',
    )
  }
  const given = Object.keys(serverBins)
  if (given.length > 0) {
    for (const { arch } of SERVER_ARCHES) {
      if (arch in serverBins) steps.push(`copy ${arch} server binary from ${serverBins[arch]} to ${serverBinPath(arch)}`)
      else steps.push(`use the ${arch} server binary already at ${serverBinPath(arch)}`)
    }
  } else if (hasBuildScript) {
    steps.push(`bash scripts/build-server.sh --arch all (must leave ${SERVER_ARCHES.map((a) => serverBinPath(a.arch)).join(' and ')})`)
  } else {
    steps.push(`use the server binaries already at ${SERVER_ARCHES.map((a) => serverBinPath(a.arch)).join(' and ')} (no scripts/build-server.sh, no --server-bin)`)
  }
  steps.push(
    'node scripts/release-preflight.mjs (RATATOSK_REQUIRE_UPDATER=1)',
    `node scripts/write-updater-config.mjs -> ${UPDATER_CONFIG}`,
    'app: npm run tauri -- build --config src-tauri/tauri.updater.conf.json (the inner NSIS setup)',
    'node scripts/build-setup.mjs --sign: setup window + inner NSIS -> bundle/setup/Ratatosk_<version>_x64-setup.exe, signed with the updater key',
    'check the setup -setup.exe and its .sig',
    'collect installers, server binaries (x86_64, aarch64) + .sha256 into dist-release/v<version>/',
  )
  if (linuxDir !== null) steps.push(`attach the Linux .deb, .AppImage and its .sig from ${linuxDir}`)
  if (macDir !== null) steps.push(`attach the macOS .dmg and the updater .app.tar.gz + .sig from ${macDir}`)
  const platforms = ['windows-x86_64', ...(linuxDir !== null ? ['linux-x86_64'] : []), ...(macDir !== null ? ['darwin-x86_64', 'darwin-aarch64'] : [])]
  steps.push(`write latest.json (${platforms.join(', ')})`)
  if (publish) steps.push(clobber ? 'gh release upload --clobber (create if missing)' : 'gh release create --verify-tag (fails if it already exists)')
  else steps.push('stop before uploading (no --publish)')
  return steps
}

/**
 * The bash that runs scripts/build-server.sh. On Windows this must be Git Bash (the script then
 * builds inside WSL), not WSL's own bash.exe, which PATH may find first. RATATOSK_BASH overrides.
 */
export function bashCommand(env, exists, platform = process.platform) {
  if (env.RATATOSK_BASH?.trim()) return env.RATATOSK_BASH.trim()
  if (platform !== 'win32') return 'bash'
  const candidates = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && `${env.LOCALAPPDATA}\\Programs`]
    .filter(Boolean).map((base) => `${base}\\Git\\bin\\bash.exe`)
  return candidates.find((path) => exists(path)) ?? 'bash'
}

// ---- runner ----

function run(command, args, { env = process.env, cwd } = {}) {
  console.log(`\n> ${command} ${args.join(' ')}`)
  const shell = process.platform === 'win32' && (command === 'npm' || command === 'npx')
  const result = spawnSync(command, args, { stdio: 'inherit', env, cwd, shell })
  if (result.status !== 0) throw new Error(`Command failed (${result.status ?? result.signal}): ${command} ${args.join(' ')}`)
}

function capture(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const listDir = (dir) => (existsSync(dir) ? readdirSync(dir) : [])

/** Files in `dir` and in its direct subfolders (a tauri bundle folder): name -> full path. */
function listArtifacts(dir) {
  const out = new Map()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isFile()) out.set(entry.name, full)
    else if (entry.isDirectory()) {
      for (const sub of readdirSync(full, { withFileTypes: true })) {
        if (sub.isFile() && !out.has(sub.name)) out.set(sub.name, join(full, sub.name))
      }
    }
  }
  return out
}

/** The artifacts of an extra platform folder (null without one); problems go to `problems`. */
function extraArtifacts(folderOption, select, version, label, problems) {
  if (folderOption === null) return null
  const folder = resolve(folderOption)
  if (!existsSync(folder)) {
    problems.push(`${label} folder not found: ${folder}`)
    return null
  }
  const files = listArtifacts(folder)
  try {
    return { ...select([...files.keys()], version), files }
  } catch (error) {
    problems.push(`${label}: ${error.message} (in ${folder})`)
    return null
  }
}

function loadSecrets() {
  const envFile = chooseEnvFile(process.env)
  const fileFound = existsSync(envFile)
  const fileEnv = fileFound ? parseEnvFile(readFileSync(envFile, 'utf8')) : {}
  return { envFile, fileFound, ...resolveSecrets(fileEnv, process.env) }
}

function secretsProblem(secrets) {
  if (secrets.missing.length === 0) return null
  if (!secrets.fileFound) {
    return `Secrets missing (${secrets.missing.join(', ')}) and no env file at ${secrets.envFile}.\n`
      + `    Set them in the environment or create that file with KEY=VALUE lines for: ${SECRET_KEYS.join(', ')}\n`
      + '    (TAURI_SIGNING_PRIVATE_KEY_PATH may replace the private key; the password may be empty.)'
  }
  return `Missing secrets in ${secrets.envFile}: ${secrets.missing.join(', ')}`
}

function gitState(root, version) {
  const tag = tagFor(version)
  const problems = []
  if (capture('git', ['status', '--porcelain'], root) !== '') problems.push('Working tree is not clean. Commit or stash your changes first.')
  let head = ''
  try { head = capture('git', ['rev-parse', 'HEAD'], root) } catch { /* no commits */ }
  let tagCommit = ''
  try { tagCommit = capture('git', ['rev-list', '-n', '1', tag], root) } catch { /* tag missing */ }
  if (tagCommit === '') {
    problems.push(`Tag ${tag} does not exist. Create and push it yourself (this script never does):\n    git tag ${tag}\n    git push origin ${tag}`)
  } else if (tagCommit !== head) {
    problems.push(`Tag ${tag} does not point at HEAD (tag ${tagCommit.slice(0, 7)}, HEAD ${head.slice(0, 7)}).`)
  }
  return problems
}

const tagPushed = (root, tag) => capture('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], root) !== ''
const releaseExists = (root, tag) => spawnSync('gh', ['release', 'view', tag, '--repo', REPOSITORY], { cwd: root, stdio: 'ignore' }).status === 0

async function main() {
  const root = repoRoot()
  const options = parseArgs(process.argv.slice(2))
  const version = JSON.parse(readFileSync(repoPath(root, 'app/package.json'), 'utf8')).version
  const tag = tagFor(version)
  const dir = distDir(root, version)
  const secrets = loadSecrets()
  const hasBuildScript = existsSync(repoPath(root, 'scripts/build-server.sh'))
  const serverBins = Object.fromEntries(Object.entries(options.serverBins).map(([arch, file]) => [arch, resolve(file)]))
  const useBuildScript = Object.keys(serverBins).length === 0 && hasBuildScript
  const problems = []
  const secretIssue = secretsProblem(secrets)
  if (secretIssue !== null) problems.push(secretIssue)
  for (const [arch, file] of Object.entries(serverBins)) {
    if (!existsSync(file)) problems.push(`--server-bin file for ${arch} not found: ${file}`)
  }
  if (!useBuildScript) {
    for (const { arch } of SERVER_ARCHES) {
      if (!(arch in serverBins) && !existsSync(repoPath(root, serverBinPath(arch)))) {
        problems.push(`No ${arch} server binary: run scripts/build-server.sh, pass --server-bin ${arch}=<file>, or place it at ${serverBinPath(arch)}.`)
      }
    }
  }
  const linux = extraArtifacts(options.linuxDir, selectLinuxArtifacts, version, 'Linux', problems)
  const mac = extraArtifacts(options.macDir, selectMacArtifacts, version, 'macOS', problems)
  const gitProblems = gitState(root, version)
  if (options.publish) problems.push(...gitProblems)

  if (!options.build) {
    const has = (key) => !secrets.missing.some((m) => m.startsWith(key))
    console.log(`Ratatosk local release plan for ${tag} (dry run; add --build to run it)`)
    console.log(`  env file: ${secrets.envFile} (${secrets.fileFound ? 'found' : 'not found'})`)
    for (const key of ['TAURI_SIGNING_PRIVATE_KEY', 'RATATOSK_UPDATER_PUBLIC_KEY']) console.log(`  ${key}: ${has(key) ? 'set' : 'MISSING'}`)
    console.log(`  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${secrets.values.TAURI_SIGNING_PRIVATE_KEY_PASSWORD === '' ? 'empty' : 'set'}`)
    for (const { arch } of SERVER_ARCHES) {
      const source = serverBins[arch]
        ?? (useBuildScript ? 'scripts/build-server.sh' : `${serverBinPath(arch)} (${existsSync(repoPath(root, serverBinPath(arch))) ? 'present' : 'missing'})`)
      console.log(`  server binary ${arch}: ${source}`)
    }
    if (linux) console.log(`  linux: ${linux.deb}, ${linux.appimage} (+ .sig)`)
    if (mac) console.log(`  macOS: ${mac.dmg}, ${mac.updater} (+ .sig) -> ${mac.updaterAsset}`)
    console.log(`  output: ${dir}`)
    console.log('  steps:')
    buildSteps({ ...options, serverBins, hasBuildScript }).forEach((step, i) => console.log(`    ${i + 1}. ${step}`))
    if (gitProblems.length > 0 && !options.publish) console.log(`\nBefore --publish:\n${gitProblems.map((p) => `- ${p}`).join('\n')}`)
    if (problems.length > 0) {
      console.error(`\nProblems that would stop a real run:\n${problems.map((p) => `- ${p}`).join('\n')}`)
      process.exitCode = 1
    }
    return
  }

  if (problems.length > 0) throw new Error(problems.join('\n'))
  if (options.publish) {
    if (!tagPushed(root, tag)) throw new Error(`Tag ${tag} is not on origin. Push it yourself first:\n    git push origin ${tag}`)
    if (releaseExists(root, tag) && !options.clobber) throw new Error(`Release ${tag} already exists. Use --clobber to overwrite its files.`)
  }

  const app = join(root, 'app')
  const env = { ...process.env, ...secrets.values, ...fixedEnv() }
  console.log(`Releasing ${tag}`)
  if (!options.skipChecks) {
    run('node', ['--test', 'scripts/*.test.mjs'], { cwd: root })
    run('node', [join(root, 'scripts', 'release-scan.mjs')], { cwd: root })
    run('npm', ['ci'], { cwd: app })
    run('npm', ['test'], { cwd: app })
    run('npm', ['run', 'build'], { cwd: app })
    run('cargo', ['fmt', '--all', '--check'], { cwd: root })
    run('cargo', ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings'], { cwd: root })
    run('cargo', ['test', '--workspace'], { cwd: root })
  }

  if (useBuildScript) {
    run(bashCommand(process.env, existsSync), ['scripts/build-server.sh', '--arch', 'all'], { cwd: root })
  } else {
    for (const [arch, file] of Object.entries(serverBins)) {
      const bundled = repoPath(root, serverBinPath(arch))
      mkdirSync(dirname(bundled), { recursive: true })
      copyFileSync(file, bundled)
    }
  }

  run('node', [join(root, 'scripts', 'release-preflight.mjs')], { env, cwd: root })
  run('node', [join(root, 'scripts', 'write-updater-config.mjs')], { env, cwd: root })
  run('npm', ['run', 'tauri', '--', 'build', '--config', 'src-tauri/tauri.updater.conf.json'], { env, cwd: app })
  // The download is the setup window with the NSIS setup inside; it is signed again, so latest.json
  // and the updater keep working. The inner NSIS file itself is not uploaded.
  run('node', [join(root, 'scripts', 'build-setup.mjs'), '--sign'], { env, cwd: root })

  const target = process.env.CARGO_TARGET_DIR?.trim() || join(root, 'target')
  const bundle = join(target, 'release', 'bundle')
  const windows = selectWindowsArtifacts(listDir(join(bundle, SETUP_DIR)), listDir(join(bundle, 'msi')), version)

  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  copyFileSync(join(bundle, SETUP_DIR, windows.nsis), join(dir, windows.nsis))
  copyFileSync(join(bundle, SETUP_DIR, windows.nsisSig), join(dir, windows.nsisSig))
  if (windows.msi) copyFileSync(join(bundle, 'msi', windows.msi), join(dir, windows.msi))
  if (windows.msiSig) copyFileSync(join(bundle, 'msi', windows.msiSig), join(dir, windows.msiSig))
  for (const { arch } of SERVER_ARCHES) {
    const serverName = serverAssetName(version, arch)
    const serverBytes = readFileSync(repoPath(root, serverBinPath(arch)))
    writeFileSync(join(dir, serverName), serverBytes)
    writeFileSync(join(dir, `${serverName}.sha256`), sha256Line(serverBytes, serverName))
  }
  if (linux) {
    for (const name of [linux.deb, linux.appimage, linux.appimageSig]) copyFileSync(linux.files.get(name), join(dir, name))
  }
  if (mac) {
    copyFileSync(mac.files.get(mac.dmg), join(dir, mac.dmg))
    copyFileSync(mac.files.get(mac.updater), join(dir, mac.updaterAsset))
    copyFileSync(mac.files.get(mac.updaterSig), join(dir, `${mac.updaterAsset}.sig`))
  }

  const pubDate = new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z')
  run('node', [join(root, 'scripts', 'write-update-manifest.mjs')], {
    env: { ...process.env, ...manifestEnv({ dir, windows, tag, pubDate, linux, mac }) },
    cwd: root,
  })

  const files = uploadList({ windows, version, linux, mac })
  console.log(`\nPrepared ${dir}:\n${files.map((f) => `  ${f}`).join('\n')}`)
  if (!options.publish) {
    console.log('\nNot published (no --publish).')
    return
  }
  const notes = repoPath(root, `docs/releases/${tag}.md`)
  if (releaseExists(root, tag)) run('gh', ghUploadArgs({ tag, dir, files }), { cwd: root })
  else run('gh', ghCreateArgs({ tag, dir, files, notesFile: existsSync(notes) ? notes : null, draft: options.draft }), { cwd: root })
  console.log(`\nPublished https://github.com/${REPOSITORY}/releases/tag/${tag}`)
}

if (isMain(import.meta.url)) await runMain(main)
