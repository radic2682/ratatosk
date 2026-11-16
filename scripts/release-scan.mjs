// Pre-release scan: make sure nothing personal or private is about to be published.
//
// - Extra denylist words live outside git, because the list itself is the information to erase:
//   <repo>/.release-denylist.txt (gitignored, one word per line, # starts a comment)
//   or the file named by RATATOSK_RELEASE_DENYLIST.
// - Always checked, denylist or not: personal folder paths (C:\Users\<name>, /home/<name>,
//   /Users/<name>; placeholders such as <name>, %USERNAME%, dev or a single letter are fine) and email
//   addresses (except noreply, example, test and git@ addresses).
// - A line containing the marker release-scan-allow is skipped (for deliberate examples).
// - Targets: a folder given as an argument, else this repo's tracked and untracked-but-not-ignored files.
//
//   node scripts/release-scan.mjs              # this repo
//   node scripts/release-scan.mjs D:/export    # a folder
//   node scripts/release-scan.mjs --history    # every commit on every ref: contents, messages, authors, tags
import { execFileSync } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { isMain, repoRoot, runMain } from './release-common.mjs'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', 'gen', 'dist-release', '.claude', '.superpowers'])
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|icns|bmp|pdf|ttf|otf|woff2?|wasm|dll|exe|msi|zip|gz|bin|sqlite)$|(?:^|\/)resources\/server\//iu
const ALLOWED_EMAIL = /^git@|@(?:(?:[\w-]+\.)*example\.(?:com|org|net)|[\w.-]*\.(?:example|test|invalid|localhost)|users\.noreply\.github\.com)$|^noreply@/iu
const PLACEHOLDER_USER = String.raw`(?!(?:Public|Default|All Users|you|me|name|user|username|dev|runner|git|example|USERNAME|[a-z])(?![\w.-])|<|\$|%|\{|~)`
const USER_PATH = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]+Users[\\/]+${PLACEHOLDER_USER}[^\\/\s'"\x60)]+|(?<![\w.~-])/(?:home|Users)/${PLACEHOLDER_USER}[^/\s'"\x60)]+)`,
  'iu',
)

/** Verbatim upstream license texts (generated notices) carry their authors' emails on purpose. */
const UPSTREAM_TEXT = /(?:^|[\\/])THIRD_PARTY_NOTICES\.md$/u

