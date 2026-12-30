use gora_canvas::render::RenderError;
use std::fmt;

#[derive(Debug)]
pub enum CodegenError {
    /// A board that cannot be drawn (no nodes, a `SLICE` root, instances past the limit).
    Render(RenderError),
    /// The drawing of a board nests deeper than code is written for.
    TooDeep,
    Io(std::io::Error),
    /// A generated path leaves the project.
    Outside(String),
    /// A manifest or acceptance report on disk that is JSON of the wrong shape.
    Malformed(&'static str),
}

impl fmt::Display for CodegenError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CodegenError::Render(e) => e.fmt(f),
            CodegenError::TooDeep => f.write_str("the drawing of a board is nested too deeply to write code for"),
            CodegenError::Io(e) => e.fmt(f),
            CodegenError::Outside(path) => write!(f, "path outside the project: {path}"),
            CodegenError::Malformed(what) => write!(f, "{what} is not in the expected form"),
        }
    }
}

impl std::error::Error for CodegenError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            CodegenError::Render(e) => Some(e),
            CodegenError::Io(e) => Some(e),
            _ => None,
        }
    }
}

impl From<RenderError> for CodegenError {
    fn from(e: RenderError) -> Self {
        CodegenError::Render(e)
    }
}

impl From<std::io::Error> for CodegenError {
    fn from(e: std::io::Error) -> Self {
        CodegenError::Io(e)
    }
}
