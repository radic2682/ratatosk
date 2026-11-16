import assert from 'node:assert/strict'
import test from 'node:test'
import { cargoClosure, guessLicense, licenseIds, npmProductionPackages, renderNotices, splitLicenseText } from './notices.mjs'

const MIT = (holder) => `MIT License\n\nCopyright (c) 2024 ${holder}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software, to deal in the Software without restriction.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.\n`

test('splits copyright lines from the body and ignores template placeholders', () => {
  const { copyrights, body } = splitLicenseText(MIT('Alpha Devs'))
  assert.deepEqual(copyrights, ['Copyright (c) 2024 Alpha Devs'])
  assert.equal(body.includes('Alpha'), false)
  assert.deepEqual(splitLicenseText('Copyright [yyyy] [name of copyright owner]\nApache body').copyrights, [])
})

test('guesses common licenses and parses SPDX expressions', () => {
  assert.equal(guessLicense(splitLicenseText(MIT('x')).body), 'MIT')
  assert.equal(guessLicense('SIL OPEN FONT LICENSE Version 1.1\nPermission is hereby granted, free of charge, to any person'), 'OFL-1.1', 'the OFL is not MIT')
  assert.equal(guessLicense('Redistribution and use in source and binary forms ... Neither the name'), 'BSD-3-Clause')
  assert.deepEqual(licenseIds('(MIT OR Apache-2.0) AND Unicode-3.0'), ['MIT', 'Apache-2.0', 'Unicode-3.0'])
  assert.deepEqual(licenseIds('Apache-2.0 WITH LLVM-exception'), ['Apache-2.0', 'LLVM-exception'])
})

test('cargo closure follows normal dependencies only and drops workspace members', () => {
  const metadata = {
    workspace_members: ['ws#ratatosk-server', 'ws#ratatosk-protocol'],
    packages: [
      { id: 'ws#ratatosk-server', name: 'ratatosk-server' }, { id: 'ws#ratatosk-protocol', name: 'ratatosk-protocol' },
      { id: 'r#serde', name: 'serde' }, { id: 'r#tempfile', name: 'tempfile' }, { id: 'r#cc', name: 'cc' }, { id: 'r#itoa', name: 'itoa' },
    ],
    resolve: {
      nodes: [
        { id: 'ws#ratatosk-server', deps: [
          { pkg: 'ws#ratatosk-protocol', dep_kinds: [{ kind: null }] },
          { pkg: 'r#tempfile', dep_kinds: [{ kind: 'dev' }] },
          { pkg: 'r#cc', dep_kinds: [{ kind: 'build' }] },
        ] },
        { id: 'ws#ratatosk-protocol', deps: [{ pkg: 'r#serde', dep_kinds: [{ kind: null }] }] },
        { id: 'r#serde', deps: [{ pkg: 'r#itoa', dep_kinds: [{ kind: null, target: null }] }] },
      ],
    },
  }
  assert.deepEqual(cargoClosure(metadata, 'ratatosk-server').map((p) => p.name).sort(), ['itoa', 'serde'])
})

test('npm production packages skip dev and dev-optional entries', () => {
  const lock = { packages: {
    '': { name: 'app' },
    'node_modules/react': { version: '19.1.0', license: 'MIT' },
    'node_modules/vite': { version: '8.0.0', dev: true },
    'node_modules/fsevents': { version: '2.3.3', devOptional: true },
    'node_modules/a/node_modules/b': { version: '1.0.0', license: 'ISC' },
  } }
  assert.deepEqual(npmProductionPackages(lock).map((p) => `${p.name}@${p.version}`), ['react@19.1.0', 'b@1.0.0'])
})

test('renders each license text once with every package\'s copyright line', () => {
  const pkg = (name, license, texts) => ({ key: `cargo:${name}@1.0.0`, name, version: '1.0.0', license, url: `https://example.com/${name}`, texts })
  const markdown = renderNotices([
    { title: 'Server', note: '', packages: [pkg('alpha', 'MIT', [MIT('Alpha Devs')]), pkg('beta', 'MIT OR Apache-2.0', [MIT('Beta Devs')])] },
    { title: 'App', note: '', packages: [pkg('alpha', 'MIT', [MIT('Alpha Devs')]), pkg('gamma', 'MIT', []), pkg('delta', 'Zlib', [])] },
  ])
  assert.equal(markdown.match(/Permission is hereby granted/gu).length, 1)
  assert.match(markdown, /- alpha 1\.0\.0: Copyright \(c\) 2024 Alpha Devs/u)
  assert.match(markdown, /- beta 1\.0\.0: Copyright \(c\) 2024 Beta Devs/u)
  assert.match(markdown, /- gamma 1\.0\.0 \(standard text\)/u)
  assert.match(markdown, /## Packages without a bundled license text[\s\S]*delta 1\.0\.0: Zlib/u)
  assert.match(markdown, /## Server[\s\S]*### MIT OR Apache-2\.0[\s\S]*## App/u)
  assert.ok(markdown.endsWith('```\n\n## Packages without a bundled license text\n\nThese packages ship no license file and declare a license not covered above. See their upstream page.\n\n- delta 1.0.0: Zlib (https://example.com/delta)\n'))
})
