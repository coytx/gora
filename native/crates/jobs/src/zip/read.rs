//! Reader: the central directory of an archive on disk (ZIP64 aware) and single entries through inflate, with the
//! CRC checked and never more bytes than the entry declares.
use super::{U16, U32, broken, from_dos};
use crate::error::{Code, Error, Result};
use flate2::{Decompress, FlushDecompress, Status};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::FileExt;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

#[derive(Debug, Clone, PartialEq)]
pub struct ZipEntry {
    pub name: String,
    pub directory: bool,
    pub symlink: bool,
    pub encrypted: bool,
    pub method: u16,
    pub crc: u32,
    pub compressed_size: u64,
    pub size: u64,
    pub local_header_offset: u64,
    pub mtime_ms: f64,
    /// Unix permission bits when the archive was made on Unix.
    pub mode: Option<u32>,
}

#[derive(Debug, Clone, Copy)]
pub struct ZipLimits {
    pub max_entries: u64,
    pub max_directory_bytes: u64,
}

impl Default for ZipLimits {
    fn default() -> Self {
        Self { max_entries: 100_000, max_directory_bytes: 64 * 1024 * 1024 }
    }
}

fn u16_at(data: &[u8], at: usize) -> u16 {
    data.get(at..at + 2).map_or(0, |b| u16::from_le_bytes([b[0], b[1]]))
}
fn u32_at(data: &[u8], at: usize) -> u32 {
    u32::from(u16_at(data, at)) | u32::from(u16_at(data, at + 2)) << 16
}
fn u64_at(data: &[u8], at: usize) -> u64 {
    u64::from(u32_at(data, at)) | u64::from(u32_at(data, at + 4)) << 32
}

