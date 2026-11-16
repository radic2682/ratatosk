// Writes latest.json, the Tauri updater manifest, for a Windows NSIS release, plus Linux and macOS
// entries when those bundles are part of the release.
//
//   RATATOSK_UPDATER_BUNDLE=<path to Ratatosk_X.Y.Z_x64-setup.exe>   (its .sig must sit next to it)
//   RATATOSK_UPDATER_LINUX_BUNDLE=<path to Ratatosk_X.Y.Z_amd64.AppImage>   optional, .sig next to it
//   RATATOSK_UPDATER_MAC_BUNDLE=<path to Ratatosk_X.Y.Z_universal.app.tar.gz>   optional, .sig next to it
//   RATATOSK_RELEASE_TAG=vX.Y.Z
//   RATATOSK_UPDATE_MANIFEST=<output path>   default: latest.json in the repo root
//   RATATOSK_UPDATE_NOTES, RATATOSK_UPDATE_PUB_DATE   optional
//   node scripts/write-update-manifest.mjs
import { basename, resolve } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { REPOSITORY, isMain, repoRoot, runMain } from './release-common.mjs'

function required(value, label) {
  const normalized = value?.trim() ?? ''
  if (normalized === '') throw new Error(`Missing ${label}.`)
  return normalized
}

const normalizedVersion = (value) => required(value, 'version').replace(/^v/u, '')

/**
 * Updater bundle kinds besides Windows: the file name must end with `suffix`; the entry is written for
 * every listed Tauri platform key (the universal macOS app serves both architectures).
 */
export const EXTRA_UPDATERS = {
  linux: { suffix: '.AppImage', platforms: ['linux-x86_64'], label: 'Linux AppImage' },
  mac: { suffix: '.app.tar.gz', platforms: ['darwin-x86_64', 'darwin-aarch64'], label: 'macOS .app.tar.gz' },
}

export function createUpdateManifest({ version, packageVersion, tag, repository = REPOSITORY, bundleName, signature, notes, pubDate, extra = {} }) {
  const releaseVersion = normalizedVersion(version)
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(releaseVersion)) throw new Error('Release version must be valid SemVer.')
  if (normalizedVersion(packageVersion) !== releaseVersion || normalizedVersion(tag) !== releaseVersion) {
    throw new Error('Release, package, and tag versions must match.')
  }
  const repo = required(repository, 'GitHub repository')
  if (!/^[^/\s]+\/[^/\s]+$/u.test(repo)) throw new Error('GitHub repository must use owner/name format.')
  const asset = required(bundleName, 'NSIS updater bundle')
  // Tauri 2 updater artifacts sign the NSIS installer itself.
  if (!asset.endsWith('-setup.exe')) throw new Error('Updater bundle must be the NSIS -setup.exe installer.')
  const inlineSignature = required(signature, 'updater signature')
  const publishedAt = required(pubDate, 'publication date')
  if (Number.isNaN(Date.parse(publishedAt))) throw new Error('Publication date must be RFC 3339 compatible.')
  const releaseTag = required(tag, 'release tag')
  const url = (name) => `https://github.com/${repo}/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(name)}`
  const platforms = { 'windows-x86_64': { signature: inlineSignature, url: url(asset) } }
  for (const [kind, entry] of Object.entries(extra)) {
    if (entry == null) continue
    const spec = EXTRA_UPDATERS[kind]
    if (spec === undefined) throw new Error(`Unknown updater bundle kind: ${kind}`)
    const name = required(entry.bundleName, `${spec.label} updater bundle`)
    if (!name.endsWith(spec.suffix)) throw new Error(`${spec.label} updater bundle must end with ${spec.suffix}.`)
    if (!name.includes(releaseVersion)) throw new Error(`${spec.label} updater bundle name must carry the release version.`)
    const sig = required(entry.signature, `${spec.label} updater signature`)
    for (const key of spec.platforms) platforms[key] = { signature: sig, url: url(name) }
  }
  return {
    version: releaseVersion,
    notes: notes?.trim() ?? '',
    pub_date: publishedAt,
    platforms,
  }
}

async function extraBundle(envValue) {
  const path = envValue?.trim()
  if (!path) return null
  return { bundleName: basename(path), signature: await readFile(`${path}.sig`, 'utf8') }
}

async function main() {
  const root = repoRoot()
  const pkg = JSON.parse(await readFile(resolve(root, 'app', 'package.json'), 'utf8'))
  const bundlePath = required(process.env.RATATOSK_UPDATER_BUNDLE, 'RATATOSK_UPDATER_BUNDLE')
  const outputPath = resolve(process.env.RATATOSK_UPDATE_MANIFEST?.trim() || resolve(root, 'latest.json'))
  const manifest = createUpdateManifest({
    version: pkg.version,
    packageVersion: pkg.version,
    tag: required(process.env.RATATOSK_RELEASE_TAG, 'RATATOSK_RELEASE_TAG'),
    repository: process.env.GITHUB_REPOSITORY?.trim() || REPOSITORY,
    bundleName: basename(bundlePath),
    signature: await readFile(`${bundlePath}.sig`, 'utf8'),
    notes: process.env.RATATOSK_UPDATE_NOTES ?? `Ratatosk ${pkg.version}`,
    pubDate: process.env.RATATOSK_UPDATE_PUB_DATE ?? new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'),
    extra: {
      linux: await extraBundle(process.env.RATATOSK_UPDATER_LINUX_BUNDLE),
      mac: await extraBundle(process.env.RATATOSK_UPDATER_MAC_BUNDLE),
    },
  })
  await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`Updater manifest written to ${outputPath}.`)
}

if (isMain(import.meta.url)) await runMain(main)
