//! The calls of the drive: listings, stats, previews, the walking search and folder sizes.
use crate::reply::{Reply, Request, fail, no_method, params};
use gora_files::drive::{Drive, DriveError, ListInput, SearchInput, folder_count, size_of};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::Path;
use std::time::{Duration, Instant};

fn error(e: DriveError) -> anyhow::Error {
    match e {
        // the message is the i18n key Node renders
        DriveError::Refused { code, key } => fail(crate::reply::refusal_code(code.as_str()), key),
        other => fail("INTERNAL", other.to_string()),
    }
}

fn ready(value: &impl Serialize) -> anyhow::Result<Reply> {
    Ok(Reply::json(gora_jsval::stringify(&serde_json::to_value(value)?)))
}

#[derive(Deserialize)]
struct At {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Text {
    path: String,
    max_bytes: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Size {
    path: String,
    timeout_ms: Option<u64>,
}

pub fn call(drive: &Drive, request: &Request) -> anyhow::Result<Reply> {
    let p = &request.params;
    match request.method.as_str() {
        "list" => ready(&drive.list(&params::<ListInput>(p)?).map_err(error)?),
        "stat" => ready(&drive.stat(&params::<At>(p)?.path).map_err(error)?),
        "readText" => {
            let p: Text = params(p)?;
            ready(&drive.read_text(&p.path, p.max_bytes).map_err(error)?)
        }
        "readNote" => ready(&drive.read_note(&params::<At>(p)?.path).map_err(error)?),
        "search" => ready(&drive.search(&params::<SearchInput>(p)?).map_err(error)?),
        "sizeOf" => {
            let p: Size = params(p)?;
            let (at, _) = drive.locate(&p.path).map_err(error)?;
            let deadline = p.timeout_ms.and_then(|ms| Instant::now().checked_add(Duration::from_millis(ms)));
            Ok(json!({ "size": size_of(Path::new(&at.abs), deadline)? }).into())
        }
        "folderCount" => {
            let p: At = params(p)?;
            let at = drive.require_dir(&p.path).map_err(error)?;
            let count = folder_count(Path::new(&at.abs), &mut |count| {
                request.progress(json!({ "size": count.size, "files": count.files, "dirs": count.dirs }));
                !request.cancel.is_set()
            });
            ready(&count)
        }
        other => Err(no_method(other)),
    }
}
