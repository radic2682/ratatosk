//! The setup exe is `ratatosk-setup.exe` with the inner NSIS installer and a JSON manifest appended,
//! followed by a fixed footer (scripts/build-setup.mjs writes it):
//!
//! ```text
//! [stub exe][NSIS setup][manifest JSON]["RATATOSKSET1"][u64 LE NSIS length][u64 LE manifest length]
//! ```
//!
//! The stub alone (the first `stub_len` bytes) is the uninstall window, `uninstall-ui.exe`.

use serde::Deserialize;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;

pub const MAGIC: &[u8; 12] = b"RATATOSKSET1";
pub const FOOTER_LEN: u64 = 12 + 8 + 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Layout {
    pub stub_len: u64,
    pub nsis_offset: u64,
    pub nsis_len: u64,
    pub manifest_offset: u64,
    pub manifest_len: u64,
}

/// A file the NSIS setup writes, relative to the install folder, with its final size.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct FileSpec {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: String,
    pub main_binary: String,
    pub files: Vec<FileSpec>,
}

/// Reads the footer of a file of `total` bytes. None when there is no payload.
pub fn parse_footer(total: u64, footer: &[u8]) -> Option<Layout> {
    if total < FOOTER_LEN || footer.len() != FOOTER_LEN as usize || &footer[..12] != MAGIC {
        return None;
    }
    let nsis_len = u64::from_le_bytes(footer[12..20].try_into().ok()?);
    let manifest_len = u64::from_le_bytes(footer[20..28].try_into().ok()?);
    let payload = nsis_len
        .checked_add(manifest_len)?
        .checked_add(FOOTER_LEN)?;
    let stub_len = total.checked_sub(payload)?;
    if stub_len == 0 || nsis_len == 0 || manifest_len == 0 {
        return None;
    }
    Some(Layout {
        stub_len,
        nsis_offset: stub_len,
        nsis_len,
        manifest_offset: stub_len + nsis_len,
        manifest_len,
    })
}

pub struct Payload {
    pub layout: Layout,
    pub manifest: Manifest,
}

impl Payload {
    /// The payload appended to `exe`, or None (the uninstall-only stub, or a damaged file).
    pub fn read(exe: &Path) -> Option<Payload> {
        let mut file = File::open(exe).ok()?;
        let total = file.metadata().ok()?.len();
        if total < FOOTER_LEN {
            return None;
        }
        file.seek(SeekFrom::Start(total - FOOTER_LEN)).ok()?;
        let mut footer = vec![0; FOOTER_LEN as usize];
        file.read_exact(&mut footer).ok()?;
        let layout = parse_footer(total, &footer)?;
        file.seek(SeekFrom::Start(layout.manifest_offset)).ok()?;
        let mut json = vec![0; usize::try_from(layout.manifest_len).ok()?];
        file.read_exact(&mut json).ok()?;
        let manifest = serde_json::from_slice(&json).ok()?;
        Some(Payload { layout, manifest })
    }
}

/// Copies `len` bytes at `offset` of `src` into a new file `dest`.
pub fn copy_range(src: &Path, offset: u64, len: u64, dest: &Path) -> std::io::Result<()> {
    let mut input = File::open(src)?;
    input.seek(SeekFrom::Start(offset))?;
    let mut output = File::create(dest)?;
    let copied = std::io::copy(&mut input.take(len), &mut output)?;
    if copied != len {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            format!("copied {copied} of {len} bytes"),
        ));
    }
    output.flush()?;
    output.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn footer(nsis: u64, manifest: u64) -> Vec<u8> {
        let mut f = MAGIC.to_vec();
        f.extend_from_slice(&nsis.to_le_bytes());
        f.extend_from_slice(&manifest.to_le_bytes());
        f
    }

    #[test]
    fn footer_gives_the_three_parts() {
        let l = parse_footer(100 + 50 + 10 + FOOTER_LEN, &footer(50, 10)).unwrap();
        assert_eq!(
            l,
            Layout {
                stub_len: 100,
                nsis_offset: 100,
                nsis_len: 50,
                manifest_offset: 150,
                manifest_len: 10
            }
        );
    }

    #[test]
    fn no_payload_or_nonsense_lengths() {
        assert_eq!(parse_footer(1000, &[0; FOOTER_LEN as usize]), None);
        assert_eq!(parse_footer(40, &footer(50, 10)), None);
        assert_eq!(
            parse_footer(60 + FOOTER_LEN, &footer(50, 10)),
            None,
            "empty stub"
        );
        assert_eq!(parse_footer(u64::MAX, &footer(u64::MAX, 10)), None);
    }

    #[test]
    fn reads_a_payload_and_copies_ranges() {
        let dir = std::env::temp_dir().join(format!("ratatosk-setup-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("setup.exe");
        let manifest = br#"{"version":"1.2.3","mainBinary":"ratatosk-app.exe","files":[{"path":"ratatosk-app.exe","size":5}]}"#;
        let mut bytes = b"STUB!".to_vec();
        bytes.extend_from_slice(b"NSIS-BYTES");
        bytes.extend_from_slice(manifest);
        bytes.extend_from_slice(&footer(10, manifest.len() as u64));
        std::fs::write(&exe, &bytes).unwrap();

        let p = Payload::read(&exe).unwrap();
        assert_eq!(p.manifest.version, "1.2.3");
        assert_eq!(
            p.manifest.files,
            vec![FileSpec {
                path: "ratatosk-app.exe".into(),
                size: 5
            }]
        );
        copy_range(
            &exe,
            p.layout.nsis_offset,
            p.layout.nsis_len,
            &dir.join("inner.exe"),
        )
        .unwrap();
        assert_eq!(std::fs::read(dir.join("inner.exe")).unwrap(), b"NSIS-BYTES");
        copy_range(&exe, 0, p.layout.stub_len, &dir.join("stub.exe")).unwrap();
        assert_eq!(std::fs::read(dir.join("stub.exe")).unwrap(), b"STUB!");
        assert!(Payload::read(&dir.join("stub.exe")).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
