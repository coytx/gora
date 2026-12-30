//! Refusals carry the TypeScript's code, i18n key and parameters; the caller renders the text in the owner's language.
use gora_files::drive::{DriveCode, DriveError};
use std::fmt;
use std::io;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code {
    NotFound,
    Exists,
    InvalidName,
    OutsideRoot,
    NotADirectory,
    NotAFile,
    TooLarge,
    IntoItself,
    Conflict,
    /// A `ZipFormatError`.
    ZipFormat,
}

impl Code {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotFound => "NOT_FOUND",
            Self::Exists => "EXISTS",
            Self::InvalidName => "INVALID_NAME",
            Self::OutsideRoot => "OUTSIDE_ROOT",
            Self::NotADirectory => "NOT_A_DIRECTORY",
            Self::NotAFile => "NOT_A_FILE",
            Self::TooLarge => "TOO_LARGE",
            Self::IntoItself => "INTO_ITSELF",
            Self::Conflict => "CONFLICT",
            Self::ZipFormat => "ZIP_FORMAT",
        }
    }
}

#[derive(Debug)]
pub enum Error {
    Refused { code: Code, key: &'static str, params: Vec<(&'static str, String)> },
    Cancelled,
    Io(io::Error),
    /// A program that was run (git, grep, cp) failed, or another part of Gora did.
    Other(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn refused(code: Code, key: &'static str) -> Self {
        Self::Refused { code, key, params: Vec::new() }
    }

    pub fn with(code: Code, key: &'static str, params: Vec<(&'static str, String)>) -> Self {
        Self::Refused { code, key, params }
    }

    pub fn code(&self) -> Option<Code> {
        match self {
            Self::Refused { code, .. } => Some(*code),
            _ => None,
        }
    }

    /// The `errno` of a system error.
    pub fn errno(&self) -> Option<i32> {
        match self {
            Self::Io(error) => error.raw_os_error(),
            _ => None,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused { code, key, .. } => write!(f, "{}: {key}", code.as_str()),
            Self::Cancelled => f.write_str("cancelled"),
            Self::Io(error) => write!(f, "{}: {error}", gora_files::stat::code(error)),
            Self::Other(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<rustix::io::Errno> for Error {
    fn from(error: rustix::io::Errno) -> Self {
        Self::Io(error.into())
    }
}

impl From<DriveError> for Error {
    fn from(error: DriveError) -> Self {
        match error {
            DriveError::Refused { code, key } => {
                let code = match code {
                    DriveCode::NotFound => Code::NotFound,
                    DriveCode::OutsideRoot => Code::OutsideRoot,
                    DriveCode::NotADirectory => Code::NotADirectory,
                    DriveCode::NotAFile => Code::NotAFile,
                    DriveCode::TooLarge => Code::TooLarge,
                };
                Self::refused(code, key)
            }
            DriveError::Io(error) => Self::Io(error),
            DriveError::Catalog(message) => Self::Other(message),
        }
    }
}
