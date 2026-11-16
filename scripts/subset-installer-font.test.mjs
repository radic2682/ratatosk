import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { CHARS_OUT, FONT_OUT, SOURCES, charactersFor, missingCharacters } from './subset-installer-font.mjs'

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('character list covers ASCII and the text, without duplicates', () => {
  const chars = charactersFor(['설치 설치', 'English…'])
  assert.ok(chars.includes('A') && chars.includes('~') && chars.includes(' '))
  assert.ok(chars.includes('설') && chars.includes('치') && chars.includes('…'))
  assert.equal(new Set(chars).size, [...chars].length)
  assert.equal(missingCharacters(['설치 지우기'], chars), '지우기')
})

test('the bundled subset has every character the setup window shows', () => {
  assert.ok(existsSync(new URL(`../${FONT_OUT}`, import.meta.url)), `${FONT_OUT} is missing: node scripts/subset-installer-font.mjs`)
  const chars = read(CHARS_OUT)
  const missing = missingCharacters(SOURCES.map(read), chars)
  assert.equal(missing, '', `run node scripts/subset-installer-font.mjs (missing: ${missing})`)
})
