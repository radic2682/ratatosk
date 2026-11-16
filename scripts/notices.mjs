// Generates THIRD_PARTY_NOTICES.md from the real dependency graphs:
//   - ratatosk-server for x86_64-unknown-linux-musl (the binary the app uploads to SSH hosts)
//   - ratatosk-app for x86_64-pc-windows-msvc (the desktop app)
//   - production dependencies in app/package-lock.json (bundled into the frontend)
// Packages are grouped by license expression; each distinct license text appears once, with the
// copyright lines of every package that uses it. Dev and build-only dependencies are left out.
//
//   node scripts/notices.mjs            # write THIRD_PARTY_NOTICES.md
//   node scripts/notices.mjs --check    # fail if the file is out of date
// Needs `cargo` and an installed app/node_modules (npm ci) for the license files.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isMain, repoRoot, runMain } from './release-common.mjs'

const LICENSE_FILE = /^(?:licen[cs]e|copying|unlicense|notice)(?:[-_.].*)?$/iu
// "Copyright (c) ...", "Copyright 2020 ...", "(c) 2020 ...", or "Copyright ..." with a year on the line.
// Plain sentences that start with "Copyright Holder" (as in the OFL) stay in the license body.
const COPYRIGHT_LINE = /^\s*(?:copyright\s*(?:\(c\)|©|\d{4})|copyright\b.*\b(?:19|20)\d{2}\b|\(c\)\s*\d{4}|©\s*\d{4})/iu
const TEMPLATE_COPYRIGHT = /\[yyyy\]|\{yyyy\}|<year>|\[name of copyright owner\]|<copyright holders>|\{name of copyright owner\}/iu

/** Splits a license file into its copyright lines and a whitespace-normalized body. */
export function splitLicenseText(text) {
  const copyrights = []
  const body = []
  for (const raw of text.replace(/^﻿/u, '').replace(/\r\n?/gu, '\n').split('\n')) {
    const line = raw.replace(/\s+$/u, '')
    if (COPYRIGHT_LINE.test(line) && !TEMPLATE_COPYRIGHT.test(line)) copyrights.push(line.trim())
    else body.push(line)
  }
  const joined = body.join('\n').replace(/\n{3,}/gu, '\n\n').trim()
  return { copyrights, body: joined }
}

export function textKey(body) {
  return createHash('sha256').update(body.replace(/\s+/gu, ' ').trim().toLowerCase()).digest('hex').slice(0, 16)
}

/** Best-effort SPDX label for a license body. */
export function guessLicense(body) {
  const t = body.replace(/\s+/gu, ' ')
  if (/Apache License,? Version 2\.0/iu.test(t) && /TERMS AND CONDITIONS/iu.test(t)) return 'Apache-2.0'
  // The OFL also contains "Permission is hereby granted, free of charge", so it goes before MIT.
  if (/SIL OPEN FONT LICENSE/iu.test(t)) return 'OFL-1.1'
  if (/Permission is hereby granted, free of charge/iu.test(t)) return 'MIT'
  if (/Mozilla Public License,? (?:Version )?2\.0/iu.test(t)) return 'MPL-2.0'
  if (/UNICODE LICENSE|Unicode, Inc\.|UNICODE, INC\./iu.test(t)) return 'Unicode-3.0'
  if (/Boost Software License/iu.test(t)) return 'BSL-1.0'
  if (/free and unencumbered software released into the public domain/iu.test(t)) return 'Unlicense'
  if (/CC0 1\.0 Universal|Creative Commons Zero/iu.test(t)) return 'CC0-1.0'
  if (/Permission to use, copy, modify, and\/or distribute this software/iu.test(t)) return 'ISC'
  if (/Redistribution and use in source and binary forms/iu.test(t)) return /Neither the name/iu.test(t) ? 'BSD-3-Clause' : 'BSD-2-Clause'
  if (/This software is provided 'as-is'/iu.test(t)) return 'Zlib'
  if (t.length < 2000 && /LICENSE-(?:MIT|APACHE)|dual-licensed|licensed under either/iu.test(t)) return 'License choice notice'
  return 'Other'
}

/** SPDX ids named in an expression like "(MIT OR Apache-2.0) AND Unicode-3.0". */
export function licenseIds(expression) {
  return [...new Set((expression ?? '').replace(/[()]/gu, ' ').split(/\s+/u)
    .filter((t) => t !== '' && !/^(?:OR|AND|WITH)$/iu.test(t)).map((t) => t.replace(/\+$/u, '')))]
}