/// Fills `buffer` from `offset`; what lies past the end of the file stays zero.
fn read_at(file: &File, buffer: &mut [u8], offset: u64) -> Result<()> {
    let mut done = 0;
    while done < buffer.len() {
        let Some(at) = offset.checked_add(done as u64) else { break };
        match file.read_at(&mut buffer[done..], at) {
            Ok(0) => break,
            Ok(read) => done += read,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            // An offset the filesystem rejects reads nothing.
            Err(error) if error.raw_os_error() == Some(libc::EINVAL) => break,
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

/// Bytes 128–255 of CP866.
const CP866: &str = "\u{0410}\u{0411}\u{0412}\u{0413}\u{0414}\u{0415}\u{0416}\u{0417}\u{0418}\u{0419}\u{041a}\u{041b}\u{041c}\u{041d}\u{041e}\u{041f}\u{0420}\u{0421}\u{0422}\u{0423}\u{0424}\u{0425}\u{0426}\u{0427}\u{0428}\u{0429}\u{042a}\u{042b}\u{042c}\u{042d}\u{042e}\u{042f}\u{0430}\u{0431}\u{0432}\u{0433}\u{0434}\u{0435}\u{0436}\u{0437}\u{0438}\u{0439}\u{043a}\u{043b}\u{043c}\u{043d}\u{043e}\u{043f}\u{2591}\u{2592}\u{2593}\u{2502}\u{2524}\u{2561}\u{2562}\u{2556}\u{2555}\u{2563}\u{2551}\u{2557}\u{255d}\u{255c}\u{255b}\u{2510}\u{2514}\u{2534}\u{252c}\u{251c}\u{2500}\u{253c}\u{255e}\u{255f}\u{255a}\u{2554}\u{2569}\u{2566}\u{2560}\u{2550}\u{256c}\u{2567}\u{2568}\u{2564}\u{2565}\u{2559}\u{2558}\u{2552}\u{2553}\u{256b}\u{256a}\u{2518}\u{250c}\u{2588}\u{2584}\u{258c}\u{2590}\u{2580}\u{0440}\u{0441}\u{0442}\u{0443}\u{0444}\u{0445}\u{0446}\u{0447}\u{0448}\u{0449}\u{044a}\u{044b}\u{044c}\u{044d}\u{044e}\u{044f}\u{0401}\u{0451}\u{0404}\u{0454}\u{0407}\u{0457}\u{040e}\u{045e}\u{00b0}\u{2219}\u{00b7}\u{221a}\u{2116}\u{00a4}\u{25a0}\u{00a0}";

/// Names without the UTF-8 flag: valid UTF-8 as it is, else CP866 (Russian Windows).
fn legacy_name(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.strip_prefix('\u{feff}').unwrap_or(text).to_owned(),
        Err(_) => {
            let high: Vec<char> = CP866.chars().collect();
            bytes.iter().map(|&b| if b < 128 { char::from(b) } else { high[usize::from(b - 128)] }).collect()
        }
    }
}

/// The central directory of the archive at `path`.
pub fn read_directory(path: &Path, limits: ZipLimits) -> Result<Vec<ZipEntry>> {
    let file = File::open(path)?;
    let file_size = file.metadata()?.len();
    let not_zip = || broken("srvFiles.zip.notZip");
    let corrupt = || broken("srvFiles.zip.corrupt");
    if file_size < 22 {
        return Err(not_zip());
    }
    let tail_length = file_size.min(22 + 65_535 + 20) as usize;
    let mut tail = vec![0u8; tail_length];
    read_at(&file, &mut tail, file_size - tail_length as u64)?;
    let eocd = (0..=tail_length - 22).rev().find(|&i| u32_at(&tail, i) == 0x0605_4b50).ok_or_else(not_zip)?;
    let mut count = u64::from(u16_at(&tail, eocd + 10));
    let mut directory_size = u64::from(u32_at(&tail, eocd + 12));
    let mut directory_offset = u64::from(u32_at(&tail, eocd + 16));
    if count == U16 || directory_size == U32 || directory_offset == U32 {
        let locator = eocd.checked_sub(20).filter(|&at| u32_at(&tail, at) == 0x0706_4b50).ok_or_else(corrupt)?;
        let mut record = [0u8; 56];
        read_at(&file, &mut record, u64_at(&tail, locator + 8))?;
        if u32_at(&record, 0) != 0x0606_4b50 {
            return Err(corrupt());
        }
        count = u64_at(&record, 32);
        directory_size = u64_at(&record, 40);
        directory_offset = u64_at(&record, 48);
    }
    if count > limits.max_entries {
        return Err(broken("srvFiles.zip.tooManyFiles"));
    }
    if directory_size > limits.max_directory_bytes || directory_offset.checked_add(directory_size).is_none_or(|end| end > file_size) {
        return Err(corrupt());
    }
    let mut directory = vec![0u8; directory_size as usize];
    read_at(&file, &mut directory, directory_offset)?;
    let cd = directory.as_slice();
    let clamp = |from: usize, to: usize| &cd[from.min(cd.len())..to.min(cd.len())];
    let mut entries = Vec::new();
    let mut p = 0usize;
    for _ in 0..count {
        if p + 46 > cd.len() || u32_at(cd, p) != 0x0201_4b50 {
            return Err(corrupt());
        }
        let made_by = u16_at(cd, p + 4) >> 8;
        let flags = u16_at(cd, p + 8);
        let method = u16_at(cd, p + 10);
        let (time, date) = (u16_at(cd, p + 12), u16_at(cd, p + 14));
        let crc = u32_at(cd, p + 16);
        let mut compressed_size = u64::from(u32_at(cd, p + 20));
        let mut size = u64::from(u32_at(cd, p + 24));
        let name_length = usize::from(u16_at(cd, p + 28));
        let extra_length = usize::from(u16_at(cd, p + 30));
        let comment_length = usize::from(u16_at(cd, p + 32));
        let external = u32_at(cd, p + 38);
        let mut local_header_offset = u64::from(u32_at(cd, p + 42));
        let name_bytes = clamp(p + 46, p + 46 + name_length);
        let extra = clamp(p + 46 + name_length, p + 46 + name_length + extra_length);
        // ZIP64 extended information: the present fields follow in this order.
        let mut e = 0usize;
        while e + 4 <= extra.len() {
            let (id, length) = (u16_at(extra, e), usize::from(u16_at(extra, e + 2)));
            if id == 1 {
                let mut q = e + 4;
                for field in [&mut size, &mut compressed_size, &mut local_header_offset] {
                    if *field == U32 && q + 8 <= e + 4 + length {
                        if q + 8 > extra.len() {
                            return Err(corrupt());
                        }
                        *field = u64_at(extra, q);
                        q += 8;
                    }
                }
            }
            e += 4 + length;
        }
        let name = if flags & 0x0800 != 0 { String::from_utf8_lossy(name_bytes).into_owned() } else { legacy_name(name_bytes) };
        let unix_mode = (made_by == 3).then_some(external >> 16);
        let file_type = unix_mode.map_or(0, |mode| mode & 0o170_000);
        entries.push(ZipEntry {
            directory: name.ends_with('/') || external & 0x10 != 0 || file_type == 0o040_000,
            symlink: file_type == 0o120_000,
            encrypted: flags & 1 != 0,
            mode: unix_mode.map(|mode| mode & 0o777),
            mtime_ms: from_dos(time, date),
            name,
            method,
            crc,
            compressed_size,
            size,
            local_header_offset,
        });
        p += 46 + name_length + extra_length + comment_length;
    }
    Ok(entries)
}

/// A safe relative path for an archive entry, or `None` when it must be skipped.
pub fn safe_entry_path(name: &str) -> Option<Vec<String>> {
    let normalized: String = name.nfc().map(|c| if c == '\\' { '/' } else { c }).collect();
    let bytes = normalized.as_bytes();
    let drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if normalized.starts_with('/') || drive || normalized.contains(|c: char| c <= '\u{1f}' || c == '\u{7f}') {
        return None;
    }
    let parts: Vec<String> = normalized.split('/').filter(|p| !p.is_empty() && *p != ".").map(str::to_owned).collect();
    (!parts.is_empty() && !parts.iter().any(|p| p == "..")).then_some(parts)
}

/// An entry whose local header was checked, ready to be unpacked.
pub struct EntryData {
    file: File,
    entry: ZipEntry,
}

/// Checks the entry's header. The data is read by [`EntryData::copy_to`].
pub fn open_entry(path: &Path, entry: &ZipEntry) -> Result<EntryData> {
    if entry.encrypted {
        return Err(broken("srvFiles.zip.encrypted"));
    }
    if entry.method != 0 && entry.method != 8 {
        return Err(broken("srvFiles.zip.badMethod"));
    }
    let mut file = File::open(path)?;
    let mut header = [0u8; 30];
    read_at(&file, &mut header, entry.local_header_offset)?;
    if u32_at(&header, 0) != 0x0403_4b50 {
        return Err(broken("srvFiles.zip.corrupt"));
    }
    if entry.compressed_size == 0 && entry.size != 0 {
        return Err(broken("srvFiles.zip.corrupt"));
    }
    let start = entry.local_header_offset + 30 + u64::from(u16_at(&header, 26)) + u64::from(u16_at(&header, 28));
    file.seek(SeekFrom::Start(start))?;
    Ok(EntryData { file, entry: entry.clone() })
}

struct Checked<'a> {
    out: &'a mut dyn Write,
    step: &'a mut dyn FnMut(u64) -> Result<()>,
    produced: u64,
    declared: u64,
    crc: crc32fast::Hasher,
}

impl Checked<'_> {
    fn push(&mut self, chunk: &[u8]) -> Result<()> {
        if chunk.is_empty() {
            return Ok(());
        }
        self.produced += chunk.len() as u64;
        if self.produced > self.declared {
            return Err(broken("srvFiles.zip.corruptOrBomb"));
        }
        self.crc.update(chunk);
        self.out.write_all(chunk)?;
        (self.step)(chunk.len() as u64)
    }
}

