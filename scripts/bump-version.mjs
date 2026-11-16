// Read, check and bump the version in every place that carries it.
//
//   node scripts/bump-version.mjs --check    # print every location; fail if they disagree
//   node scripts/bump-version.mjs 0.2.0      # set 0.2.0 everywhere and create docs/releases/v0.2.0.md
//
// Locations: app/package.json, app/package-lock.json (top level and packages[""]),
// app/src-tauri/tauri.conf.json, root Cargo.toml [workspace.package].version, every member
// Cargo.toml whose [package].version is not inherited, the ratatosk-* entries in Cargo.lock,
// and the version badge in README.md and README.ko.md.
// This script never commits or tags.
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isMain, repoRoot, runMain } from './release-common.mjs'

export const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u

const JSON_FILES = ['app/package.json', 'app/src-tauri/tauri.conf.json']
const LOCK_FILE = 'app/package-lock.json'
const README_FILES = ['README.md', 'README.ko.md']
const BADGE = /(img\.shields\.io\/badge\/version-)([0-9A-Za-z.]+?(?:--[0-9A-Za-z.]+)?)(-[0-9a-fA-F]{6})/gu
const BADGE_ALT = /(alt="Version )([^"]+)(")/gu

const read = (root, rel) => readFileSync(join(root, ...rel.split('/')), 'utf8')
const write = (root, rel, text) => writeFileSync(join(root, ...rel.split('/')), text, 'utf8')

/** [section] body of a TOML text, as { start, end } offsets of the section body, or null. */
function tomlSection(text, header) {
  const re = new RegExp(`^\\[${header.replace(/[.[\]]/gu, '\\$&')}\\][ \\t]*\\r?$`, 'mu')
  const match = re.exec(text)
  if (match === null) return null
  const start = match.index + match[0].length
  const next = /^\[/mu.exec(text.slice(start))
  return { start, end: next === null ? text.length : start + next.index }
}

const VERSION_LINE = /^(version\s*=\s*")([^"]*)(")/mu

/** Version in a TOML [section]; 'inherited' for `version.workspace = true`; null when absent. */
export function tomlVersion(text, header) {
  const section = tomlSection(text, header)
  if (section === null) return null
  const body = text.slice(section.start, section.end)
  if (/^version\.workspace\s*=\s*true/mu.test(body) || /^version\s*=\s*\{\s*workspace\s*=\s*true/mu.test(body)) return 'inherited'
  return VERSION_LINE.exec(body)?.[2] ?? null
}

export function setTomlVersion(text, header, version) {
  const section = tomlSection(text, header)
  if (section === null) throw new Error(`[${header}] not found`)
  const body = text.slice(section.start, section.end)
  if (!VERSION_LINE.test(body)) throw new Error(`[${header}] has no version line`)
  return text.slice(0, section.start) + body.replace(VERSION_LINE, `$1${version}$3`) + text.slice(section.end)
}

const LOCK_ENTRY = /(\[\[package\]\]\r?\nname = "(ratatosk-[^"]+)"\r?\nversion = ")([^"]+)(")/gu

export function cargoLockVersions(text) {
  return [...text.matchAll(LOCK_ENTRY)].map((m) => ({ name: m[2], version: m[3] }))
}

export function setCargoLockVersions(text, version) {
  return text.replace(LOCK_ENTRY, (_all, head, _name, _old, tail) => `${head}${version}${tail}`)
}

/** shields.io escapes '-' as '--' inside a badge segment. */
const badgeEscape = (version) => version.replaceAll('-', '--')
const badgeUnescape = (text) => text.replaceAll('--', '-')

export function readmeVersions(text) {
  return [
    ...[...text.matchAll(BADGE)].map((m) => badgeUnescape(m[2])),
    ...[...text.matchAll(BADGE_ALT)].map((m) => m[2]),
  ]
}

export function setReadmeVersions(text, version) {
  return text
    .replace(BADGE, (_all, head, _old, tail) => `${head}${badgeEscape(version)}${tail}`)
    .replace(BADGE_ALT, (_all, head, _old, tail) => `${head}${version}${tail}`)
}

function jsonIndent(text) {
  return /^\{\r?\n([ \t]+)"/u.exec(text)?.[1] ?? '  '
}

function rewriteJson(text, mutate) {
  const data = JSON.parse(text)
  mutate(data)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  return JSON.stringify(data, null, jsonIndent(text)).replaceAll('\n', eol) + eol
}

function memberManifests(root) {
  const text = read(root, 'Cargo.toml')
  const members = /members\s*=\s*\[([^\]]*)\]/u.exec(text)?.[1] ?? ''
  const out = []
  for (const m of members.matchAll(/"([^"]+)"/gu)) {
    const member = m[1]
    if (member.endsWith('/*')) {
      const dir = member.slice(0, -2)
      if (!existsSync(join(root, dir))) continue
      for (const name of readdirSync(join(root, dir)).sort()) {
        if (existsSync(join(root, dir, name, 'Cargo.toml'))) out.push(`${dir}/${name}/Cargo.toml`)
      }
    } else if (existsSync(join(root, member, 'Cargo.toml'))) {
      out.push(`${member}/Cargo.toml`)
    }
  }
  if (existsSync(join(root, 'crates'))) {
    for (const name of readdirSync(join(root, 'crates')).sort()) {
      const rel = `crates/${name}/Cargo.toml`
      if (existsSync(join(root, 'crates', name, 'Cargo.toml')) && !out.includes(rel)) out.push(rel)
    }
  }
  return out
}

/** Every location and the version it carries: [{ where, version }]. Inherited Cargo versions are skipped. */
export function collectVersions(root) {
  const out = []
  const add = (where, version) => out.push({ where, version: version ?? '(missing)' })
  for (const rel of JSON_FILES) add(rel, JSON.parse(read(root, rel)).version)
  if (existsSync(join(root, ...LOCK_FILE.split('/')))) {
    const lock = JSON.parse(read(root, LOCK_FILE))
    add(LOCK_FILE, lock.version)
    add(`${LOCK_FILE} packages[""]`, lock.packages?.['']?.version)
  }
  add('Cargo.toml [workspace.package]', tomlVersion(read(root, 'Cargo.toml'), 'workspace.package'))
  for (const rel of memberManifests(root)) {
    const version = tomlVersion(read(root, rel), 'package')
    if (version !== 'inherited') add(`${rel} [package]`, version)
  }
  if (existsSync(join(root, 'Cargo.lock'))) {
    for (const entry of cargoLockVersions(read(root, 'Cargo.lock'))) add(`Cargo.lock ${entry.name}`, entry.version)
  }
  for (const rel of README_FILES) {
    if (!existsSync(join(root, rel))) {
      add(`${rel} badge`, null)
      continue
    }
    const versions = readmeVersions(read(root, rel))
    if (versions.length === 0) add(`${rel} badge`, null)
    for (const version of versions) add(`${rel} badge`, version)
  }
  return out
}

/** The single version everything agrees on, or an Error listing the disagreement. */
export function agreedVersion(locations) {
  const versions = new Set(locations.map((l) => l.version))
  if (versions.size === 1) return [...versions][0]
  const lines = locations.map((l) => `  ${l.version.padEnd(12)} ${l.where}`)
  throw new Error(`Versions disagree:\n${lines.join('\n')}`)
}

export function releaseNotesStub(version) {
  return `# Ratatosk v${version}\n\nOne-sentence summary of this release.\n\n## New\n\n- **Lead phrase.** What it does.\n\n## Changed\n\n- \n\n## Fixed\n\n- \n`
}

/** Write `version` into every location. Returns the list of files touched. */
export function bumpVersion(root, version) {
  if (!SEMVER.test(version)) throw new Error(`Not a SemVer version: ${version}`)
  const touched = []
  const update = (rel, fn) => {
    const before = read(root, rel)
    const after = fn(before)
    if (after !== before) {
      write(root, rel, after)
      touched.push(rel)
    }
  }
  for (const rel of JSON_FILES) update(rel, (t) => rewriteJson(t, (d) => { d.version = version }))
  if (existsSync(join(root, ...LOCK_FILE.split('/')))) {
    update(LOCK_FILE, (t) => rewriteJson(t, (d) => {
      d.version = version
      if (d.packages?.['']) d.packages[''].version = version
    }))
  }
  update('Cargo.toml', (t) => setTomlVersion(t, 'workspace.package', version))
  for (const rel of memberManifests(root)) {
    const version0 = tomlVersion(read(root, rel), 'package')
    if (version0 !== 'inherited' && version0 !== null) update(rel, (t) => setTomlVersion(t, 'package', version))
  }
  if (existsSync(join(root, 'Cargo.lock'))) update('Cargo.lock', (t) => setCargoLockVersions(t, version))
  for (const rel of README_FILES) if (existsSync(join(root, rel))) update(rel, (t) => setReadmeVersions(t, version))
  const notes = `docs/releases/v${version}.md`
  if (!existsSync(join(root, ...notes.split('/')))) {
    mkdirSync(join(root, 'docs', 'releases'), { recursive: true })
    write(root, notes, releaseNotesStub(version))
    touched.push(notes)
  }
  return touched
}

async function main() {
  const root = repoRoot()
  const arg = process.argv[2]
  if (arg === undefined || arg === '--check') {
    const locations = collectVersions(root)
    for (const l of locations) console.log(`${l.version.padEnd(12)} ${l.where}`)
    console.log(`\nAll locations agree on ${agreedVersion(locations)}.`)
    return
  }
  const version = arg.replace(/^v/u, '')
  const touched = bumpVersion(root, version)
  agreedVersion(collectVersions(root))
  console.log(`Set version ${version} in:\n${touched.map((t) => `  ${t}`).join('\n')}`)
  console.log(`\nNext: fill in docs/releases/v${version}.md, commit, then tag v${version} yourself.`)
}

if (isMain(import.meta.url)) await runMain(main)