/** Normal-dependency closure of `rootName` in cargo metadata JSON, without workspace members. */
export function cargoClosure(metadata, rootName) {
  const members = new Set(metadata.workspace_members)
  const packages = new Map(metadata.packages.map((p) => [p.id, p]))
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]))
  const rootId = [...members].find((id) => packages.get(id)?.name === rootName)
  if (rootId === undefined) throw new Error(`${rootName} is not a workspace member`)
  const seen = new Set([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    for (const dep of nodes.get(queue.shift())?.deps ?? []) {
      const normal = (dep.dep_kinds ?? [{ kind: null }]).some((k) => k.kind === null)
      if (normal && !seen.has(dep.pkg)) {
        seen.add(dep.pkg)
        queue.push(dep.pkg)
      }
    }
  }
  return [...seen].filter((id) => !members.has(id)).map((id) => packages.get(id))
}

/** License files in a package folder; if there are none, also look one level down (npm packages often ship them in dist/). */
export function licenseFilesIn(dir, nested = ['dist', 'license', 'licenses', 'LICENSES']) {
  if (!existsSync(dir)) return []
  const files = readdirSync(dir).filter((name) => LICENSE_FILE.test(name) && !/\.spdx$/iu.test(name) && statSync(join(dir, name)).isFile()).sort()
    .map((name) => readFileSync(join(dir, name), 'utf8'))
  if (files.length > 0) return files
  return nested.flatMap((sub) => (existsSync(join(dir, sub)) && statSync(join(dir, sub)).isDirectory() ? licenseFilesIn(join(dir, sub), []) : []))
}

function cargoPackages(root, crate, platform) {
  const json = execFileSync('cargo', ['metadata', '--format-version', '1', '--filter-platform', platform], {
    cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'],
  })
  return cargoClosure(JSON.parse(json), crate).map((p) => ({
    key: `cargo:${p.name}@${p.version}`,
    name: p.name,
    version: p.version,
    license: p.license ?? (p.license_file ? 'see license file' : 'UNKNOWN'),
    url: p.repository ?? p.homepage ?? `https://crates.io/crates/${p.name}`,
    texts: licenseFilesIn(dirname(p.manifest_path)),
  }))
}

/** Production packages of an npm v2/v3 lockfile: [{ path, name, version, license }]. */
export function npmProductionPackages(lock) {
  return Object.entries(lock.packages ?? {})
    .filter(([path, info]) => path.startsWith('node_modules/') && info.dev !== true && info.devOptional !== true)
    .map(([path, info]) => ({ path, name: path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length), version: info.version, license: info.license }))
}

function npmPackages(root) {
  const app = join(root, 'app')
  const lock = JSON.parse(readFileSync(join(app, 'package-lock.json'), 'utf8'))
  return npmProductionPackages(lock).map((p) => {
    const dir = join(app, ...p.path.split('/'))
    let url = `https://www.npmjs.com/package/${p.name}`
    let license = p.license
    if (existsSync(join(dir, 'package.json'))) {
      const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url
      if (repo) url = repo.replace(/^git\+/u, '').replace(/\.git$/u, '').replace(/^git:\/\//u, 'https://').replace(/^github:/u, 'https://github.com/')
      license ??= typeof meta.license === 'string' ? meta.license : meta.license?.type
    }
    return { key: `npm:${p.name}@${p.version}`, name: p.name, version: p.version, license: license ?? 'UNKNOWN', url, texts: licenseFilesIn(dir) }
  })
}

const byName = (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true })

