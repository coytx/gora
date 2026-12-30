//! The file manager's own ZIP writer and reader (`server/file-manager/zip.ts`). Headers are byte for byte the
//! TypeScript's; the deflate stream comes from another zlib, so it differs while the content does not.
mod read;
mod write;

pub use read::{EntryData, ZipEntry, ZipLimits, open_entry, read_directory, safe_entry_path};
pub use write::{ZipWriter, stored_by_name};

use crate::error::{Code, Error};

const U32: u64 = 0xffff_ffff;
const U16: u64 = 0xffff;

fn broken(key: &'static str) -> Error {
    Error::refused(Code::ZipFormat, key)
}

/// Local time of the server, as `Date`'s getters give it: the DOS `(time, date)` words.
fn dos_date_time(ms: f64) -> (u16, u16) {
    let seconds = (ms / 1000.0).floor() as libc::time_t;
    // SAFETY: `tm` is plain data that localtime_r fills; both pointers are valid for the call.
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&seconds, &mut tm).is_null() {
            tm.tm_year = 80;
            tm.tm_mday = 1;
        }
        tm
    };
    let year = (i64::from(tm.tm_year) + 1900).clamp(1980, 2107);
    let time = (tm.tm_hour << 11) | (tm.tm_min << 5) | (tm.tm_sec / 2);
    let date = ((year - 1980) << 9) | (i64::from(tm.tm_mon + 1) << 5) | i64::from(tm.tm_mday);
    (time as u16, date as u16)
}

/// `new Date(year, month, day, hours, minutes, seconds).getTime()` of the DOS words.
fn from_dos(time: u16, date: u16) -> f64 {
    let day = i32::from(date & 0x1f);
    // SAFETY: a zeroed `tm` is valid input once the fields are set; mktime only reads and normalizes it.
    let seconds = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        tm.tm_year = i32::from((date >> 9) & 0x7f) + 80;
        tm.tm_mon = i32::from((date >> 5) & 0x0f) - 1;
        tm.tm_mday = if day == 0 { 1 } else { day };
        tm.tm_hour = i32::from((time >> 11) & 0x1f);
        tm.tm_min = i32::from((time >> 5) & 0x3f);
        tm.tm_sec = i32::from(time & 0x1f) * 2;
        tm.tm_isdst = -1;
        libc::mktime(&mut tm)
    };
    #[allow(clippy::unnecessary_cast)] // time_t differs between platforms
    {
        seconds as i64 as f64 * 1000.0
    }
}
