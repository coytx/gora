use std::fmt;

#[derive(Debug, Clone)]
pub enum Error {
    /// The request is not one this log accepts.
    Request(String),
    /// SQLite or the disk refused.
    Db(String),
    /// `events.open` has not happened (again, after this process restarted).
    NotOpen,
    /// The writer thread is gone.
    Closed,
}

impl Error {
    /// The `code` of the error frame.
    pub fn code(&self) -> &'static str {
        match self {
            Error::Request(_) => "EVENTS_REQUEST",
            Error::Db(_) => "EVENTS_DB",
            Error::NotOpen => "EVENTS_NOT_OPEN",
            Error::Closed => "EVENTS_CLOSED",
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Request(what) => write!(f, "bad events request: {what}"),
            Error::Db(what) => write!(f, "events database: {what}"),
            Error::NotOpen => f.write_str("the events database is not open"),
            Error::Closed => f.write_str("the events writer has stopped"),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Error::Db(error.to_string())
    }
}