/** Builds the markdown from components: [{ title, note, packages }]. Pure, for tests. */
export function renderNotices(components) {
  const texts = new Map() // key -> { label, body, users: Map(pkgKey -> { pkg, copyrights, standard }) }
  const firstTextFor = new Map() // SPDX id -> text key
  const all = new Map()
  for (const c of components) for (const p of c.packages) all.set(p.key, p)
  const withoutFiles = []
  for (const pkg of [...all.values()].sort(byName)) {
    let found = false
    for (const raw of pkg.texts) {
      const { copyrights, body } = splitLicenseText(raw)
      if (body.length < 40) continue
      found = true
      const key = textKey(body)
      if (!texts.has(key)) texts.set(key, { label: guessLicense(body), body, users: new Map() })
      const entry = texts.get(key)
      const user = entry.users.get(pkg.key) ?? { pkg, copyrights: [], standard: false }
      for (const line of copyrights) if (!user.copyrights.includes(line)) user.copyrights.push(line)
      entry.users.set(pkg.key, user)
      if (!firstTextFor.has(entry.label)) firstTextFor.set(entry.label, key)
    }
    if (!found) withoutFiles.push(pkg)
  }
  const unmatched = []
  for (const pkg of withoutFiles) {
    let attached = false
    for (const id of licenseIds(pkg.license)) {
      const key = firstTextFor.get(id)
      if (key === undefined) continue
      texts.get(key).users.set(pkg.key, { pkg, copyrights: [], standard: true })
      attached = true
    }
    if (!attached) unmatched.push(pkg)
  }

  const out = []
  out.push('# Third-Party Notices', '')
  out.push('Ratatosk is MIT licensed (see [LICENSE](LICENSE)). It is built on the open-source packages listed below.')
  out.push('Their copyright and license notices must stay available with every copy of Ratatosk, including the')
  out.push('`ratatosk` server binary that the app installs on SSH hosts.', '')
  out.push('This file is generated by `node scripts/notices.mjs` from `cargo metadata` and `app/package-lock.json`.')
  out.push('Do not edit it by hand; run the script again after changing dependencies.', '')
  out.push('## Contents', '')
  for (const c of components) out.push(`- ${c.title}: ${c.packages.length} packages`)
  out.push(`- License texts: ${texts.size}`, '')
  for (const c of components) {
    out.push(`## ${c.title}`, '')
    if (c.note) out.push(c.note, '')
    const groups = new Map()
    for (const p of c.packages) groups.set(p.license, [...(groups.get(p.license) ?? []), p])
    for (const license of [...groups.keys()].sort((a, b) => groups.get(b).length - groups.get(a).length || a.localeCompare(b))) {
      out.push(`### ${license}`, '')
      for (const p of groups.get(license).sort(byName)) out.push(`- ${p.name} ${p.version} (${p.url})`)
      out.push('')
    }
  }
  out.push('## License texts', '')
  out.push('Each distinct license text appears once, followed by the packages that use it and their copyright lines.')
  out.push('"Standard text" marks a package that ships no license file of its own; its declared license is shown with the common text.', '')
  const ordered = [...texts.values()].sort((a, b) => a.label.localeCompare(b.label) || b.users.size - a.users.size)
  ordered.forEach((entry, index) => {
    out.push(`### ${index + 1}. ${entry.label}`, '')
    out.push('Used by:', '')
    for (const user of [...entry.users.values()].sort((a, b) => byName(a.pkg, b.pkg))) {
      const extra = user.copyrights.length > 0 ? `: ${user.copyrights.join('; ')}` : user.standard ? ' (standard text)' : ''
      out.push(`- ${user.pkg.name} ${user.pkg.version}${extra}`)
    }
    out.push('', '```text', entry.body, '```', '')
  })
  if (unmatched.length > 0) {
    out.push('## Packages without a bundled license text', '')
    out.push('These packages ship no license file and declare a license not covered above. See their upstream page.', '')
    for (const p of unmatched) out.push(`- ${p.name} ${p.version}: ${p.license} (${p.url})`)
    out.push('')
  }
  return `${out.join('\n').replace(/\n{3,}/gu, '\n\n').trimEnd()}\n`
}

export function collectComponents(root) {
  return [
    {
      title: 'Ratatosk server (`ratatosk`, runs on SSH hosts)',
      note: 'Rust crates linked into the static `x86_64-unknown-linux-musl` server binary.',
      packages: cargoPackages(root, 'ratatosk-server', 'x86_64-unknown-linux-musl'),
    },
    {
      title: 'Ratatosk desktop app: Rust',
      note: 'Rust crates linked into the Windows app.',
      packages: cargoPackages(root, 'ratatosk-app', 'x86_64-pc-windows-msvc'),
    },
    {
      title: 'Ratatosk desktop app: JavaScript',
      note: 'Production npm packages bundled into the app frontend (fonts included).',
      packages: npmPackages(root),
    },
  ]
}

async function main() {
  const root = repoRoot()
  if (!existsSync(join(root, 'app', 'node_modules'))) throw new Error('app/node_modules is missing. Run `npm ci` in app/ first.')
  const text = renderNotices(collectComponents(root))
  const target = join(root, 'THIRD_PARTY_NOTICES.md')
  if (process.argv.includes('--check')) {
    const current = existsSync(target) ? readFileSync(target, 'utf8').replace(/\r\n/gu, '\n') : ''
    if (current !== text) {
      console.error('THIRD_PARTY_NOTICES.md is out of date. Run node scripts/notices.mjs.')
      process.exitCode = 1
      return
    }
    console.log('THIRD_PARTY_NOTICES.md is up to date.')
    return
  }
  writeFileSync(target, text, 'utf8')
  console.log(`Wrote THIRD_PARTY_NOTICES.md (${text.length} bytes).`)
}

if (isMain(import.meta.url)) await runMain(main)
