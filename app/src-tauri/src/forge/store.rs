//! Where accounts live: the list (kind, server, login, mapped hosts) in a JSON file in the app's
//! config folder, the tokens only in the OS credential store (Windows Credential Manager,
//! macOS Keychain, Secret Service). A token never touches a file or the log.

use super::{Account, ForgeError};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Service name of the credential store entries; the account id is the user name.
pub const KEYRING_SERVICE: &str = "strata-forge";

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

impl SecretStore for KeyringStore {
    fn get(&self, id: &str) -> Result<Option<String>, ForgeError> {
        ServiceKeyring(KEYRING_SERVICE).get(id)
    }
    fn set(&self, id: &str, secret: &str) -> Result<(), ForgeError> {
        ServiceKeyring(KEYRING_SERVICE).set(id, secret)
    }
    fn delete(&self, id: &str) -> Result<(), ForgeError> {
        ServiceKeyring(KEYRING_SERVICE).delete(id)
    }
}

/// The OS credential store under another service name (AI provider keys use `strata-ai`).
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