/** Denylist file text -> words (no blank lines, no comments). */
export function parseDenylist(text) {
  return text.split(/\r?\n/u).map((line) => line.replace(/#.*$/u, '').trim()).filter((line) => line !== '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/** Case-insensitive match on word boundaries (no letter or digit right before or after). */
export function denylistMatcher(words) {
  if (words.length === 0) return null
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}])`, 'iu')
}

/** Flagged lines of one text: { line, rule, text }. `path` exempts upstream license text from the email rule. */
export function scanText(text, matcher, path = '') {
  const hits = []
  const upstream = UPSTREAM_TEXT.test(path)
  text.split(/\r?\n/u).forEach((content, index) => {
    const line = index + 1
    if (content.includes('release-scan-allow')) return
    const word = matcher?.exec(content)
    if (word) hits.push({ line, rule: `denylist word "${word[0]}"`, text: content.trim() })
    if (USER_PATH.test(content)) hits.push({ line, rule: 'personal folder path', text: content.trim() })
    for (const email of upstream ? [] : content.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu)) {
      if (!ALLOWED_EMAIL.test(email[0]) && !/^[\w.+-]+@\d/u.test(email[0]) && /\.[a-z]{2,}$/iu.test(email[0])) {
        hits.push({ line, rule: `email ${email[0]}`, text: content.trim() })
      }
    }
  })
  return hits
}

async function walk(root, dir = root, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(root, join(dir, entry.name), out)
    } else if (entry.isFile()) {
      out.push(relative(root, join(dir, entry.name)))
    }
  }
  return out
}

function gitFiles(root) {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter((name) => name !== '')
}

/** Hits across every commit of every ref: { where, line, rule, text }. Each blob is read once. */
export function scanHistory(root, matcher) {
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'buffer', maxBuffer: 1 << 30 })
  const hits = []
  const commits = git(['rev-list', '--all']).toString('utf8').split(/\r?\n/u).filter((id) => id !== '')
  const seen = new Set()
  for (const commit of commits) {
    const short = commit.slice(0, 8)
    const meta = git(['log', '-1', '--format=%an <%ae>%n%cn <%ce>%n%B', commit]).toString('utf8')
    for (const hit of scanText(meta, matcher)) hits.push({ where: `commit ${short} (message/author)`, ...hit })
    for (const entry of git(['ls-tree', '-r', '-z', commit]).toString('utf8').split('\0')) {
      if (entry === '') continue
      const [info, path] = entry.split('\t')
      const blob = info.split(' ')[2]
      if (matcher?.test(path) === true) hits.push({ where: `commit ${short}`, line: 0, rule: 'file path', text: path })
      if (seen.has(blob) || BINARY.test(path)) continue
      seen.add(blob)
      const content = git(['cat-file', 'blob', blob])
      if (content.length > 5_000_000) continue
      for (const hit of scanText(content.toString('utf8'), matcher, path)) hits.push({ where: `commit ${short} ${path}`, ...hit })
    }
  }
  const tags = git(['for-each-ref', '--format=%(refname:short)%09%(taggername) %(taggeremail)%09%(contents)', 'refs/tags']).toString('utf8')
  for (const hit of scanText(tags, matcher)) hits.push({ where: 'tag', ...hit })
  return { hits, commits: commits.length, blobs: seen.size }
}

async function main() {
  const root = repoRoot()
  const history = process.argv.includes('--history')
  const argument = process.argv.slice(2).find((value) => !value.startsWith('--'))
  const target = argument === undefined ? root : resolve(argument)
  // STRATA_RELEASE_DENYLIST: the name before the app was renamed.
  const denylistPath = process.env.RATATOSK_RELEASE_DENYLIST?.trim() || process.env.STRATA_RELEASE_DENYLIST?.trim() || join(root, '.release-denylist.txt')
  const words = existsSync(denylistPath) ? parseDenylist(await readFile(denylistPath, 'utf8')) : []
  if (words.length === 0) console.warn('No denylist words found (.release-denylist.txt or RATATOSK_RELEASE_DENYLIST). Checking paths and emails only.')
  const matcher = denylistMatcher(words)
  if (history) {
    const result = scanHistory(target, matcher)
    for (const hit of result.hits) console.log(`${hit.where}:${hit.line}  [${hit.rule}]  ${hit.text.slice(0, 160)}`)
    if (result.hits.length > 0) {
      console.error(`\nHistory scan failed: ${result.hits.length} hit(s). The history has to be rewritten (git filter-repo).`)
      process.exitCode = 1
      return
    }
    console.log(`History scan passed (${result.commits} commits, ${result.blobs} blobs, ${words.length} denylist words).`)
    return
  }
  const files = argument === undefined ? gitFiles(target) : await walk(target)
  const denylistName = relative(target, denylistPath).replaceAll('\\', '/')
  let count = 0
  for (const file of files) {
    const name = file.replaceAll('\\', '/')
    if (BINARY.test(name) || name === denylistName) continue
    const path = join(target, file)
    if (!existsSync(path) || (await stat(path)).size > 5_000_000) continue
    for (const hit of scanText(await readFile(path, 'utf8'), matcher, name)) {
      count += 1
      console.log(`${name}:${hit.line}  [${hit.rule}]  ${hit.text.slice(0, 160)}`)
    }
  }
  if (count > 0) {
    console.error(`\nRelease scan failed: ${count} hit(s). Fix the lines above and run it again.`)
    process.exitCode = 1
    return
  }
  console.log(`Release scan passed (${files.length} files, ${words.length} denylist words).`)
}

if (isMain(import.meta.url)) await runMain(main)
