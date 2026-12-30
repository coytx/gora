//! MIME types, categories, permission text and version tokens of drive items.
use crate::jsutil::{extname, js_round};
use serde::{Deserialize, Serialize};

pub const DEFAULT_MIME: &str = "application/octet-stream";

/// `main/lib/assets/mime.ts` without a caller's hint.
pub fn mime_from_name(name: &str) -> &'static str {
    match extname(name).to_lowercase().as_str() {
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".heic" => "image/heic",
        ".bmp" => "image/bmp",
        ".svg" => "image/svg+xml",
        ".ico" => "image/x-icon",
        ".mp4" | ".m4v" => "video/mp4",
        ".mov" => "video/quicktime",
        ".webm" => "video/webm",
        ".mkv" => "video/x-matroska",
        ".avi" => "video/x-msvideo",
        ".mp3" => "audio/mpeg",
        ".m4a" => "audio/mp4",
        ".aac" => "audio/aac",
        ".wav" => "audio/wav",
        ".ogg" => "audio/ogg",
        ".opus" => "audio/opus",
        ".flac" => "audio/flac",
        ".pdf" => "application/pdf",
        ".txt" => "text/plain",
        ".md" | ".markdown" => "text/markdown",
        ".csv" => "text/csv",
        ".json" => "application/json",
        ".srt" => "application/x-subrip",
        ".vtt" => "text/vtt",
        ".html" => "text/html",
        ".xml" => "application/xml",
        ".zip" => "application/zip",
        ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => DEFAULT_MIME,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileCategory {
    Folder,
    Image,
    Video,
    Audio,
    Pdf,
    Document,
    Spreadsheet,
    Presentation,
    Archive,
    Code,
    Text,
    Other,
}

pub fn file_category(name: &str, is_dir: bool) -> FileCategory {
    use FileCategory::*;
    if is_dir {
        return Folder;
    }
    let ext = extname(name).to_lowercase();
    let Some(ext) = ext.strip_prefix('.') else { return Other };
    match ext {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" | "heif" | "avif" | "bmp" | "svg" | "ico" | "tif" | "tiff" | "raw" | "cr2" | "nef"
        | "dng" => Image,
        "mp4" | "m4v" | "mov" | "webm" | "mkv" | "avi" | "wmv" | "flv" | "3gp" | "mts" => Video,
        "mp3" | "m4a" | "aac" | "wav" | "ogg" | "opus" | "flac" | "aif" | "aiff" | "wma" => Audio,
        "pdf" => Pdf,
        "doc" | "docx" | "odt" | "rtf" | "pages" | "epub" | "djvu" | "fb2" => Document,
        "xls" | "xlsx" | "ods" | "csv" | "tsv" | "numbers" => Spreadsheet,
        "ppt" | "pptx" | "odp" | "key" => Presentation,
        "zip" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "zst" | "iso" | "dmg" => Archive,
        "js" | "mjs" | "cjs" | "jsx" | "ts" | "tsx" | "py" | "rb" | "go" | "rs" | "java" | "kt" | "swift" | "c" | "h" | "cc" | "cpp"
        | "hpp" | "cs" | "php" | "sh" | "bash" | "zsh" | "sql" | "htm" | "html" | "css" | "scss" | "less" | "vue" | "svelte" | "json"
        | "yml" | "yaml" | "toml" | "xml" | "ini" | "conf" | "lua" | "dart" | "r" | "pl" | "ex" | "exs" => Code,
        "txt" | "md" | "markdown" | "log" | "rst" | "org" | "tex" => Text,
        _ => Other,
    }
}

/// `rwxr-xr-x` for permission bits (setuid/setgid/sticky shown as s/S, t/T).
pub fn permission_string(mode: u32) -> String {
    let bit = |mask: u32, c: char| if mode & mask != 0 { c } else { '-' };
    let special = |exec: u32, flag: u32, on: char, off: char| match (mode & flag != 0, mode & exec != 0) {
        (true, true) => on,
        (true, false) => off,
        (false, true) => 'x',
        (false, false) => '-',
    };
    [
        bit(0o400, 'r'),
        bit(0o200, 'w'),
        special(0o100, 0o4000, 's', 'S'),
        bit(0o040, 'r'),
        bit(0o020, 'w'),
        special(0o010, 0o2000, 's', 'S'),
        bit(0o004, 'r'),
        bit(0o002, 'w'),
        special(0o001, 0o1000, 't', 'T'),
    ]
    .into_iter()
    .collect()
}

/// Version token of a file as listings report it (held by Mac clients): `size-round(mtimeMs)`.
pub fn file_version(size: i64, mtime_ms: f64) -> String {
    format!("{size}-{}", gora_jsval::number_to_string(js_round(mtime_ms)))
}
