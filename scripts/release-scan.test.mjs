import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { denylistMatcher, parseDenylist, scanHistory, scanText } from './release-scan.mjs'

test('denylist drops blank lines and comments', () => {
  assert.deepEqual(parseDenylist('# employer\nacme\n\n  widgetco  # old name\n'), ['acme', 'widgetco'])
})

test('denylist words match case-insensitively on word boundaries', () => {
  const matcher = denylistMatcher(['acme'])
  assert.equal(scanText('made by ACME corp', matcher).length, 1)
  assert.equal(scanText('acmeville is fine', matcher).length, 0)
  assert.equal(denylistMatcher([]), null)
})

test('finds personal folder paths on Windows, Linux and macOS, and leaves placeholders alone', () => {
  assert.equal(scanText(String.raw`open C:\Users\jane\notes`, null)[0]?.rule, 'personal folder path') // release-scan-allow
  assert.equal(scanText('cd /home/jane/src', null).length, 1) // release-scan-allow
  assert.equal(scanText('see /Users/jane/Library', null).length, 1) // release-scan-allow
  for (const fine of [
    'C:/Users/Public/x', String.raw`C:\Users\<name>\.ssh`, String.raw`%USERPROFILE%\.ssh`, String.raw`C:\Users\%USERNAME%`,
    '/home/dev/.ssh/authorized_keys', '/home/x/.ratatosk/bin', String.raw`C:\Users\x/.ssh`, '/home/$USER/x', '/home/<you>/x', '~/.ratatosk/bin/0.1.0/ratatosk', 'https://example.com/home/page',
  ]) {
    assert.equal(scanText(fine, null).length, 0, fine)
  }
})

test('finds email addresses but not noreply, example or test ones', () => {
  assert.equal(scanText('mail jane@corp.io', null)[0]?.rule, 'email jane@corp.io') // release-scan-allow
  assert.equal(scanText('user@example.com noreply@github.com radic2682@users.noreply.github.com dev@box.test', null).length, 0)
  assert.equal(scanText('git@github.com:radic2682/ratatosk.git git@git.example.com:team/x.git dev@host.example.com', null).length, 0)
  assert.equal(scanText('mail jane@corp.io // release-scan-allow', null).length, 0)
  assert.equal(scanText('ssh dev@localhost -p 2222', null).length, 0)
  assert.equal(scanText('ssh dev@10.0.0.5', null).length, 0)
})

test('generated third-party notices may carry upstream authors\' emails', () => {
  const line = 'Copyright (c) 2020 Some Author <author@somecorp.io>' // release-scan-allow
  assert.equal(scanText(line, null, 'THIRD_PARTY_NOTICES.md').length, 0)
  assert.equal(scanText(line, null, 'docs/notes.md').length, 1)
})

test('history scan finds deleted file contents, commit messages and author emails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratatosk-scan-history-'))
  try {
    const git = (...args) => execFileSync('git', ['-c', 'user.name=dev', '-c', 'user.email=dev@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' })
    git('init', '-q')
    writeFileSync(join(dir, 'a.txt'), 'made by acme corp\n')
    git('add', '.')
    git('commit', '-q', '-m', 'first')
    git('rm', '-q', 'a.txt')
    writeFileSync(join(dir, 'b.txt'), 'clean\n')
    git('add', '.')
    git('commit', '-q', '-m', 'ACME cleanup')
    const result = scanHistory(dir, denylistMatcher(['acme']))
    assert.equal(result.commits, 2)
    assert.ok(result.hits.some((hit) => hit.where.endsWith('a.txt')), 'deleted file content')
    assert.ok(result.hits.some((hit) => hit.where.includes('message/author')), 'commit message')
    assert.equal(scanHistory(dir, null).hits.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
