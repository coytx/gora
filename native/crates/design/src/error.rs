//! One error type: a message as the agent sees it and, for the errors TypeScript throws as `DesignStoreError` or `ShotError`,
//! their code.
use std::fmt;

#[derive(Debug, Clone, PartialEq)]
pub struct DesignError {
    /// `ROOT`, `UNSAFE`, `LIMIT`, `INVALID`, `SHOT_*` or none.
    pub code: Option<String>,
    pub message: String,
}

impl DesignError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        DesignError { code: Some(code.to_owned()), message: message.into() }
    }
    pub fn plain(message: impl Into<String>) -> Self {
        DesignError { code: None, message: message.into() }
    }
}

impl fmt::Display for DesignError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DesignError {}

impl From<String> for DesignError {
    fn from(message: String) -> Self {
        DesignError::plain(message)
    }
}

impl From<std::io::Error> for DesignError {
    fn from(e: std::io::Error) -> Self {
        DesignError::plain(e.to_string())
    }
}

impl From<gora_canvas::fs_write::WriteError> for DesignError {
    fn from(e: gora_canvas::fs_write::WriteError) -> Self {
        if e.code == "IO" { DesignError::plain(e.message) } else { DesignError::new(e.code, e.message) }
    }
}

impl From<gora_canvas::fs_store::StoreError> for DesignError {
    fn from(e: gora_canvas::fs_store::StoreError) -> Self {
        DesignError::from(gora_canvas::fs_write::WriteError::from(e))
    }
}

pub type Result<T> = std::result::Result<T, DesignError>;
