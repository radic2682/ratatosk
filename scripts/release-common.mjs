// Shared constants and helpers for the release scripts. Dependency-free Node ESM.
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'

export const REPOSITORY = 'radic2682/ratatosk'
export const UPDATER_ENDPOINT = `https://github.com/${REPOSITORY}/releases/latest/download/latest.json`

/**
 * The Linux server builds a release ships. `arch` is the resource directory the app picks from
 * `uname -m`; `machine` is the ELF e_machine value the binary must carry.
 */
export const SERVER_ARCHES = [
  { arch: 'x86_64', target: 'x86_64-unknown-linux-musl', machine: 0x3e },
  { arch: 'aarch64', target: 'aarch64-unknown-linux-musl', machine: 0xb7 },
]

/** Where a bundled Linux server binary must sit before `tauri build` (repo-relative, forward slashes). */
export const serverBinPath = (arch) => `app/src-tauri/resources/server/${arch}/ratatosk`

/** Generated, gitignored Tauri config override that carries the updater endpoint and public key. */
export const UPDATER_CONFIG = 'app/src-tauri/tauri.updater.conf.json'

export const repoRoot = () => fileURLToPath(new URL('..', import.meta.url))
export const repoPath = (root, rel) => join(root, ...rel.split('/'))

export function enabled(value) {
  return /^(?:1|true|yes|on)$/iu.test(value ?? '')
}

/** A value that is set and is not an obvious placeholder. */
export function realValue(value) {
  const normalized = value?.trim() ?? ''
  return normalized !== '' && !/(?:replace[-_ ]?me|placeholder|example[-_ ]?key|changeme|<[^>]*>)/iu.test(normalized)
}

export function realHttpsEndpoint(value) {
  if (!realValue(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname !== 'example.com' && !url.hostname.endsWith('.example')
  } catch {
    return false
  }
}

export function isMain(metaUrl) {
  if (process.argv[1] === undefined) return false
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
  return norm(fileURLToPath(metaUrl)) === norm(process.argv[1])
}

export async function runMain(main) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
