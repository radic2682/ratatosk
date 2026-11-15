// Writes latest.json, the Tauri updater manifest, for a Windows NSIS release.
//
//   STRATA_UPDATER_BUNDLE=<path to Strata_X.Y.Z_x64-setup.exe>   (its .sig must sit next to it)
//   STRATA_RELEASE_TAG=vX.Y.Z
//   STRATA_UPDATE_MANIFEST=<output path>   default: latest.json in the repo root
//   STRATA_UPDATE_NOTES, STRATA_UPDATE_PUB_DATE   optional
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

export function createUpdateManifest({ version, packageVersion, tag, repository = REPOSITORY, bundleName, signature, notes, pubDate }) {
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
  return {
    version: releaseVersion,
    notes: notes?.trim() ?? '',
    pub_date: publishedAt,
    platforms: {
      'windows-x86_64': {
        signature: inlineSignature,
        url: `https://github.com/${repo}/releases/download/${encodeURIComponent(releaseTag)}/${encodeURIComponent(asset)}`,
      },
    },
  }
}

async function main() {
  const root = repoRoot()
  const pkg = JSON.parse(await readFile(resolve(root, 'app', 'package.json'), 'utf8'))
  const bundlePath = required(process.env.STRATA_UPDATER_BUNDLE, 'STRATA_UPDATER_BUNDLE')
  const outputPath = resolve(process.env.STRATA_UPDATE_MANIFEST?.trim() || resolve(root, 'latest.json'))
  const manifest = createUpdateManifest({
    version: pkg.version,
    packageVersion: pkg.version,
    tag: required(process.env.STRATA_RELEASE_TAG, 'STRATA_RELEASE_TAG'),
    repository: process.env.GITHUB_REPOSITORY?.trim() || REPOSITORY,
    bundleName: basename(bundlePath),
    signature: await readFile(`${bundlePath}.sig`, 'utf8'),
    notes: process.env.STRATA_UPDATE_NOTES ?? `Strata ${pkg.version}`,
    pubDate: process.env.STRATA_UPDATE_PUB_DATE ?? new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'),
  })
  await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`Updater manifest written to ${outputPath}.`)
}

if (isMain(import.meta.url)) await runMain(main)
