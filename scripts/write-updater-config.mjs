// Writes the gitignored Tauri config override app/src-tauri/tauri.updater.conf.json.
//
// Without RATATOSK_REQUIRE_UPDATER the override is empty, so a plain build can never update from a
// wrong place. With RATATOSK_REQUIRE_UPDATER=1 it carries the fixed GitHub endpoint and the public key
// from RATATOSK_UPDATER_PUBLIC_KEY, and turns on updater artifacts (the build then needs
// TAURI_SIGNING_PRIVATE_KEY). The private key is never written anywhere.
//
//   RATATOSK_REQUIRE_UPDATER=1 RATATOSK_UPDATER_PUBLIC_KEY=... node scripts/write-updater-config.mjs
//   cd app && npx tauri build --config src-tauri/tauri.updater.conf.json
import { writeFile } from 'node:fs/promises'
import { UPDATER_CONFIG, UPDATER_ENDPOINT, enabled, isMain, realValue, repoPath, repoRoot, runMain } from './release-common.mjs'

export function createUpdaterConfig(env) {
  if (!enabled(env.RATATOSK_REQUIRE_UPDATER)) return {}
  if (!realValue(env.RATATOSK_UPDATER_PUBLIC_KEY)) {
    throw new Error('RATATOSK_UPDATER_PUBLIC_KEY is missing or a placeholder. Run node scripts/release-preflight.mjs for details.')
  }
  return {
    bundle: { createUpdaterArtifacts: true },
    plugins: {
      updater: {
        endpoints: [UPDATER_ENDPOINT],
        pubkey: env.RATATOSK_UPDATER_PUBLIC_KEY.trim(),
        windows: { installMode: 'passive' },
      },
    },
  }
}

async function main() {
  const config = createUpdaterConfig(process.env)
  await writeFile(repoPath(repoRoot(), UPDATER_CONFIG), `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  console.log(`Updater build override written to ${UPDATER_CONFIG} (${Object.keys(config).length === 0 ? 'inactive' : 'active'}).`)
}

if (isMain(import.meta.url)) await runMain(main)
