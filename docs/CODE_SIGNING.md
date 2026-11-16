# Code signing

Ratatosk's Windows installers are **not code-signed** at the moment. Windows SmartScreen therefore warns on the first run ("Windows protected your PC"), and the [FAQ](FAQ.md#windows-says-windows-protected-your-pc) explains how to continue. This page records what signing would take, for the maintainers.

> Prices and programs change often. The figures below are rough and were current in 2026; check the official pages before buying anything.

## Two different signatures

1. **Operating-system code signing (Windows Authenticode).** Shows a verified publisher and, over time, reduces SmartScreen warnings. This is what Ratatosk does not have yet.
2. **Updater signing (minisign, `TAURI_SIGNING_PRIVATE_KEY`).** Every update is signed at release time, and installed apps refuse an update whose signature does not match the public key built into them. Ratatosk already uses this. It is unrelated to Authenticode and cannot replace it.

Do not mix them up. Losing the updater key means installed copies can never auto-update again, so the key is kept outside the repository with a backup, and is supplied to builds only through the release environment (`release.env` or GitHub secrets).

A third item is specific to Ratatosk: **the server binary.** It is a Linux program uploaded to SSH hosts. Authenticode does not apply to it. Its integrity is protected by the SHA-256 check the bootstrap performs before installing it, and by the fact that it travels inside the signed (updater) installer. Releases also publish its `.sha256` for administrators who install it by hand.

## Current plan

Ship unsigned and document the SmartScreen step in the FAQ while Ratatosk is in alpha. Revisit once the repository is public and there are regular users.

## Options for Windows

| Option | Rough cost | Notes |
| --- | --- | --- |
| **SignPath Foundation** (free program for open source) | Free | Needs a public repository and builds on a CI service such as GitHub Actions with build provenance. The manual `release.yml` workflow can be the basis; the local `release-local.mjs` flow does not qualify. Requires an application and approval. |
| **Azure Trusted Signing** | About US$10 per month | Cheapest commercial path, keys stay in the cloud, short-lived certificates rotate automatically. Eligibility is limited by country and identity checks; confirm before relying on it. |
| **OV code signing certificate** (Sectigo, DigiCert, SSL.com, Certum and others) | About US$200 to 450 per year | Available to individuals and companies. Private keys must live on hardware (USB token or cloud HSM). SmartScreen reputation still has to build up. |
| **Certum open source code signing** | About EUR 30 to 70 per year plus token | Low-cost option for open-source developers. Shows "Open Source Developer, name". Token handling makes CI automation awkward. |
| **EV code signing certificate** | About US$300 to 700 per year | Strictest identity checks, mostly for companies. No longer grants instant SmartScreen reputation. |

## Wiring it into the build

Tauri 2 signs through `bundle.windows` in the Tauri config. Keep the values out of the checked-in `tauri.conf.json` and generate an override at release time, the same way `scripts/write-updater-config.mjs` writes `tauri.updater.conf.json`:

1. Add `scripts/write-signing-config.mjs` that writes a gitignored `app/src-tauri/tauri.signing.conf.json` from environment variables, with either a certificate thumbprint:

   ```json
   {
     "bundle": {
       "windows": {
         "certificateThumbprint": "<thumbprint>",
         "digestAlgorithm": "sha256",
         "timestampUrl": "http://timestamp.digicert.com"
       }
     }
   }
   ```

   or an external signing command (`%1` is the file to sign):

   ```json
   {
     "bundle": {
       "windows": {
         "signCommand": { "cmd": "<signing tool>", "args": ["...", "%1"] }
       }
     }
   }
   ```

2. Pass both overrides to the build: `tauri build --config src-tauri/tauri.updater.conf.json --config src-tauri/tauri.signing.conf.json`.
3. Add the new secret names to `SECRET_KEYS` in `scripts/release-local.mjs` and a check to `scripts/release-preflight.mjs`.
4. After the build, verify the installer: `Get-AuthenticodeSignature <file>` must report `Valid`.

Notes:

- Always use a timestamp server so signatures stay valid after the certificate expires.
- Sign before the updater signature is made. Tauri does this in the right order within one `tauri build`; if you sign separately afterwards, the `.sig` files and `latest.json` must be regenerated.
- After signing ships, update the Install section of both READMEs and the SmartScreen answer in both FAQs.

## References

- Tauri Windows signing: https://v2.tauri.app/distribute/sign/windows/
- Tauri updater: https://v2.tauri.app/plugin/updater/
- SignPath Foundation: https://signpath.org/
- Azure Trusted Signing: https://learn.microsoft.com/azure/trusted-signing/
- Microsoft Defender SmartScreen: https://learn.microsoft.com/windows/security/operating-system-security/virus-and-threat-protection/microsoft-defender-smartscreen/
