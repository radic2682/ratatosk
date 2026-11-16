// Builds the Pretendard subset the setup window bundles (installer/ui/fonts/pretendard-setup.woff2):
// printable ASCII plus every character of installer/ui/strings.js and index.html. Pretendard is
// OFL-1.1 (listed in THIRD_PARTY_NOTICES.md). Run it after changing the setup window's text:
//
//   node scripts/subset-installer-font.mjs
//
// Needs `uv` (runs fonttools' pyftsubset through uvx) and app/node_modules (npm ci in app/).
// The character list is written next to the font; scripts/subset-installer-font.test.mjs fails
// when the text uses a character the subset does not have.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isMain, repoPath, repoRoot, runMain } from './release-common.mjs'

export const SOURCES = ['installer/ui/strings.js', 'installer/ui/index.html']
export const FONT_OUT = 'installer/ui/fonts/pretendard-setup.woff2'
export const CHARS_OUT = 'installer/ui/fonts/pretendard-setup.chars.txt'
const FONT_IN = 'app/node_modules/pretendard/dist/web/variable/woff2/PretendardVariable.woff2'

/** Sorted unique characters: printable ASCII, the ellipsis, and every non-ASCII character in the texts. */
export function charactersFor(texts) {
  const set = new Set()
  for (let c = 0x20; c < 0x7f; c += 1) set.add(String.fromCodePoint(c))
  set.add('…')
  for (const text of texts) {
    for (const ch of text) if (ch.codePointAt(0) > 0x7e && !/\s/u.test(ch)) set.add(ch)
  }
  return [...set].sort((a, b) => a.codePointAt(0) - b.codePointAt(0)).join('')
}

/** Characters used by the texts that `chars` does not cover. */
export function missingCharacters(texts, chars) {
  const have = new Set(chars)
  const missing = new Set()
  for (const text of texts) {
    for (const ch of text) if (ch.codePointAt(0) > 0x7e && !/\s/u.test(ch) && !have.has(ch)) missing.add(ch)
  }
  return [...missing].join('')
}

async function main() {
  const root = repoRoot()
  if (!existsSync(repoPath(root, FONT_IN))) throw new Error(`${FONT_IN} not found. Run npm ci in app/ first.`)
  const chars = charactersFor(SOURCES.map((rel) => readFileSync(repoPath(root, rel), 'utf8')))
  writeFileSync(repoPath(root, CHARS_OUT), `${chars}\n`, 'utf8')
  const args = [
    '--from', 'fonttools[woff]', 'pyftsubset', repoPath(root, FONT_IN),
    `--text-file=${repoPath(root, CHARS_OUT)}`,
    '--flavor=woff2',
    '--layout-features=kern,liga,calt,tnum',
    '--no-hinting',
    `--output-file=${repoPath(root, FONT_OUT)}`,
  ]
  const result = spawnSync('uvx', args, { stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`pyftsubset failed (${result.status ?? result.signal})`)
  console.log(`Wrote ${FONT_OUT} (${chars.length} characters).`)
}

if (isMain(import.meta.url)) await runMain(main)