impl EntryData {
    /// Unpacks into `out`; errors when the data is longer than declared or the CRC differs.
    pub fn copy_to(self, out: &mut dyn Write, step: &mut dyn FnMut(u64) -> Result<()>) -> Result<()> {
        let entry = self.entry;
        if entry.compressed_size == 0 {
            return Ok(());
        }
        let mut source = self.file.take(entry.compressed_size);
        let mut checked = Checked { out, step, produced: 0, declared: entry.size, crc: crc32fast::Hasher::new() };
        let mut input = vec![0u8; 64 * 1024];
        let mut output = Vec::with_capacity(64 * 1024);
        let mut inflate = Decompress::new(false);
        let mut ended = false;
        loop {
            let read = match source.read(&mut input) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            };
            if entry.method == 0 {
                checked.push(&input[..read])?;
                continue;
            }
            let mut pending = &input[..read];
            while !ended {
                output.clear();
                let before = inflate.total_in();
                // A missing final block is tolerated, as unzip does; the length and CRC checks still apply.
                let status = inflate.decompress_vec(pending, &mut output, FlushDecompress::Sync).map_err(|error| {
                    Error::with(Code::ZipFormat, "srvFiles.zip.corruptDetail", vec![("detail", error.message().map_or_else(|| error.to_string(), str::to_owned))])
                })?;
                let used = (inflate.total_in() - before) as usize;
                pending = &pending[used..];
                checked.push(&output)?;
                ended = status == Status::StreamEnd;
                let full = output.len() == output.capacity();
                if (pending.is_empty() && !full) || (used == 0 && output.is_empty()) {
                    break;
                }
            }
        }
        if checked.produced != entry.size || checked.crc.finalize() != entry.crc {
            return Err(broken("srvFiles.zip.crcMismatch"));
        }
        Ok(())
    }
}
