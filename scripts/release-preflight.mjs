// Release preflight: everything that must hold before `tauri build` makes a release.
//
// - app/src-tauri/tauri.conf.json has a CSP (not null) and bundles resources/server/
// - every version location agrees (scripts/bump-version.mjs)
// - both Linux server binaries are in place: app/src-tauri/resources/server/x86_64/ratatosk (an x86_64
//   ELF) and app/src-tauri/resources/server/aarch64/ratatosk (an aarch64 ELF)
// - with RATATOSK_REQUIRE_UPDATER set: RATATOSK_UPDATER_PUBLIC_KEY and TAURI_SIGNING_PRIVATE_KEY are real
//   values, and a generated tauri.updater.conf.json (if present) points at HTTPS with a public key
//
//   node scripts/release-preflight.mjs [--skip-server]
// Errors name what is missing; secret values are never printed.
import { existsSync, readFileSync } from 'node:fs'
import { agreedVersion, collectVersions } from './bump-version.mjs'
import { SERVER_ARCHES, UPDATER_CONFIG, enabled, isMain, realHttpsEndpoint, realValue, repoPath, repoRoot, runMain, serverBinPath } from './release-common.mjs'

/** Problems with the ELF header of the bundled server for `arch` (x86_64 or aarch64), as strings; [] when fine. */
export function checkServerBinary(bytes, arch = 'x86_64') {
  const spec = SERVER_ARCHES.find((a) => a.arch === arch)
  if (spec === undefined) throw new Error(`unknown server arch: ${arch}`)
  const path = serverBinPath(arch)
  if (bytes === null) return [`${path} is missing (build it with scripts/build-server.sh or pass --server-bin ${arch}=<file> to release-local)`]
  if (bytes.length < 64) return [`${path} is too small to be a program`]
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) return [`${path} is not an ELF (Linux) binary`]
  const errors = []
  if (bytes[4] !== 2) errors.push(`${path} is not a 64-bit ELF`)
  const machine = bytes[5] === 1 ? bytes[18] | (bytes[19] << 8) : (bytes[18] << 8) | bytes[19]
  if (machine !== spec.machine) errors.push(`${path} is not built for ${arch} (e_machine 0x${machine.toString(16)})`)
  return errors
}

export function validateReleaseConfiguration({ env, config, updaterConfig = null, requireUpdater = enabled(env.RATATOSK_REQUIRE_UPDATER) }) {
  const errors = []
  if (config?.app?.security?.csp == null) errors.push('app.security.csp in tauri.conf.json must not be null')
  const resources = config?.bundle?.resources
  const bundlesServer = Array.isArray(resources)
    ? resources.some((r) => String(r).includes('resources/server'))
    : resources != null && Object.keys(resources).some((k) => k.includes('resources/server'))
  if (!bundlesServer) errors.push('bundle.resources in tauri.conf.json must include resources/server/')
  if (requireUpdater) {
    if (!realValue(env.RATATOSK_UPDATER_PUBLIC_KEY)) errors.push('RATATOSK_UPDATER_PUBLIC_KEY')
    if (!realValue(env.TAURI_SIGNING_PRIVATE_KEY)) errors.push('TAURI_SIGNING_PRIVATE_KEY')
    if (updaterConfig !== null) {
      const updater = updaterConfig?.plugins?.updater
      if (!Array.isArray(updater?.endpoints) || updater.endpoints.length === 0 || !updater.endpoints.every(realHttpsEndpoint)) {
        errors.push(`${UPDATER_CONFIG}: plugins.updater.endpoints (real HTTPS URL)`)
      }
      if (!realValue(updater?.pubkey)) errors.push(`${UPDATER_CONFIG}: plugins.updater.pubkey`)
    }
  }
  return errors
}

/**
 * The Windows setup: Tauri NSIS settings and hooks the setup window relies on, and the setup
 * window's own config (installer/tauri.conf.json): its own identifier and a strict CSP.
 */
export function validateSetupConfiguration({ config, setupConfig, hooks }) {
  const errors = []
  const nsis = config?.bundle?.windows?.nsis ?? {}
  if (config?.bundle?.publisher !== 'Ratatosk') errors.push('bundle.publisher in tauri.conf.json must be "Ratatosk"')
  if (nsis.installMode !== 'currentUser') errors.push('bundle.windows.nsis.installMode must be currentUser')
  if (nsis.installerHooks !== 'installer/installer-hooks.nsh') errors.push('bundle.windows.nsis.installerHooks must be installer/installer-hooks.nsh')
  if (hooks === null) errors.push('app/src-tauri/installer/installer-hooks.nsh is missing')
  else {
    if (!hooks.includes('installer-language')) errors.push('installer-hooks.nsh must write installer-language')
    if (!hooks.includes('DeleteRegKey HKCU "${MANUPRODUCTKEY}"')) errors.push('installer-hooks.nsh must remove HKCU\\Software\\Ratatosk on uninstall')
    if (!hooks.includes('$UpdateMode')) errors.push('installer-hooks.nsh must skip the uninstall cleanup during updates ($UpdateMode)')
  }
  if (setupConfig === null) errors.push('installer/tauri.conf.json is missing')
  else {
    if (setupConfig.identifier !== 'dev.ratatosk.setup' || setupConfig.identifier === config?.identifier) {
      errors.push('installer/tauri.conf.json identifier must be dev.ratatosk.setup (not the app identifier)')
    }
    const csp = setupConfig?.app?.security?.csp
    if (csp == null || typeof csp !== 'object') errors.push('installer/tauri.conf.json needs a CSP')
    else {
      for (const key of ['script-src', 'style-src', 'connect-src']) {
        const value = String(csp[key] ?? '')
        if (value === '' || /unsafe-|https?:\/\/(?!ipc\.localhost)|\*/u.test(value)) {
          errors.push(`installer CSP ${key} must be strict (got: ${value || 'missing'})`)
        }
      }
    }
  }
  return errors
}

export function preflight(root, env, { skipServer = false } = {}) {
  const config = JSON.parse(readFileSync(repoPath(root, 'app/src-tauri/tauri.conf.json'), 'utf8'))
  const optional = (rel) => (existsSync(repoPath(root, rel)) ? readFileSync(repoPath(root, rel), 'utf8') : null)
  const setupText = optional('installer/tauri.conf.json')
  const updaterPath = repoPath(root, UPDATER_CONFIG)
  const updaterConfig = existsSync(updaterPath) ? JSON.parse(readFileSync(updaterPath, 'utf8')) : null
  const errors = validateReleaseConfiguration({ env, config, updaterConfig })
  errors.push(...validateSetupConfiguration({
    config,
    setupConfig: setupText === null ? null : JSON.parse(setupText),
    hooks: optional('app/src-tauri/installer/installer-hooks.nsh'),
  }))
  try {
    agreedVersion(collectVersions(root))
  } catch (error) {
    errors.push(error.message)
  }
  if (!skipServer) {
    for (const { arch } of SERVER_ARCHES) {
      const bin = repoPath(root, serverBinPath(arch))
      errors.push(...checkServerBinary(existsSync(bin) ? readFileSync(bin) : null, arch))
    }
  }
  return errors
}

async function main() {
  const errors = preflight(repoRoot(), process.env, { skipServer: process.argv.includes('--skip-server') })
  if (errors.length > 0) {
    console.error(`Release preflight failed:\n${errors.map((e) => `- ${e}`).join('\n')}`)
    process.exitCode = 1
    return
  }
  console.log('Release preflight passed.')
}

if (isMain(import.meta.url)) await runMain(main)
