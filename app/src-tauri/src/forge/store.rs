//! Where accounts live: the list (kind, server, login, mapped hosts) in a JSON file in the app's
//! config folder, the tokens only in the OS credential store (Windows Credential Manager,
//! macOS Keychain, Secret Service). A token never touches a file or the log.

use super::{Account, ForgeError};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Service name of the credential store entries; the account id is the user name.
pub const KEYRING_SERVICE: &str = "ratatosk-forge";
/// The service name before the app was renamed from Strata; tokens there move on first use.
pub const LEGACY_KEYRING_SERVICE: &str = "strata-forge";

/// Token storage. The real app uses the OS credential store; tests use memory.
pub trait SecretStore: Send + Sync {
    fn get(&self, id: &str) -> Result<Option<String>, ForgeError>;
    fn set(&self, id: &str, secret: &str) -> Result<(), ForgeError>;
    fn delete(&self, id: &str) -> Result<(), ForgeError>;
}

fn storage_error(e: impl std::fmt::Display) -> ForgeError {
    ForgeError::storage(e.to_string())
}

/// The OS credential store through the `keyring` crate (forge tokens).
#[derive(Default)]
pub struct KeyringStore;

impl KeyringStore {
    fn store() -> LegacyFallback<ServiceKeyring, ServiceKeyring> {
        LegacyFallback {
            current: ServiceKeyring(KEYRING_SERVICE),
            legacy: ServiceKeyring(LEGACY_KEYRING_SERVICE),
        }
    }
}

impl SecretStore for KeyringStore {
    fn get(&self, id: &str) -> Result<Option<String>, ForgeError> {
        Self::store().get(id)
    }
    fn set(&self, id: &str, secret: &str) -> Result<(), ForgeError> {
        Self::store().set(id, secret)
    }
    fn delete(&self, id: &str) -> Result<(), ForgeError> {
        Self::store().delete(id)
    }
}

/// Secrets saved under the app's former name (Strata). A secret missing from `current` is read
/// from `legacy` and copied into `current`; the old entry is left in place, so Strata keeps
/// working if it is still installed. Deleting removes both, so a removed token never comes back.
pub struct LegacyFallback<C, L> {
    pub current: C,
    pub legacy: L,
}

impl<C: SecretStore, L: SecretStore> SecretStore for LegacyFallback<C, L> {
    fn get(&self, id: &str) -> Result<Option<String>, ForgeError> {
        if let Some(s) = self.current.get(id)? {
            return Ok(Some(s));
        }
        match self.legacy.get(id) {
            Ok(Some(s)) => {
                if let Err(e) = self.current.set(id, &s) {
                    log::warn!("could not copy a saved secret from Strata: {}", e.message);
                }
                Ok(Some(s))
            }
            Ok(None) => Ok(None),
            Err(e) => {
                log::warn!("could not read Strata's saved secret: {}", e.message);
                Ok(None)
            }
        }
    }
    fn set(&self, id: &str, secret: &str) -> Result<(), ForgeError> {
        self.current.set(id, secret)
    }
    fn delete(&self, id: &str) -> Result<(), ForgeError> {
        self.current.delete(id)?;
        if let Err(e) = self.legacy.delete(id) {
            log::warn!("could not remove Strata's saved secret: {}", e.message);
        }
        Ok(())
    }
}

/// The OS credential store under another service name (AI provider keys use `ratatosk-ai`).
pub struct ServiceKeyring(pub &'static str);

impl SecretStore for ServiceKeyring {
    fn get(&self, id: &str) -> Result<Option<String>, ForgeError> {
        let entry = keyring::Entry::new(self.0, id).map_err(storage_error)?;
        match entry.get_password() {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(storage_error(e)),
        }
    }
    fn set(&self, id: &str, secret: &str) -> Result<(), ForgeError> {
        keyring::Entry::new(self.0, id)
            .and_then(|e| e.set_password(secret))
            .map_err(storage_error)
    }
    fn delete(&self, id: &str) -> Result<(), ForgeError> {
        let entry = keyring::Entry::new(self.0, id).map_err(storage_error)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(storage_error(e)),
        }
    }
}

/// In-memory secrets (tests).
#[derive(Default)]
pub struct MemoryStore(pub(crate) Mutex<HashMap<String, String>>);

impl SecretStore for MemoryStore {
    fn get(&self, id: &str) -> Result<Option<String>, ForgeError> {
        Ok(super::lock(&self.0).get(id).cloned())
    }
    fn set(&self, id: &str, secret: &str) -> Result<(), ForgeError> {
        super::lock(&self.0).insert(id.into(), secret.into());
        Ok(())
    }
    fn delete(&self, id: &str) -> Result<(), ForgeError> {
        super::lock(&self.0).remove(id);
        Ok(())
    }
}

#[derive(serde::Serialize, serde::Deserialize, Default)]
struct AccountsFile {
    #[serde(default)]
    accounts: Vec<Account>,
}

/// File name in the app config folder.
pub const ACCOUNTS_FILE: &str = "forge-accounts.json";

/// Reads the account list; a missing or unreadable file is an empty list.
pub fn load_accounts(path: &Path) -> Vec<Account> {
    match std::fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<AccountsFile>(&bytes) {
            Ok(f) => f.accounts,
            Err(e) => {
                log::warn!("forge accounts file unreadable, ignoring it: {e}");
                Vec::new()
            }
        },
        Err(_) => Vec::new(),
    }
}

/// Writes the list atomically (temp file, then rename). No tokens are in `Account`.
pub fn save_accounts(path: &PathBuf, accounts: &[Account]) -> Result<(), ForgeError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(storage_error)?;
    }
    let body = serde_json::to_vec_pretty(&AccountsFile {
        accounts: accounts.to_vec(),
    })
    .map_err(storage_error)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, body).map_err(storage_error)?;
    std::fs::rename(&tmp, path).map_err(storage_error)
}

#[cfg(test)]
mod legacy_tests {
    use super::*;

    fn stores() -> LegacyFallback<MemoryStore, MemoryStore> {
        LegacyFallback {
            current: MemoryStore::default(),
            legacy: MemoryStore::default(),
        }
    }

    #[test]
    fn a_secret_saved_by_strata_is_copied_on_first_read_and_the_old_one_stays() {
        let s = stores();
        s.legacy.set("acct-1", "old-token").unwrap();
        assert_eq!(s.get("acct-1").unwrap().as_deref(), Some("old-token"));
        assert_eq!(
            s.current.get("acct-1").unwrap().as_deref(),
            Some("old-token")
        );
        assert_eq!(
            s.legacy.get("acct-1").unwrap().as_deref(),
            Some("old-token")
        );
        assert_eq!(s.get("missing").unwrap(), None);
    }

    #[test]
    fn the_new_store_wins_and_deleting_removes_both() {
        let s = stores();
        s.legacy.set("acct-1", "old-token").unwrap();
        s.set("acct-1", "new-token").unwrap();
        assert_eq!(s.get("acct-1").unwrap().as_deref(), Some("new-token"));
        s.delete("acct-1").unwrap();
        assert_eq!(s.get("acct-1").unwrap(), None);
        assert_eq!(s.legacy.get("acct-1").unwrap(), None);
    }
}
