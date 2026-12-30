//! Records, changes and errors of the index.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Present,
    Missing,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Present => "present",
            Self::Missing => "missing",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedFileRecord {
    pub id: String,
    pub root_id: String,
    pub relative_path: String,
    pub state: State,
    pub identity: String,
    pub size: i64,
    pub sha256: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stat_token: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Added,
    Changed,
    Renamed,
    Missing,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SharedFileChange {
    pub before: Option<SharedFileRecord>,
    pub after: SharedFileRecord,
    pub kind: ChangeKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedCode {
    PathOutsideRoot,
    FileConflict,
    SourceMissing,
    ReadOnly,
    UnstableSource,
    FileTooLarge,
}

impl SharedCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PathOutsideRoot => "PATH_OUTSIDE_ROOT",
            Self::FileConflict => "FILE_CONFLICT",
            Self::SourceMissing => "SOURCE_MISSING",
            Self::ReadOnly => "READ_ONLY",
            Self::UnstableSource => "UNSTABLE_SOURCE",
            Self::FileTooLarge => "FILE_TOO_LARGE",
        }
    }
}

#[derive(Debug)]
pub enum Error {
    /// `SharedFileError`: the code and the message are the TypeScript ones.
    Shared { code: SharedCode, message: &'static str },
    Io(std::io::Error),
    Db(rusqlite::Error),
    /// The receiver of changes failed: nothing was replaced.
    Sink(String),
    /// Bad configuration or an unreadable stored index.
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn shared(code: SharedCode, message: &'static str) -> Self {
        Self::Shared { code, message }
    }
    /// The same failure for another caller who waited for it.
    pub fn duplicate(&self) -> Self {
        match self {
            Self::Shared { code, message } => Self::Shared { code: *code, message },
            Self::Io(error) => Self::Io(error.raw_os_error().map_or_else(|| error.kind().into(), std::io::Error::from_raw_os_error)),
            Self::Db(error) => Self::Invalid(error.to_string()),
            Self::Sink(message) => Self::Sink(message.clone()),
            Self::Invalid(message) => Self::Invalid(message.clone()),
        }
    }
    pub fn code(&self) -> Option<SharedCode> {
        match self {
            Self::Shared { code, .. } => Some(*code),
            _ => None,
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Shared { message, .. } => f.write_str(message),
            Self::Io(error) => write!(f, "{}: {error}", crate::stat::code(error)),
            Self::Db(error) => write!(f, "{error}"),
            Self::Sink(message) | Self::Invalid(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error)
    }
}
